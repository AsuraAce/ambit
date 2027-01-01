use super::models::ScanResult;
use crate::metadata;
use crate::thumb::{source_was_overwritten, SourceFacts};
use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

fn scan_metadata_chunks_for_path(
    path: &Path,
    extract_workflow: bool,
) -> Result<HashMap<String, String>, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut buffer = [0; 12];
    let _ = file.read(&mut buffer).map_err(|e| e.to_string())?;

    let is_png = buffer[0..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    let is_jpg = buffer[0..2] == [0xFF, 0xD8];
    let is_webp = &buffer[0..4] == b"RIFF" && &buffer[8..12] == b"WEBP";
    let mut chunks = HashMap::new();

    if is_jpg {
        if let Ok(c) = metadata::scan_jpeg_metadata(path) {
            chunks.extend(c);
        }
    }

    if is_webp && extract_workflow {
        if let Ok(c) = metadata::scan_webp_metadata(path) {
            chunks.extend(c);
        }
    }

    if is_png && extract_workflow {
        let mut reader = BufReader::new(file);
        // IMPORTANT: metadata::extract_png_chunks expects the reader at the start of the file
        // to verify the 8-byte PNG signature. Do not seek past the header here.
        reader.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        if let Ok(c) = metadata::extract_png_chunks(&mut reader) {
            chunks.extend(c);
        }
    }

    Ok(chunks)
}

/// What an image's row holds about its file and thumbnail before the scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StoredSource {
    pub facts: SourceFacts,
    pub thumbnail_path: Option<String>,
    /// An Ambit thumbnail that is queued for the healer.
    pub is_thumbnail_outdated: bool,
}

pub fn scan_image_internal(
    path: String,
    thumbnail_dir: Option<String>,
    skip_thumbnail: bool,
    extract_workflow: bool,
    default_tool: Option<String>,
) -> Result<ScanResult, String> {
    scan_image_with_stored_source(
        path,
        thumbnail_dir,
        skip_thumbnail,
        extract_workflow,
        default_tool,
        None,
    )
}

