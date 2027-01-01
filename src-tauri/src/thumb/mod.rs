use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageReader};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub mod optimizer;

pub const CURRENT_THUMBNAIL_VERSION: u32 = 2;

#[derive(Debug, Clone)]
pub struct ThumbnailResult {
    pub thumbnail_path: String,
    pub micro_thumbnail: Option<String>,
    /// Original image dimensions (width, height).
    /// Only available when thumbnail was freshly generated (not cached).
    pub original_dimensions: Option<(u32, u32)>,
    /// Whether the destination thumbnail file already existed.
    pub was_cached: bool,
    /// Time spent generating the thumbnail file. Cached hits report 0.
    pub processing_ms: u128,
}

/// How far two times of one file can differ without the file having changed: FAT stores whole
/// two-second steps and some network drives round.
const SOURCE_TIME_TOLERANCE: Duration = Duration::from_secs(2);

/// A source file's time and size, as read from the disk or as stored in its row. 0 is unknown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SourceFacts {
    pub modified_ms: i64,
    pub size: i64,
    /// InvokeAI rows store InvokeAI's `created_at` as the time, not the file's own.
    pub is_invokeai: bool,
}

/// Whether the source file was overwritten since its facts were stored, so that a thumbnail made
/// then shows an old picture. Unknown facts never count as a change: a wrong "changed" would
/// regenerate every thumbnail in the library.
pub(crate) fn source_was_overwritten(stored: SourceFacts, current: SourceFacts) -> bool {
    let are_known = |left: i64, right: i64| left > 0 && right > 0;
    let size_changed = are_known(stored.size, current.size) && stored.size != current.size;
    let time_changed = !stored.is_invokeai
        && !current.is_invokeai
        && are_known(stored.modified_ms, current.modified_ms)
        && u128::from(stored.modified_ms.abs_diff(current.modified_ms))
            > SOURCE_TIME_TOLERANCE.as_millis();
    size_changed || time_changed
}

/// Whether a cached thumbnail no row vouches for was made after its source was last written.
/// The created time covers a file copied here with an older modified time.
fn cached_after_source(cached_path: &Path, source: &fs::Metadata) -> bool {
    let Ok(cached_at) = fs::metadata(cached_path).and_then(|cached| cached.modified()) else {
        return false;
    };
    [source.modified(), source.created()]
        .into_iter()
        .flatten()
        .all(|written_at| {
            cached_at
                .duration_since(written_at)
                .is_ok_and(|age| age >= SOURCE_TIME_TOLERANCE)
        })
}

pub fn get_thumbnail_path(path: &str, thumbnail_dir: &str) -> PathBuf {
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    let thumb_filename = format!("{:016x}.webp", hasher.finish());
    PathBuf::from(thumbnail_dir).join(&thumb_filename)
}

fn inactive_thumbnail_path(canonical_path: &Path) -> PathBuf {
    let mut file_name = canonical_path
        .file_stem()
        .unwrap_or_default()
        .to_os_string();
    file_name.push(".replacement.webp");
    canonical_path.with_file_name(file_name)
}

fn same_thumbnail_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy()
            .replace('\\', "/")
            .eq_ignore_ascii_case(&right.to_string_lossy().replace('\\', "/"))
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn managed_thumbnail_path(
    canonical_path: &Path,
    current_thumbnail_path: Option<&str>,
) -> Option<PathBuf> {
    let current_path = Path::new(current_thumbnail_path?);
    let inactive_path = inactive_thumbnail_path(canonical_path);
    (same_thumbnail_path(current_path, canonical_path)
        || same_thumbnail_path(current_path, &inactive_path))
    .then(|| current_path.to_path_buf())
}

fn thumbnail_write_path(
    canonical_path: &Path,
    current_thumbnail_path: Option<&Path>,
    force: bool,
) -> PathBuf {
    if force
        && current_thumbnail_path
            .is_some_and(|current| same_thumbnail_path(current, canonical_path))
    {
        inactive_thumbnail_path(canonical_path)
    } else {
        canonical_path.to_path_buf()
    }
}