/// `stored` is the image's row, if it has one. Without it a cached thumbnail is only reused when
/// it is newer than the file.
pub(crate) fn scan_image_with_stored_source(
    path: String,
    thumbnail_dir: Option<String>,
    skip_thumbnail: bool,
    extract_workflow: bool,
    default_tool: Option<String>,
    stored: Option<&StoredSource>,
) -> Result<ScanResult, String> {
    // println!("[Scan] Starting: {}", path);
    // println!("[Scan] Starting: {}", path);

    let path_buf = PathBuf::from(&path);
    if path_buf.is_dir() {
        return Err("Path is a directory".to_string());
    }

    let metadata = std::fs::metadata(&path_buf).map_err(|e| e.to_string())?;
    let size = metadata.len();
    let modified = metadata
        .modified()
        .map(|t| {
            t.duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
        })
        .unwrap_or(0);

    let (photo_metadata, photo_metadata_error) =
        match metadata::photo::probe_photo_metadata(&path_buf) {
            Ok(value) => (value, None),
            Err(error) => {
                log::warn!("[Scan] Photo metadata probe failed for {}: {}", path, error);
                (None, Some(error.to_string()))
            }
        };
    let capture_wall_time_ms = photo_metadata
        .as_ref()
        .and_then(metadata::photo::PhotoMetadata::capture_wall_time_ms);

    // Try to read dimensions - if this fails, we may still be able to return a cached thumbnail
    // Optimization: When generating a thumbnail, we capture dimensions from that decode,
    // avoiding a second file open.

    let mut generated_thumbnail_path = String::new();
    let mut generated_micro_thumbnail: Option<String> = None;
    let mut generated_thumbnail_version = 0;
    let mut dimensions: (u32, u32) = (0, 0);
    let mut thumbnail_error: Option<String> = None;

    // Handle thumbnail generation/lookup
    if let Some(dir) = &thumbnail_dir {
        if !skip_thumbnail {
            let current = SourceFacts {
                modified_ms: modified as i64,
                size: size as i64,
                is_invokeai: false,
            };
            let needs_new_thumbnail = stored.is_some_and(|stored| {
                stored.is_thumbnail_outdated || source_was_overwritten(stored.facts, current)
            });
            match crate::thumb::generate_thumbnail_for_repair(
                &path,
                dir,
                needs_new_thumbnail,
                stored.and_then(|stored| stored.thumbnail_path.as_deref()),
                &metadata,
            ) {
                Ok(result) => {
                    generated_thumbnail_path = result.thumbnail_path;
                    generated_micro_thumbnail = result.micro_thumbnail;
                    if !result.was_cached {
                        generated_thumbnail_version = crate::thumb::CURRENT_THUMBNAIL_VERSION;
                    }

                    // Use dimensions from thumbnail generation (avoids second file open).
                    // A cached thumbnail has none; they are read separately below.
                    if let Some(dims) = result.original_dimensions {
                        dimensions = dims;
                    }
                }
                Err(e) => {
                    // Log failure but don't fail the scan
                    println!("[Thumb] Failed to generate thumbnail: {}", e);
                    thumbnail_error = Some(e.to_string());
                }
            }
        }
    }

    // Only read dimensions if we didn't get them from thumbnail generation
    if dimensions == (0, 0) {
        let dimensions_result = image::ImageReader::open(&path)
            .and_then(|r| r.with_guessed_format())
            .map_err(|e| e.to_string())
            .and_then(|r| r.into_dimensions().map_err(|e| e.to_string()));

        dimensions = match dimensions_result {
            Ok(dims) => crate::thumb::oriented_dimensions(
                dims,
                photo_metadata.as_ref().and_then(|photo| photo.orientation),
            ),
            Err(e) => {
                // If we have a thumbnail, return a partial result instead of failing completely
                if !generated_thumbnail_path.is_empty() {
                    return Ok(ScanResult {
                        width: 0,
                        height: 0,
                        size,
                        modified,
                        thumbnail: generated_thumbnail_path,
                        micro_thumbnail: generated_micro_thumbnail,
                        thumbnail_source: Some("ambit".to_string()),
                        thumbnail_version: generated_thumbnail_version,
                        detected_source_kind: metadata::photo::classify_source_kind(
                            false,
                            photo_metadata.as_ref(),
                        ),
                        photo_metadata,
                        photo_metadata_error,
                        capture_wall_time_ms,
                        chunks: HashMap::new(),
                        metadata: None,
                        error: Some(format!("Failed to read image dimensions: {}", e)),
                        thumbnail_error: None,
                    });
                }
                // No thumbnail and no dimensions - this is a real failure
                return Err(format!("Failed to read image dimensions: {}", e));
            }
        };
    }

    let chunks = scan_metadata_chunks_for_path(&path_buf, extract_workflow)?;

    let mut parsed_metadata = metadata::ImageMetadata::default();
    let mut found_metadata = false;
    let mut has_generated_evidence = default_tool
        .as_deref()
        .is_some_and(|tool| !tool.trim().is_empty() && !tool.eq_ignore_ascii_case("unknown"));

    // 1. A1111/Forge (Compatibility)
    if let Some(params) = chunks
        .get("parameters")
        .or_else(|| chunks.get("Parameters"))
        .or_else(|| chunks.get("PARAMETERS"))
    {
        parsed_metadata = metadata::extract_a1111_metadata(params, default_tool.clone());
        found_metadata = true;
        has_generated_evidence = true;
    }

    // 2. InvokeAI (Cumulative Merge & Tool Finalization)
    if let Some(content) = chunks
        .get("invokeai_metadata")
        .or_else(|| chunks.get("sd-metadata"))
        .or_else(|| chunks.get("dream_metadata"))
    {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(content) {
            let invoke_meta = metadata::extract_invokeai_metadata(&json);
            metadata::merge_metadata(&mut parsed_metadata, invoke_meta);
            // Finalize tool label: InvokeAI chunks exist, so it's an InvokeAI generation
            parsed_metadata.tool = "InvokeAI".to_string();
            found_metadata = true;
            has_generated_evidence = true;
        }
    }

    // 3. ComfyUI (Cumulative Merge & Tool Finalization)
    if chunks.contains_key("prompt") || chunks.contains_key("workflow") {
        metadata::comfyui::merge_comfyui_metadata(&mut parsed_metadata, &chunks);

        // Finalize tool label
        parsed_metadata.tool = "ComfyUI".to_string();
        found_metadata = true;
        has_generated_evidence = true;
    }

    if let Some(workflow) = chunks
        .get("graph")
        .or_else(|| chunks.get("invokeai_workflow"))
        .or_else(|| chunks.get("invokeai_graph"))
    {
        parsed_metadata.workflow_json = Some(workflow.clone());
        // These chunk names are InvokeAI-specific, set tool if not already set by specific parser
        if parsed_metadata.tool.is_empty() || parsed_metadata.tool == "Automatic1111" {
            parsed_metadata.tool = "InvokeAI".to_string();
        }
        found_metadata = true;
        has_generated_evidence = true;
    }

    if parsed_metadata.generation_type == "unknown" {
        parsed_metadata.generation_type = metadata::detect_generation_type(&path_buf);
    }

    if parsed_metadata.generation_type == "grid" {
        parsed_metadata.is_grid = true;
    }

    if parsed_metadata.generation_type != "unknown" {
        found_metadata = true;
    }

    // 4. XMP Metadata (Subject: Favorite) - Common in older InvokeAI / other tools
    if !parsed_metadata.is_favorite {
        if let Some(xmp) = chunks.get("XML:com.adobe.xmp") {
            // Optimization: First check if "favorite" exists at all to avoid Regex overhead
            if xmp.contains("favorite") {
                // Pattern matches <rdf:li>favorite</rdf:li> with optional whitespace handling
                // This covers standard XMP Bag/Seq array items
                if let Ok(re) = regex::Regex::new(r"<\s*rdf:li\s*>\s*favorite\s*<\s*/\s*rdf:li\s*>")
                {
                    if re.is_match(xmp) {
                        parsed_metadata.is_favorite = true;
                        found_metadata = true;
                    }
                }
            }
        }
    }

    // Check for Legacy Favorite tag in generic chunks (Subject, Keywords, Description)
    // Common in XMP/IPTC or standard PNG chunks used by older managers
    if !parsed_metadata.is_favorite {
        let is_fav = chunks
            .get("Subject")
            .or_else(|| chunks.get("Keywords"))
            .or_else(|| chunks.get("Description"))
            .map(|s| s.to_lowercase().contains("favorite"))
            .unwrap_or(false);

        if is_fav {
            parsed_metadata.is_favorite = true;
            // Ensure we consider metadata found if we found a favorite tag,
            // so that the metadata object (and thus the flag) is returned.
            found_metadata = true;
        }
    }

    let chunks_to_return = chunks;

    let metadata_obj = if found_metadata {
        Some(parsed_metadata)
    } else {
        None
    };

    let has_thumbnail = !generated_thumbnail_path.is_empty();
    let detected_source_kind =
        metadata::photo::classify_source_kind(has_generated_evidence, photo_metadata.as_ref());

    Ok(ScanResult {
        width: dimensions.0,
        height: dimensions.1,
        size,
        modified,
        thumbnail: if has_thumbnail {
            generated_thumbnail_path
        } else {
            String::new()
        },
        micro_thumbnail: generated_micro_thumbnail,
        thumbnail_source: if has_thumbnail {
            Some("ambit".to_string())
        } else {
            None
        },
        thumbnail_version: generated_thumbnail_version,
        detected_source_kind,
        photo_metadata,
        photo_metadata_error,
        capture_wall_time_ms,
        chunks: chunks_to_return,
        metadata: metadata_obj,
        error: None,
        thumbnail_error,
    })
}