/// The source was written again while its thumbnail was made. Not a broken image: the caller drops
/// the result and the image is tried again.
pub(crate) const SOURCE_CHANGED_ERROR: &str = "source_changed_while_making_thumbnail";

/// Puts a finished thumbnail in its slot in one step. The slot can be the one a row points to,
/// because the row may have moved since the caller read it, so it must never hold half a file.
/// A crash can leave the temporary file behind; orphan cleanup removes it.
fn replace_thumbnail(
    thumb_path: &Path,
    data: &[u8],
    source_path: &Path,
    source: &fs::Metadata,
) -> Result<(), String> {
    let temp_path = thumb_path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let save_error = |error: std::io::Error| format!("Failed to save thumbnail: {error}");
    let result = fs::write(&temp_path, data)
        .map_err(save_error)
        .and_then(|()| {
            let is_unchanged = fs::metadata(source_path).is_ok_and(|now| {
                now.len() == source.len() && now.modified().ok() == source.modified().ok()
            });
            if !is_unchanged {
                return Err(SOURCE_CHANGED_ERROR.to_string());
            }
            fs::rename(&temp_path, thumb_path).map_err(save_error)
        });
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

/// Reuses the thumbnail in the slot the row points to (`current_thumbnail_path`), or without one a
/// cached file made after `source` was last written. `force` always makes a new one, in the slot
/// the row does not point to, so the current one stays usable if that fails.
pub(crate) fn generate_thumbnail_for_repair(
    path: &str,
    thumbnail_dir: &str,
    force: bool,
    current_thumbnail_path: Option<&str>,
    source: &fs::Metadata,
) -> Result<ThumbnailResult, String> {
    let canonical_thumb_path = get_thumbnail_path(path, thumbnail_dir);
    let current_managed_path =
        managed_thumbnail_path(&canonical_thumb_path, current_thumbnail_path);
    let thumb_path = thumbnail_write_path(
        &canonical_thumb_path,
        current_managed_path.as_deref(),
        force,
    );
    let mut original_dimensions: Option<(u32, u32)> = None;

    // Ensure directory exists
    // Optimization: Check if exists first to avoid syscall/locking on every file in parallel loop
    if !Path::new(thumbnail_dir).exists() {
        if let Err(e) = fs::create_dir_all(thumbnail_dir) {
            return Err(format!("Failed to create thumbnail dir: {}", e));
        }
    }

    let mut was_cached = false;
    let mut processing_ms = 0;

    let reusable_path = if force {
        None
    } else {
        current_managed_path
            .filter(|path| path.exists())
            .or_else(|| {
                cached_after_source(&canonical_thumb_path, source).then_some(canonical_thumb_path)
            })
    };
    let generated_thumbnail_path = if let Some(cached_thumbnail_path) = reusable_path {
        // Thumbnail cached - dimensions not available without reading original file
        // Scanner will handle this case with a separate dimension read
        was_cached = true;
        cached_thumbnail_path.to_string_lossy().to_string()
    } else {
        let generation_started_at = std::time::Instant::now();

        // Need to generate - we'll capture dimensions from the decoded image
        let reader = ImageReader::open(path)
            .map_err(|e| format!("Failed to open image: {}", e))?
            .with_guessed_format()
            .map_err(|e| format!("Failed to guess format: {}", e))?;

        let mut decoder = reader
            .into_decoder()
            .map_err(|e| format!("Failed to initialize image decoder: {}", e))?;
        let orientation = decoder
            .orientation()
            .map_err(|e| format!("Failed to read image orientation: {}", e))?;
        let mut img = DynamicImage::from_decoder(decoder)
            .map_err(|e| format!("Failed to decode image: {}", e))?;
        img.apply_orientation(orientation);

        // Capture original dimensions before resizing
        original_dimensions = Some((img.width(), img.height()));

        // 1. Main Thumbnail (512px)
        // Optimization: Use Triangle (Bilinear) instead of CatmullRom (Bicubic/Lanczos) for speed.
        // For downscaling 4K -> 512px, the visual difference is minimal but performance difference is large.
        let thumb = img.resize(512, 512, FilterType::Triangle);
        let rgba = thumb.to_rgba8();
        let (width, height) = rgba.dimensions();

        let encoder = webp::Encoder::from_rgba(rgba.as_raw(), width, height);
        let webp_data = encoder.encode(85.0);

        replace_thumbnail(&thumb_path, &webp_data, Path::new(path), source)?;

        processing_ms = generation_started_at.elapsed().as_millis();

        thumb_path.to_string_lossy().to_string()
    };

    // 2. Micro Thumbnail (Disabled)
    // We no longer generate base64 micro-thumbnails to save DB space (~200MB/100k images)
    // generated_micro_thumbnail = Some(...);

    Ok(ThumbnailResult {
        thumbnail_path: generated_thumbnail_path,
        micro_thumbnail: None, // Always returning None now
        original_dimensions,
        was_cached,
        processing_ms,
    })
}

pub fn oriented_dimensions(dimensions: (u32, u32), orientation: Option<u8>) -> (u32, u32) {
    if matches!(orientation, Some(5..=8)) {
        (dimensions.1, dimensions.0)
    } else {
        dimensions
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GenericImageView, ImageBuffer, Rgba};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn generate_thumbnail(path: &str, thumbnail_dir: &str) -> Result<ThumbnailResult, String> {
        let source = fs::metadata(path).expect("source metadata");
        generate_thumbnail_for_repair(path, thumbnail_dir, false, None, &source)
    }

    fn set_modified(path: impl AsRef<Path>, time: SystemTime) {
        fs::File::options()
            .write(true)
            .open(path)
            .and_then(|file| file.set_modified(time))
            .expect("set file time");
    }

    #[test]
    fn only_known_facts_past_the_tolerance_count_as_an_overwrite() {
        // Every caller shares this rule. A false "overwritten" re-encodes whole libraries; the
        // file's own time and InvokeAI's created_at are different clocks.
        let stored = SourceFacts {
            modified_ms: 10_000,
            size: 200,
            is_invokeai: false,
        };
        let with = |modified_ms, size, is_invokeai| SourceFacts {
            modified_ms,
            size,
            is_invokeai,
        };
        for (current, overwritten) in [
            (with(10_000, 200, false), false),
            (with(12_000, 200, false), false),
            (with(8_000, 200, false), false),
            (with(12_001, 200, false), true),
            (with(7_999, 200, false), true),
            (with(10_000, 201, false), true),
            (with(0, 200, false), false),
            (with(10_000, 0, false), false),
            (with(99_000, 200, true), false),
            (with(99_000, 201, true), true),
        ] {
            assert_eq!(
                source_was_overwritten(stored, current),
                overwritten,
                "{current:?}"
            );
            assert_eq!(
                source_was_overwritten(current, stored),
                overwritten,
                "swapped {current:?}"
            );
        }
    }

    fn orientation_exif_payload(orientation: u16) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"Exif\0\0II");
        payload.extend_from_slice(&0x2Au16.to_le_bytes());
        payload.extend_from_slice(&8u32.to_le_bytes());
        payload.extend_from_slice(&1u16.to_le_bytes());
        payload.extend_from_slice(&0x0112u16.to_le_bytes());
        payload.extend_from_slice(&3u16.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&orientation.to_le_bytes());
        payload.extend_from_slice(&[0, 0]);
        payload.extend_from_slice(&0u32.to_le_bytes());
        payload
    }

    fn jpeg_with_orientation(width: u32, height: u32, orientation: u16) -> Vec<u8> {
        let image = image::RgbImage::from_pixel(width, height, image::Rgb([8, 16, 24]));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image)
            .expect("encode jpeg");
        let exif = orientation_exif_payload(orientation);

        let mut result = Vec::new();
        result.extend_from_slice(&jpeg[..2]);
        result.extend_from_slice(&[0xFF, 0xE1]);
        result.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        result.extend_from_slice(&exif);
        result.extend_from_slice(&jpeg[2..]);
        result
    }

    #[test]
    fn generated_thumbnail_applies_exif_orientation_before_sizing() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("ambit_thumb_orientation_{nonce}"));
        let source = root.join("source.jpg");
        let cache = root.join("cache");
        fs::create_dir_all(&root).expect("create temp root");
        fs::write(&source, jpeg_with_orientation(2, 1, 6)).expect("write source");

        let result = generate_thumbnail(
            source.to_string_lossy().as_ref(),
            cache.to_string_lossy().as_ref(),
        )
        .expect("generate thumbnail");
        let thumbnail = image::open(&result.thumbnail_path).expect("open thumbnail");

        assert_eq!(result.original_dimensions, Some((1, 2)));
        assert_eq!(thumbnail.dimensions(), (256, 512));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn force_regeneration_alternates_between_two_inactive_thumbnail_slots() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("ambit_force_thumbnail_{nonce}"));
        fs::create_dir_all(&temp_dir).expect("temp directory");
        let source_path = temp_dir.join("source.png");
        let thumbnail_dir = temp_dir.join("thumbs");
        ImageBuffer::from_pixel(8, 8, Rgba([255_u8, 0, 0, 255]))
            .save(&source_path)
            .expect("source image");

        let first = generate_thumbnail(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
        )
        .expect("initial thumbnail");
        fs::write(&first.thumbnail_path, b"stale").expect("replace thumbnail with stale bytes");
        set_modified(
            &first.thumbnail_path,
            SystemTime::now() + Duration::from_secs(3600),
        );
        let source = fs::metadata(&source_path).expect("source metadata");

        let cached = generate_thumbnail(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
        )
        .expect("cached thumbnail");
        assert!(cached.was_cached);
        assert_eq!(
            fs::read(&cached.thumbnail_path).expect("cached bytes"),
            b"stale"
        );

        let regenerated = generate_thumbnail_for_repair(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
            true,
            Some(&first.thumbnail_path),
            &source,
        )
        .expect("forced thumbnail");
        assert!(!regenerated.was_cached);
        assert_ne!(regenerated.thumbnail_path, first.thumbnail_path);
        assert_eq!(
            fs::read(&first.thumbnail_path).expect("preserved active bytes"),
            b"stale"
        );
        assert_ne!(
            fs::read(&regenerated.thumbnail_path).expect("regenerated bytes"),
            b"stale"
        );
        fs::write(&regenerated.thumbnail_path, b"active-replacement")
            .expect("replacement slot fixture");
        let cached_replacement = generate_thumbnail_for_repair(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
            false,
            Some(&regenerated.thumbnail_path),
            &source,
        )
        .expect("reuse active replacement slot");
        assert!(cached_replacement.was_cached);
        assert_eq!(
            cached_replacement.thumbnail_path,
            regenerated.thumbnail_path
        );

        let regenerated_again = generate_thumbnail_for_repair(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
            true,
            Some(&regenerated.thumbnail_path),
            &source,
        )
        .expect("second forced thumbnail");
        assert_eq!(regenerated_again.thumbnail_path, first.thumbnail_path);
        assert_eq!(
            fs::read(&regenerated.thumbnail_path).expect("preserved replacement bytes"),
            b"active-replacement"
        );
        fs::remove_dir_all(temp_dir).expect("clean up test directory");
    }

    #[cfg(windows)]
    #[test]
    fn force_regeneration_preserves_existing_thumbnail_when_inactive_slot_write_fails() {
        use std::fs::OpenOptions;
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_SHARE_READ: u32 = 0x0000_0001;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("ambit_force_thumbnail_failure_{nonce}"));
        fs::create_dir_all(&temp_dir).expect("temp directory");
        let source_path = temp_dir.join("source.png");
        let thumbnail_dir = temp_dir.join("thumbs");
        ImageBuffer::from_pixel(8, 8, Rgba([0_u8, 255, 0, 255]))
            .save(&source_path)
            .expect("source image");

        let existing = generate_thumbnail(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
        )
        .expect("initial thumbnail");
        fs::write(&existing.thumbnail_path, b"known-good-thumbnail")
            .expect("replace thumbnail with known bytes");

        let inactive_path = inactive_thumbnail_path(Path::new(&existing.thumbnail_path));
        fs::write(&inactive_path, b"inactive-slot").expect("inactive slot fixture");
        let destination_lock = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&inactive_path)
            .expect("lock inactive slot against writing");

        let error = generate_thumbnail_for_repair(
            source_path.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
            true,
            Some(&existing.thumbnail_path),
            &fs::metadata(&source_path).expect("source metadata"),
        )
        .expect_err("locked inactive slot must reject generation");
        assert!(
            error.contains("save thumbnail"),
            "unexpected error: {error}"
        );
        assert_eq!(
            fs::read(&existing.thumbnail_path).expect("preserved thumbnail bytes"),
            b"known-good-thumbnail"
        );
        // The slot being written can be in use too: the caller's path for the row may be old.
        assert_eq!(
            fs::read(&inactive_path).expect("written slot bytes"),
            b"inactive-slot"
        );
        assert_eq!(file_count(&thumbnail_dir), 2, "no temporary file stays");

        drop(destination_lock);
        fs::remove_dir_all(temp_dir).expect("clean up test directory");
    }

    fn file_count(dir: &Path) -> usize {
        fs::read_dir(dir).expect("thumbnail folder").count()
    }

    /// A folder with a source image, and its thumbnail slot holding `b"old thumbnail"`.
    fn slot_in_use(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("ambit_{name}_{nonce}"));
        let thumbnail_dir = root.join("thumbs");
        fs::create_dir_all(&thumbnail_dir).expect("thumbnail folder");
        let source = root.join("source.png");
        ImageBuffer::from_pixel(8, 8, Rgba([0_u8, 255, 0, 255]))
            .save(&source)
            .expect("source image");
        let slot = get_thumbnail_path(
            source.to_str().expect("source path"),
            thumbnail_dir.to_str().expect("thumbnail path"),
        );
        fs::write(&slot, b"old thumbnail").expect("slot in use");
        (root, source, slot)
    }

    #[test]
    fn thumbnail_is_replaced_in_one_step_so_a_slot_in_use_never_holds_half_a_file() {
        // The healer can hold an old path for the row and write the slot the row moved to. A reader
        // that has that file open must keep the whole old picture; a truncating write empties it.
        use std::io::Read;
        let (root, source, slot) = slot_in_use("slot_replaced");
        let mut reader = fs::File::open(&slot).expect("open slot in use");

        generate_thumbnail_for_repair(
            source.to_str().expect("source path"),
            slot.parent()
                .and_then(Path::to_str)
                .expect("thumbnail path"),
            true,
            None,
            &fs::metadata(&source).expect("source metadata"),
        )
        .expect("new thumbnail");

        let mut seen = Vec::new();
        reader.read_to_end(&mut seen).expect("read open slot");
        assert_eq!(seen, b"old thumbnail");
        assert_ne!(fs::read(&slot).expect("new slot bytes"), b"old thumbnail");
        assert_eq!(file_count(slot.parent().expect("folder")), 1);
        drop(reader);
        fs::remove_dir_all(root).expect("clean up test directory");
    }

    #[test]
    fn source_written_during_the_encode_does_not_replace_the_thumbnail() {
        // What was decoded may be half of the old and half of the new picture.
        let (root, source, slot) = slot_in_use("source_changed");
        let before = fs::metadata(&source).expect("metadata before the encode");
        for (case, size, modified) in [
            ("other size", 64, before.modified().expect("source time")),
            (
                "other time",
                8,
                before.modified().expect("source time") + Duration::from_millis(500),
            ),
        ] {
            ImageBuffer::from_pixel(size, size, Rgba([0_u8, 255, 0, 255]))
                .save(&source)
                .expect("source written again");
            set_modified(&source, modified);

            let error = generate_thumbnail_for_repair(
                source.to_str().expect("source path"),
                slot.parent()
                    .and_then(Path::to_str)
                    .expect("thumbnail path"),
                true,
                None,
                &before,
            )
            .expect_err(case);

            assert_eq!(error, SOURCE_CHANGED_ERROR, "{case}");
            assert_eq!(
                fs::read(&slot).expect("slot bytes"),
                b"old thumbnail",
                "{case}"
            );
            assert_eq!(file_count(slot.parent().expect("folder")), 1, "{case}");
        }
        fs::remove_dir_all(root).expect("clean up test directory");
    }
}