pub fn scan_image_workflow(path: String) -> Result<Option<String>, String> {
    let path_obj = std::path::Path::new(&path);
    if !path_obj.exists() {
        return Ok(None);
    }

    let chunks = match scan_metadata_chunks_for_path(path_obj, true) {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };

    // 1. Prioritize Dedicated Workflow Chunks
    if let Some(workflow) = chunks
        .get("invokeai_workflow")
        .or_else(|| chunks.get("workflow"))
        .or_else(|| chunks.get("invokeai_graph"))
        .or_else(|| chunks.get("graph"))
    {
        return Ok(Some(workflow.clone()));
    }

    // 2. Fallback to Metadata Chunks
    if let Some(content) = chunks
        .get("invokeai_metadata")
        .or_else(|| chunks.get("sd-metadata"))
        .or_else(|| chunks.get("dream_metadata"))
    {
        return Ok(Some(content.clone()));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use exif::experimental::Writer as ExifWriter;
    use exif::{Field, In, Tag, Value};
    use image::ImageEncoder;
    use std::io::{Cursor, Write};
    use std::path::PathBuf;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFFFFFFu32;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                if crc & 1 != 0 {
                    crc = (crc >> 1) ^ 0xEDB88320;
                } else {
                    crc >>= 1;
                }
            }
        }
        !crc
    }

    fn unique_test_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after Unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("ambit_{name}_{nanos}"))
    }

    fn exif_ascii_tags_payload(tags: &[(u16, &str)]) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"Exif\0\0");
        payload.extend_from_slice(b"II");
        payload.extend_from_slice(&0x2Au16.to_le_bytes());
        payload.extend_from_slice(&8u32.to_le_bytes());

        payload.extend_from_slice(&(tags.len() as u16).to_le_bytes());
        let data_start = 8 + 2 + (tags.len() * 12) + 4;
        let mut data_offset = data_start as u32;
        let mut data_values = Vec::new();

        for (tag, value) in tags {
            let mut bytes = value.as_bytes().to_vec();
            bytes.push(0);

            payload.extend_from_slice(&tag.to_le_bytes());
            payload.extend_from_slice(&2u16.to_le_bytes());
            payload.extend_from_slice(&(bytes.len() as u32).to_le_bytes());

            if bytes.len() <= 4 {
                let mut inline = [0; 4];
                inline[..bytes.len()].copy_from_slice(&bytes);
                payload.extend_from_slice(&inline);
            } else {
                payload.extend_from_slice(&data_offset.to_le_bytes());
                data_offset += bytes.len() as u32;
                data_values.extend_from_slice(&bytes);
            }
        }

        payload.extend_from_slice(&0u32.to_le_bytes());
        payload.extend_from_slice(&data_values);
        payload
    }

    fn jpeg_image_with_exif(exif_payload: &[u8]) -> Vec<u8> {
        let image = image::RgbImage::from_pixel(1, 1, image::Rgb([8, 16, 24]));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image)
            .expect("encode test jpeg");
        assert_eq!(&jpeg[0..2], &[0xFF, 0xD8]);

        let mut result = Vec::new();
        result.extend_from_slice(&jpeg[0..2]);
        result.extend_from_slice(&[0xFF, 0xE1]);
        result.extend_from_slice(&((exif_payload.len() + 2) as u16).to_be_bytes());
        result.extend_from_slice(exif_payload);
        result.extend_from_slice(&jpeg[2..]);
        result
    }

    fn raw_exif_fields_payload(fields: &[Field]) -> Vec<u8> {
        let mut writer = ExifWriter::new();
        for field in fields {
            writer.push_field(field);
        }
        let mut cursor = Cursor::new(Vec::new());
        writer.write(&mut cursor, true).expect("write test EXIF");
        cursor.into_inner()
    }

    fn exif_fields_payload(fields: &[Field]) -> Vec<u8> {
        let mut payload = b"Exif\0\0".to_vec();
        payload.extend_from_slice(&raw_exif_fields_payload(fields));
        payload
    }

    fn exif_ascii_field(tag: Tag, value: &str) -> Field {
        let mut bytes = value.as_bytes().to_vec();
        bytes.push(0);
        Field {
            tag,
            ifd_num: In::PRIMARY,
            value: Value::Ascii(vec![bytes]),
        }
    }

    fn exif_short_field(tag: Tag, value: u16) -> Field {
        Field {
            tag,
            ifd_num: In::PRIMARY,
            value: Value::Short(vec![value]),
        }
    }

    fn png_or_webp_with_exif(extension: &str, fields: &[Field]) -> Vec<u8> {
        let pixels = [24_u8; 2 * 3];
        let exif = raw_exif_fields_payload(fields);
        let mut encoded = Vec::new();
        match extension {
            "png" => {
                let mut encoder = image::codecs::png::PngEncoder::new(&mut encoded);
                encoder
                    .set_exif_metadata(exif)
                    .expect("PNG should support EXIF metadata");
                encoder
                    .write_image(&pixels, 2, 1, image::ExtendedColorType::Rgb8)
                    .expect("encode test PNG");
            }
            "webp" => {
                let mut encoder = image::codecs::webp::WebPEncoder::new_lossless(&mut encoded);
                encoder
                    .set_exif_metadata(exif)
                    .expect("WebP should support EXIF metadata");
                encoder
                    .write_image(&pixels, 2, 1, image::ExtendedColorType::Rgb8)
                    .expect("encode test WebP");
            }
            _ => unreachable!("unsupported test container"),
        }
        encoded
    }

    fn png_image_with_text_chunks(chunks: &[(&str, &str)]) -> Vec<u8> {
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

        let mut ihdr = b"IHDR".to_vec();
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[1, 0, 0, 0, 0]);
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(&ihdr);
        png.extend_from_slice(&crc32(&ihdr).to_be_bytes());

        for (keyword, value) in chunks {
            let mut text = b"tEXt".to_vec();
            text.extend_from_slice(keyword.as_bytes());
            text.push(0);
            text.extend_from_slice(value.as_bytes());
            png.extend_from_slice(&((text.len() - 4) as u32).to_be_bytes());
            png.extend_from_slice(&text);
            png.extend_from_slice(&crc32(&text).to_be_bytes());
        }

        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IDAT");
        png.extend_from_slice(&crc32(b"IDAT").to_be_bytes());
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IEND");
        png.extend_from_slice(&0xAE426082u32.to_be_bytes());
        png
    }

    #[test]
    fn test_scan_image_internal_png_metadata() {
        let png = png_image_with_text_chunks(&[(
            "parameters",
            "Steps: 20, Sampler: Euler a, CFG scale: 7, Seed: 12345, Model: test-model",
        )]);

        let test_path = "test_metadata_fix.png";
        let mut f = File::create(test_path).unwrap();
        f.write_all(&png).unwrap();

        let result = scan_image_internal(test_path.to_string(), None, true, true, None).unwrap();
        let _ = std::fs::remove_file(test_path);

        let metadata = result.metadata.expect("Metadata should exist");
        assert_eq!(metadata.steps, 20);
        assert_eq!(metadata.model, "test-model");
    }

    #[test]
    fn test_scan_image_internal_preserves_first_explicit_zero_f32_values_across_chunks() {
        let png = png_image_with_text_chunks(&[
            (
                "parameters",
                "prompt\nSteps: 20, CFG scale: 0, Denoising strength: 0",
            ),
            (
                "invokeai_metadata",
                r#"{"cfg_scale":7,"denoising_strength":0.6}"#,
            ),
        ]);
        let path = unique_test_path("mixed_a1111_invoke_zero_f32.png");
        std::fs::write(&path, png).expect("write test png");

        let result =
            scan_image_internal(path.to_string_lossy().to_string(), None, true, true, None)
                .expect("scan mixed metadata png");
        let _ = std::fs::remove_file(&path);

        let metadata = result.metadata.expect("metadata should exist");
        assert_eq!(metadata.tool, "InvokeAI");
        assert_eq!(metadata.cfg, 0.0);
        assert_eq!(metadata.denoising_strength, Some(0.0));
    }

    #[test]
    fn test_scan_image_internal_falls_through_invalid_a1111_f32_values() {
        let cases = [
            (
                "nan_cfg_overflow_denoise",
                "prompt\nSteps: 20, CFG scale: NaN, Denoising strength: 3.4028236e38",
                r#"{"cfg_scale":7,"denoising_strength":0.45}"#,
                7.0,
                0.45,
            ),
            (
                "overflow_cfg_nan_denoise",
                "prompt\nSteps: 20, CFG scale: 3.4028236e38, Denoising strength: NaN",
                r#"{"cfg_scale":8,"denoising_strength":0.55}"#,
                8.0,
                0.55,
            ),
        ];

        for (suffix, parameters, invoke, expected_cfg, expected_denoising) in cases {
            let png = png_image_with_text_chunks(&[
                ("parameters", parameters),
                ("invokeai_metadata", invoke),
            ]);
            let path = unique_test_path(&format!("mixed_a1111_invoke_{suffix}.png"));
            std::fs::write(&path, png).expect("write test png");

            let result =
                scan_image_internal(path.to_string_lossy().to_string(), None, true, true, None)
                    .expect("scan mixed metadata png");
            let _ = std::fs::remove_file(&path);

            let metadata = result.metadata.expect("metadata should exist");
            assert_eq!(metadata.tool, "InvokeAI");
            assert_eq!(metadata.cfg, expected_cfg);
            assert_eq!(metadata.denoising_strength, Some(expected_denoising));
        }
    }

    #[test]
    fn test_scan_image_internal_jpeg_comfy_exif_metadata() {
        let workflow = r#"{"nodes":[]}"#;
        let prompt = r#"{
            "1":{"class_type":"CheckpointLoaderSimple","inputs":{"ckpt_name":"test-model.safetensors"}},
            "2":{"class_type":"CLIPTextEncode","inputs":{"text":"positive prompt","clip":["1",1]}},
            "3":{"class_type":"CLIPTextEncode","inputs":{"text":"negative prompt","clip":["1",1]}},
            "4":{"class_type":"EmptyLatentImage","inputs":{"width":512,"height":512}},
            "5":{"class_type":"KSampler","inputs":{"seed":123,"steps":20,"cfg":7.0,"sampler_name":"euler","scheduler":"normal","model":["1",0],"positive":["2",0],"negative":["3",0],"latent_image":["4",0]}},
            "6":{"class_type":"VAEDecode","inputs":{"samples":["5",0],"vae":["1",2]}},
            "7":{"class_type":"SaveImage","inputs":{"images":["6",0]}}
        }"#;
        let workflow_tag = format!("workflow:{workflow}");
        let prompt_tag = format!("prompt:{prompt}");
        let exif = exif_ascii_tags_payload(&[(0x010F, &workflow_tag), (0x0110, &prompt_tag)]);
        let jpeg = jpeg_image_with_exif(&exif);
        let path = unique_test_path("jpeg_comfy_exif.jpg");
        std::fs::write(&path, jpeg).expect("write test jpeg");

        let result =
            scan_image_internal(path.to_string_lossy().to_string(), None, true, true, None)
                .unwrap();
        let _ = std::fs::remove_file(&path);

        let metadata = result.metadata.expect("metadata should exist");
        assert_eq!(metadata.tool, "ComfyUI");
        assert_eq!(metadata.workflow_json.as_deref(), Some(workflow));
        assert_eq!(metadata.steps, 20);
        assert_eq!(metadata.cfg, 7.0);
        assert_eq!(metadata.seed, Some(123));
        assert_eq!(metadata.sampler, "euler (normal)");
        assert_eq!(metadata.model, "test_model");
        assert_eq!(metadata.positive_prompt, "positive prompt");
        assert_eq!(metadata.negative_prompt, "negative prompt");
        assert_eq!(
            result.detected_source_kind,
            metadata::photo::SourceKind::Generated
        );
    }

    #[test]
    fn test_scan_image_internal_classifies_camera_jpeg_and_keeps_capture_wall_time() {
        let exif = exif_fields_payload(&[
            exif_ascii_field(Tag::Make, "Test Camera Co"),
            exif_ascii_field(Tag::Model, "Camera One"),
            exif_ascii_field(Tag::DateTimeOriginal, "2026:07:29 14:15:16"),
        ]);
        let jpeg = jpeg_image_with_exif(&exif);
        let path = unique_test_path("camera_photo.jpg");
        std::fs::write(&path, jpeg).expect("write test jpeg");

        let result =
            scan_image_internal(path.to_string_lossy().to_string(), None, true, true, None)
                .expect("scan camera jpeg");
        let _ = std::fs::remove_file(&path);

        assert_eq!(
            result.detected_source_kind,
            metadata::photo::SourceKind::Photograph
        );
        assert_eq!(
            result
                .photo_metadata
                .as_ref()
                .and_then(|photo| photo.camera_model.as_deref()),
            Some("Camera One")
        );
        assert!(result.capture_wall_time_ms.is_some());
        assert_eq!(result.photo_metadata_error, None);
    }

    #[test]
    fn scanner_applies_png_and_webp_exif_orientation_to_dimensions_and_thumbnails() {
        for extension in ["png", "webp"] {
            let source = unique_test_path(&format!("camera_photo.{extension}"));
            let thumbnail_dir = unique_test_path(&format!("camera_photo_{extension}_thumbs"));
            let fields = [
                exif_ascii_field(Tag::Make, "Test Camera Co"),
                exif_ascii_field(Tag::Model, "Camera One"),
                exif_ascii_field(Tag::DateTimeOriginal, "2026:07:29 14:15:16"),
                exif_short_field(Tag::Orientation, 6),
            ];
            std::fs::write(&source, png_or_webp_with_exif(extension, &fields))
                .expect("write test photo");

            let refresh_scan =
                scan_image_internal(source.to_string_lossy().to_string(), None, true, true, None)
                    .expect("scan camera photo for metadata refresh");
            let result = scan_image_internal(
                source.to_string_lossy().to_string(),
                Some(thumbnail_dir.to_string_lossy().to_string()),
                false,
                true,
                None,
            )
            .expect("scan camera photo");
            let thumbnail = image::open(&result.thumbnail).expect("open generated thumbnail");

            assert_eq!(
                result.detected_source_kind,
                metadata::photo::SourceKind::Photograph
            );
            assert_eq!(
                (refresh_scan.width, refresh_scan.height),
                (1, 2),
                "metadata refresh scans must persist display-oriented dimensions"
            );
            assert_eq!((result.width, result.height), (1, 2));
            assert_eq!(
                result.thumbnail_version,
                crate::thumb::CURRENT_THUMBNAIL_VERSION
            );
            assert_eq!((thumbnail.width(), thumbnail.height()), (256, 512));
            assert_eq!(result.photo_metadata_error, None);

            let _ = std::fs::remove_file(source);
            let _ = std::fs::remove_dir_all(thumbnail_dir);
        }
    }

    #[test]
    fn cached_thumbnail_without_catalog_version_remains_upgradeable() {
        let path = unique_test_path("cached_thumbnail.jpg");
        let thumbnail_dir = unique_test_path("cached_thumbnail_dir");
        std::fs::create_dir_all(&thumbnail_dir).expect("create thumbnail directory");
        let image = image::RgbImage::from_pixel(2, 1, image::Rgb([8, 16, 24]));
        image
            .save_with_format(&path, image::ImageFormat::Jpeg)
            .expect("write source jpeg");
        let cached_path = crate::thumb::get_thumbnail_path(
            path.to_string_lossy().as_ref(),
            thumbnail_dir.to_string_lossy().as_ref(),
        );
        std::fs::write(&cached_path, b"legacy cached thumbnail").expect("write cached thumbnail");
        set_modified(&cached_path, SystemTime::now() + Duration::from_secs(3600));

        let result = scan_image_internal(
            path.to_string_lossy().to_string(),
            Some(thumbnail_dir.to_string_lossy().to_string()),
            false,
            false,
            None,
        )
        .expect("scan image with cached thumbnail");

        assert_eq!(result.thumbnail.as_str(), cached_path.to_string_lossy());
        assert_eq!(
            result.thumbnail_version, 0,
            "a cache file without a trusted catalog version must be regenerated"
        );
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(thumbnail_dir);
    }

    fn set_modified(path: &Path, time: SystemTime) {
        File::options()
            .write(true)
            .open(path)
            .and_then(|file| file.set_modified(time))
            .expect("set file time");
    }

    /// An image with a thumbnail from its last import, and what its row holds about it.
    struct ScannedImage {
        root: PathBuf,
        source: PathBuf,
        thumbnail_dir: PathBuf,
        stored: StoredSource,
    }

    impl ScannedImage {
        fn new(name: &str) -> Self {
            let root = unique_test_path(name);
            std::fs::create_dir_all(&root).expect("create test folder");
            let source = root.join("image.png");
            image::RgbImage::from_pixel(4, 4, image::Rgb([255, 0, 0]))
                .save(&source)
                .expect("write source");
            let mut image = Self {
                thumbnail_dir: root.join("thumbs"),
                root,
                source,
                stored: StoredSource {
                    facts: SourceFacts {
                        modified_ms: 0,
                        size: 0,
                        is_invokeai: false,
                    },
                    thumbnail_path: None,
                    is_thumbnail_outdated: false,
                },
            };
            let first = image.scan(None);
            image.store(&first);
            image
        }

        fn scan(&self, stored: Option<&StoredSource>) -> ScanResult {
            scan_image_with_stored_source(
                self.source.to_string_lossy().to_string(),
                Some(self.thumbnail_dir.to_string_lossy().to_string()),
                false,
                true,
                None,
                stored,
            )
            .expect("scan image")
        }

        fn store(&mut self, result: &ScanResult) {
            self.stored.facts.modified_ms = result.modified as i64;
            self.stored.facts.size = result.size as i64;
            self.stored.thumbnail_path = Some(result.thumbnail.clone());
        }

        /// Replaces the file with an 8 x 8 blue picture last written at `modified`.
        fn overwrite(&self, modified: SystemTime) {
            image::RgbImage::from_pixel(8, 8, image::Rgb([0, 0, 255]))
                .save(&self.source)
                .expect("overwrite source");
            set_modified(&self.source, modified);
        }
    }

    impl Drop for ScannedImage {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn shows_blue(thumbnail: &str) -> bool {
        let pixel = image::open(thumbnail)
            .expect("open thumbnail")
            .to_rgb8()
            .get_pixel(10, 10)
            .0;
        pixel[2] > 200 && pixel[0] < 50
    }

    #[test]
    fn overwritten_image_gets_a_new_thumbnail_and_keeps_the_old_file() {
        // #627. The older time is a restored backup: the cached thumbnail is newer than the file
        // then, so only the stored time shows the change.
        for (name, modified) in [
            (
                "overwrite_newer",
                SystemTime::now() + Duration::from_secs(60),
            ),
            (
                "overwrite_older",
                SystemTime::now() - Duration::from_secs(86_400),
            ),
        ] {
            let mut image = ScannedImage::new(name);
            let mut used = Vec::new();
            // The second round starts from the replacement slot.
            for round in 0..2_u64 {
                let old_path = image.stored.thumbnail_path.clone().expect("old thumbnail");
                let old_bytes = std::fs::read(&old_path).expect("old thumbnail bytes");
                image.overwrite(modified + Duration::from_secs(round * 10));

                let result = image.scan(Some(&image.stored));

                assert_ne!(result.thumbnail, old_path, "{name} round {round}");
                assert!(shows_blue(&result.thumbnail), "{name} round {round}");
                assert_eq!(
                    result.thumbnail_version,
                    crate::thumb::CURRENT_THUMBNAIL_VERSION
                );
                assert_eq!(
                    std::fs::read(&old_path).expect("row still points here"),
                    old_bytes,
                    "{name} round {round}"
                );
                used.push(old_path);
                image.store(&result);
            }
            assert_eq!(
                image.stored.thumbnail_path.as_ref(),
                used.first(),
                "old thumbnails must not pile up: the two slots alternate"
            );
        }
    }

    #[test]
    fn unchanged_image_reuses_its_thumbnail() {
        // The thumbnail is made within the file-time tolerance here, as in every Live Watch import,
        // so it must be the row that vouches for it.
        let image = ScannedImage::new("unchanged");
        let old_path = image.stored.thumbnail_path.clone().expect("old thumbnail");
        std::fs::write(&old_path, b"kept").expect("mark the thumbnail");

        let result = image.scan(Some(&image.stored));

        assert_eq!(result.thumbnail, old_path);
        assert_eq!(std::fs::read(&old_path).expect("thumbnail"), b"kept");
        assert_eq!(result.thumbnail_version, 0);
    }

    #[test]
    fn queued_thumbnail_is_replaced_even_when_the_row_already_has_the_new_time() {
        // A folder scan stores the overwritten file's time but makes no thumbnail.
        let mut image = ScannedImage::new("queued");
        image.overwrite(SystemTime::now() + Duration::from_secs(60));
        let skipped = scan_image_internal(
            image.source.to_string_lossy().to_string(),
            None,
            true,
            true,
            None,
        )
        .expect("folder scan");
        image.stored.facts.modified_ms = skipped.modified as i64;
        image.stored.facts.size = skipped.size as i64;
        image.stored.is_thumbnail_outdated = true;

        let result = image.scan(Some(&image.stored));

        assert!(shows_blue(&result.thumbnail));
    }

    #[test]
    fn image_without_a_row_only_reuses_a_thumbnail_newer_than_its_file() {
        let image = ScannedImage::new("no_row");
        let cached = image.stored.thumbnail_path.clone().expect("thumbnail");
        set_modified(
            Path::new(&cached),
            SystemTime::now() + Duration::from_secs(3600),
        );
        assert_eq!(image.scan(None).thumbnail_version, 0);

        image.overwrite(SystemTime::now() + Duration::from_secs(7200));
        let result = image.scan(None);

        assert!(shows_blue(&result.thumbnail));
        assert_eq!(
            result.thumbnail_version,
            crate::thumb::CURRENT_THUMBNAIL_VERSION
        );
    }

    // Not every file system records when a file was created; Windows always does.
    #[cfg(windows)]
    #[test]
    fn image_without_a_row_copied_in_with_an_old_time_gets_a_new_thumbnail() {
        // A copy keeps the original's modified time, so only the created time shows it is new here.
        let image = ScannedImage::new("no_row_old_copy");
        let cached = image.stored.thumbnail_path.clone().expect("thumbnail");
        let hours_ago = |hours: u64| SystemTime::now() - Duration::from_secs(hours * 3600);
        set_modified(Path::new(&cached), hours_ago(1));
        image.overwrite(hours_ago(24));

        assert!(shows_blue(&image.scan(None).thumbnail));
    }

    #[test]
    fn failed_regeneration_leaves_the_current_thumbnail_untouched() {
        // Half a file, as a generator writes it: the size is readable but the picture is not.
        let image = ScannedImage::new("failed_regeneration");
        let old_path = image.stored.thumbnail_path.clone().expect("old thumbnail");
        let old_bytes = std::fs::read(&old_path).expect("old thumbnail bytes");
        let mut noise = image::RgbImage::new(64, 64);
        for (x, y, pixel) in noise.enumerate_pixels_mut() {
            *pixel = image::Rgb([(x * 37 + y * 91) as u8, (x * y) as u8, (x ^ y) as u8]);
        }
        noise.save(&image.source).expect("new picture");
        let bytes = std::fs::read(&image.source).expect("new bytes");
        std::fs::write(&image.source, &bytes[..bytes.len() / 2]).expect("truncate");

        let result = image.scan(Some(&image.stored));

        assert!(result.thumbnail_error.is_some());
        assert!(result.thumbnail.is_empty());
        assert_eq!(
            std::fs::read(&old_path).expect("current thumbnail"),
            old_bytes
        );
    }

    #[test]
    fn thumbnail_failure_keeps_the_scan_successful_so_the_image_still_imports() {
        let path = unique_test_path("thumbnail_failure.png");
        let image = image::RgbImage::from_pixel(3, 2, image::Rgb([8, 16, 24]));
        image
            .save_with_format(&path, image::ImageFormat::Png)
            .expect("write source png");
        // A file where the thumbnail folder should be: the thumbnail cannot be saved.
        let blocked_dir = unique_test_path("thumbnail_failure_blocked_dir");
        std::fs::write(&blocked_dir, b"not a folder").expect("write blocking file");

        let result = scan_image_internal(
            path.to_string_lossy().to_string(),
            Some(blocked_dir.to_string_lossy().to_string()),
            false,
            true,
            None,
        )
        .expect("scan image whose thumbnail cannot be saved");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&blocked_dir);

        assert_eq!(
            result.error, None,
            "a thumbnail failure must not fail the scan, or Live Watch drops the image"
        );
        assert!(result.thumbnail_error.is_some());
        assert!(result.thumbnail.is_empty());
        assert_eq!(result.thumbnail_source, None);
        assert_eq!((result.width, result.height), (3, 2));
    }

    #[test]
    fn test_scan_image_internal_xmp_favorite() {
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]; // Header

        // IHDR
        let mut ihdr_data = Vec::new();
        ihdr_data.extend_from_slice(b"IHDR");
        ihdr_data.extend_from_slice(&1u32.to_be_bytes());
        ihdr_data.extend_from_slice(&1u32.to_be_bytes());
        ihdr_data.extend_from_slice(&[1, 0, 0, 0, 0]);

        png.extend_from_slice(&13u32.to_be_bytes());
        let crc = crc32(&ihdr_data);
        png.extend_from_slice(&ihdr_data);
        png.extend_from_slice(&crc.to_be_bytes());

        // iTXt chunk: XML:com.adobe.xmp
        let keyword = b"XML:com.adobe.xmp";
        let xmp_content = b"<x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'><rdf:Description rdf:about=''><dc:subject><rdf:Bag><rdf:li>favorite</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>";

        let mut text_data = Vec::new();
        text_data.extend_from_slice(keyword);
        text_data.push(0); // null sep
        text_data.push(0); // compression flag
        text_data.push(0); // compression method
        text_data.push(0); // lang tag empty
        text_data.push(0); // trans msg empty
        text_data.extend_from_slice(xmp_content);

        png.extend_from_slice(&(text_data.len() as u32).to_be_bytes());
        png.extend_from_slice(b"iTXt");
        png.extend_from_slice(&text_data);
        let text_crc = crc32(&text_data);
        png.extend_from_slice(&text_crc.to_be_bytes());

        // IDAT
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IDAT");
        png.extend_from_slice(&crc32(b"IDAT").to_be_bytes());

        // IEND
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IEND");
        png.extend_from_slice(&0xAE426082u32.to_be_bytes());

        let test_path = "test_xmp_fav.png";
        let mut f = File::create(test_path).unwrap();
        f.write_all(&png).unwrap();

        let result = scan_image_internal(test_path.to_string(), None, true, true, None).unwrap();
        let _ = std::fs::remove_file(test_path);

        let metadata = result.metadata.expect("Metadata should exist");
        assert!(metadata.is_favorite);
    }
}
