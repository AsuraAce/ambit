//! The copy of the library that is made right before a new Ambit version upgrades it.
//!
//! Earlier versions cannot open an upgraded library, so this copy is the way back. It is kept
//! apart from the three daily backups, which would replace it within days, and only the newest
//! one stays. After an upgrade that stopped halfway, the copy made before it stays as well.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use chrono::{DateTime, Local};
use rusqlite::{Connection, ErrorCode};

use super::backup::{
    ensure_backup_path_stays_in_dir, list_backups_internal, partial_file_name, resolve_backup_dir,
    sweep_stale_partials,
};
use super::{configure_connection, resolve_db_path};

const FILE_PREFIX: &str = "images_before-upgrade_v";
/// How long each step waits for another program to let go of the library before the user is asked.
const LOCK_WAIT: Duration = Duration::from_secs(10);
/// Another program holds it, or this process still upgrades it for a page that was reloaded.
const LIBRARY_IN_USE: &str = "The library is still in use. Wait a moment, then try again.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Upgrade {
    from: i64,
    to: i64,
}

impl Upgrade {
    fn file_name(self, now: &DateTime<Local>) -> String {
        format!(
            "{FILE_PREFIX}{}-v{}_{}.db",
            self.from,
            self.to,
            now.format("%Y-%m-%d_%H-%M-%S")
        )
    }

    fn of_file(name: &str) -> Option<Self> {
        let (from, rest) = name.strip_prefix(FILE_PREFIX)?.split_once("-v")?;
        let (to, _) = rest.split_once('_')?;
        Some(Self {
            from: from.parse().ok()?,
            to: to.parse().ok()?,
        })
    }
}

/// Whether a file in the backup folder is a copy made before an upgrade.
pub(super) fn is_upgrade_backup(name: &str) -> bool {
    Upgrade::of_file(name).is_some()
}

/// Copies the library if opening it will upgrade it. Startup calls this before it loads the
/// database, which runs the migrations, and asks the user what to do when it fails.
#[tauri::command(rename_all = "camelCase")]
#[specta::specta]
pub async fn back_up_before_upgrade(app: tauri::AppHandle) -> Result<(), String> {
    let registered = super::migrations::registered_versions();
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let made = back_up_in(
            &resolve_db_path(&app)?,
            || resolve_backup_dir(&app),
            &registered,
            Local::now(),
            free_space,
        )
        .inspect_err(|error| log::error!("[Backup] No backup before the upgrade: {error}"))?;
        if made.is_some() {
            log::info!(
                "[Backup] Library copied before the upgrade in {} ms",
                started.elapsed().as_millis()
            );
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The backup folder is only looked up when a copy is needed: a folder that cannot be used must
/// not stop a start that upgrades nothing.
fn back_up_in(
    db_path: &Path,
    backup_dir: impl FnOnce() -> Result<PathBuf, String>,
    registered: &[i64],
    now: DateTime<Local>,
    free_space: impl Fn(&Path) -> Option<u64>,
) -> Result<Option<PathBuf>, String> {
    // A reload during the copy starts a second one, which would not know the first one's file.
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);

    let Some(upgrade) = pending_upgrade(db_path, registered)? else {
        return Ok(None);
    };
    let backup_dir = backup_dir()?;
    sweep_stale_partials(&backup_dir);
    require_space(db_path, free_space(&backup_dir))?;

    let earlier: Vec<(Upgrade, PathBuf)> = list_backups_internal(&backup_dir)?
        .into_iter()
        .filter_map(|backup| Some((Upgrade::of_file(&backup.name)?, PathBuf::from(backup.path))))
        .collect();
    let name = upgrade.file_name(&now);
    let backup_path = backup_dir.join(&name);
    ensure_backup_path_stays_in_dir(&backup_dir, &backup_path)?;
    let partial_path = backup_dir.join(partial_file_name(&name));
    let copied = copy_library(db_path, &partial_path, LOCK_WAIT)
        .and_then(|()| check_copy(&partial_path, upgrade.from))
        .and_then(|()| {
            fs::rename(&partial_path, &backup_path)
                .map_err(|e| format!("The backup file could not be finished: {e}"))
        });
    if let Err(error) = copied {
        let _ = fs::remove_file(&partial_path);
        return Err(error);
    }

    for (made, path) in earlier {
        // The library stopped inside that earlier upgrade: the version the user came from can
        // open only the copy made before it, so that one stays too.
        let half_finished = made.from < upgrade.from && upgrade.from < made.to;
        if half_finished || path == backup_path {
            continue;
        }
        if let Err(error) = fs::remove_file(path) {
            log::warn!("[Backup] An earlier upgrade backup could not be deleted: {error}");
        }
    }
    Ok(Some(backup_path))
}

/// `None` when nothing will be upgraded: a new library, or one this version already knows.
fn pending_upgrade(db_path: &Path, registered: &[i64]) -> Result<Option<Upgrade>, String> {
    let Some(applied) = super::migrations::applied_versions(db_path)? else {
        return Ok(None);
    };
    let pending = registered.iter().any(|version| !applied.contains(version));
    Ok(match (applied.iter().max(), registered.iter().max()) {
        (Some(&from), Some(&to)) if pending => Some(Upgrade { from, to }),
        _ => None,
    })
}

/// The copy may not take the space the upgrade itself needs, so a fifth of the library's size
/// has to stay free. An unknown amount of free space does not stop the backup.
fn require_space(db_path: &Path, free: Option<u64>) -> Result<(), String> {
    let size = fs::metadata(db_path).map_err(|e| e.to_string())?.len();
    let wal = fs::metadata(wal_path(db_path)).map_or(0, |wal| wal.len());
    let needed = size + wal + size / 5;
    match free {
        Some(free) if free < needed => Err(format!(
            "Not enough free disk space: {} is needed and {} is free.",
            gigabytes(needed),
            gigabytes(free)
        )),
        _ => Ok(()),
    }
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1024f64.powi(3))
}

fn wal_path(db_path: &Path) -> PathBuf {
    let mut path = db_path.as_os_str().to_owned();
    path.push("-wal");
    path.into()
}

/// A plain file copy took half the time of `VACUUM INTO` (45 s against 93 s for 11.6 GB). It is
/// complete because the write-ahead log is emptied into the file first and the write lock is
/// held while it is read.
fn copy_library(db_path: &Path, target: &Path, lock_wait: Duration) -> Result<(), String> {
    let conn = Connection::open(db_path).map_err(library_error)?;
    configure_connection(&conn).map_err(library_error)?;
    conn.busy_timeout(lock_wait).map_err(library_error)?;
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .map_err(library_error)?;
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(library_error)?;
    if fs::metadata(wal_path(db_path)).map_or(0, |wal| wal.len()) > 0 {
        // Another connection still reads or wrote in between: the file alone is not complete.
        return Err(LIBRARY_IN_USE.to_string());
    }
    fs::copy(db_path, target)
        // The upgrade starts next, so the copy has to be on the disk and not only in memory.
        .and_then(|_| fs::OpenOptions::new().write(true).open(target)?.sync_all())
        .map_err(|error| match error.kind() {
            io::ErrorKind::StorageFull => "Not enough free disk space.".to_string(),
            _ => format!("The library could not be copied: {error}"),
        })?;
    conn.execute_batch("ROLLBACK").map_err(library_error)
}

fn library_error(error: rusqlite::Error) -> String {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => LIBRARY_IN_USE.to_string(),
        _ => error.to_string(),
    }
}

/// Opens the copy for writing on purpose: a read-only connection would leave its `-wal` and
/// `-shm` files in the backup folder.
fn check_copy(copy: &Path, version: i64) -> Result<(), String> {
    let found: i64 = Connection::open(copy)
        .and_then(|conn| {
            conn.query_row(
                "SELECT max(version) FROM _sqlx_migrations WHERE success = 1",
                [],
                |row| row.get(0),
            )
        })
        .map_err(|error| format!("The copy cannot be opened: {error}"))?;
    if found == version {
        Ok(())
    } else {
        Err("The copy is not complete.".to_string())
    }
}

#[cfg(windows)]
fn free_space(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let dir: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: `dir` is a null-terminated string and `free` outlives the call.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            dir.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(not(windows))]
fn free_space(_dir: &Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::{
        back_up_in, check_copy, copy_library, free_space, is_upgrade_backup, LIBRARY_IN_USE,
    };
    use crate::db::backup::list_backups_internal;
    use chrono::{DateTime, Duration, Local};
    use rusqlite::Connection;
    use std::fs;
    use std::path::{Path, PathBuf};

    const PLENTY: u64 = 1 << 40;

    struct Library {
        dir: PathBuf,
        db: PathBuf,
        backups: PathBuf,
    }

    impl Library {
        fn at_version(name: &str, version: i64) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ambit_upgrade_backup_{name}_{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            let backups = dir.join("backups");
            fs::create_dir_all(&backups).unwrap();
            let library = Self {
                db: dir.join("images.db"),
                dir,
                backups,
            };
            library
                .open()
                .execute_batch(
                    "PRAGMA journal_mode = WAL;
                     CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY, success BOOLEAN NOT NULL);
                     CREATE TABLE images (id TEXT PRIMARY KEY);
                     INSERT INTO images VALUES ('first');",
                )
                .unwrap();
            library.upgrade_to(version);
            library
        }

        fn open(&self) -> Connection {
            Connection::open(&self.db).unwrap()
        }

        fn upgrade_to(&self, version: i64) {
            self.open()
                .execute(
                    "WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < ?1)
                     INSERT OR IGNORE INTO _sqlx_migrations SELECT v, 1 FROM n",
                    [version],
                )
                .unwrap();
        }

        /// Starts a version of Ambit that knows the library format up to `newest`.
        fn start(&self, newest: i64, now: DateTime<Local>) -> Result<Option<PathBuf>, String> {
            self.start_with_space(newest, now, PLENTY)
        }

        fn start_with_space(
            &self,
            newest: i64,
            now: DateTime<Local>,
            free: u64,
        ) -> Result<Option<PathBuf>, String> {
            let registered: Vec<i64> = (1..=newest).collect();
            let folder = || Ok(self.backups.clone());
            back_up_in(&self.db, folder, &registered, now, |_| Some(free))
        }

        /// The copy step alone, which does not wait long for other connections.
        fn copy(&self) -> Result<(), String> {
            let wait = std::time::Duration::from_millis(50);
            copy_library(&self.db, &self.dir.join("copy.db"), wait)
        }

        fn files(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.backups)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for Library {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn images_and_version(db: &Path) -> (i64, i64) {
        let conn = Connection::open(db).unwrap();
        conn.query_row(
            "SELECT (SELECT count(*) FROM images), (SELECT max(version) FROM _sqlx_migrations)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
    }

    #[test]
    fn the_copy_holds_the_whole_library_as_it_was_before_the_upgrade() {
        let library = Library::at_version("whole", 87);
        // The start opens other connections too, and the last session's changes can still be
        // in the write-ahead log instead of the library file.
        let other = library.open();
        other
            .execute_batch("PRAGMA wal_autocheckpoint = 0; INSERT INTO images VALUES ('second');")
            .unwrap();

        let backup = library.start(88, Local::now()).unwrap().expect("a backup");
        library.upgrade_to(88);

        assert_eq!(images_and_version(&backup), (2, 87));
        assert_eq!(images_and_version(&library.db), (2, 88));
        other
            .execute("INSERT INTO images VALUES ('third')", [])
            .expect("the library stays writable");
    }

    #[test]
    fn a_start_that_upgrades_nothing_makes_no_copy() {
        let now = Local::now();
        let library = Library::at_version("nothing", 88);
        assert_eq!(library.start(88, now), Ok(None), "up to date");
        assert_eq!(library.start(87, now), Ok(None), "made by a newer version");

        let _ = fs::remove_file(&library.db);
        assert_eq!(library.start(88, now), Ok(None), "no library yet");
        library
            .open()
            .execute_batch("PRAGMA journal_mode = WAL")
            .unwrap();
        assert_eq!(library.start(88, now), Ok(None), "a new, empty library");
        assert!(library.files().is_empty());
    }

    #[test]
    fn only_the_newest_upgrade_copy_stays_and_only_once_it_is_complete() {
        let now = Local::now();
        let library = Library::at_version("newest", 87);
        let first = library.start(88, now).unwrap().expect("a backup");
        library.upgrade_to(88);

        let error = library
            .start_with_space(89, now + Duration::days(30), 10)
            .expect_err("no space");
        assert!(error.contains("Not enough free disk space"), "{error}");
        assert_eq!(library.files().len(), 1);
        assert!(
            first.exists(),
            "a failed copy must not cost the earlier one"
        );

        let second = library
            .start(89, now + Duration::days(30))
            .unwrap()
            .expect("a backup");
        assert!(second.exists() && !first.exists());
        assert_eq!(library.files().len(), 1);
    }

    /// The upgrade itself needs space too: a copy that just fits would make it fail.
    #[test]
    fn a_copy_that_would_leave_no_space_for_the_upgrade_is_refused() {
        let library = Library::at_version("space", 87);
        let size = fs::metadata(&library.db).unwrap().len();
        assert!(library
            .start_with_space(88, Local::now(), size + size / 10)
            .is_err());
        assert!(library.files().is_empty());
    }

    /// Version 87 became 88, then the step to 89 failed. The user's earlier Ambit can open the
    /// copy at 87 only. The library may also have been used at 88 since, so it is copied too.
    #[test]
    fn a_retry_after_a_half_finished_upgrade_keeps_the_first_copy_beside_the_new_one() {
        let now = Local::now();
        let library = Library::at_version("retry", 87);
        let first = library.start(89, now).unwrap().expect("a backup");
        library.upgrade_to(88);
        library
            .open()
            .execute("INSERT INTO images VALUES ('added at 88')", [])
            .unwrap();

        let retry = library.start(89, now + Duration::hours(1)).unwrap();
        let later = library.start(90, now + Duration::days(9)).unwrap();
        assert!(!retry.expect("a backup").exists(), "replaced by the later");
        assert_eq!(images_and_version(&later.expect("a backup")), (2, 88));
        assert_eq!(images_and_version(&first), (1, 87));

        library.upgrade_to(90);
        library.start(91, now + Duration::days(60)).unwrap();
        assert_eq!(library.files().len(), 1, "the upgrade was finished");
    }

    /// While something else reads an old state or writes, the library file alone is not complete.
    #[test]
    fn a_library_in_use_is_not_copied() {
        let library = Library::at_version("in_use", 87);
        let reader = library.open();
        reader
            .execute_batch("BEGIN; SELECT count(*) FROM images;")
            .unwrap();
        library
            .open()
            .execute("INSERT INTO images VALUES ('only in the log')", [])
            .unwrap();
        assert_eq!(library.copy(), Err(LIBRARY_IN_USE.to_string()), "reader");
        reader.execute_batch("ROLLBACK").unwrap();
        assert_eq!(library.copy(), Ok(()));

        // The log is empty now: only the write lock tells that a change is about to come.
        let writer = library.open();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(library.copy(), Err(LIBRARY_IN_USE.to_string()), "writer");
    }

    #[test]
    fn a_copy_without_the_expected_version_is_not_accepted() {
        let library = Library::at_version("check", 87);
        library.copy().unwrap();
        let copy = library.dir.join("copy.db");
        assert_eq!(check_copy(&copy, 87), Ok(()));
        assert!(check_copy(&copy, 88).is_err());
        fs::write(&copy, b"").unwrap();
        assert!(check_copy(&copy, 87).is_err(), "an empty file");
    }

    /// A page reload during the copy asks for a second one while the first still runs.
    #[test]
    fn two_starts_at_once_leave_one_copy() {
        let library = Library::at_version("twice", 87);
        let now = Local::now();
        std::thread::scope(|scope| {
            for second in 0..2 {
                let library = &library;
                scope.spawn(move || library.start(88, now + Duration::seconds(second)).unwrap());
            }
        });
        assert_eq!(library.files().len(), 1);
    }

    #[test]
    fn an_unusable_backup_folder_stops_only_a_start_that_upgrades() {
        let library = Library::at_version("folder", 88);
        let start = |newest: i64| {
            let registered: Vec<i64> = (1..=newest).collect();
            let folder = || Err("no folder".to_string());
            back_up_in(&library.db, folder, &registered, Local::now(), |_| None)
        };
        assert_eq!(start(88), Ok(None));
        assert_eq!(start(89), Err("no folder".to_string()));
    }

    #[test]
    fn an_unreadable_library_is_reported_instead_of_upgraded_without_a_copy() {
        let library = Library::at_version("unreadable", 87);
        fs::write(&library.db, b"not a sqlite database at all, just bytes").unwrap();
        assert!(library.start(88, Local::now()).is_err());
    }

    #[test]
    fn upgrade_copies_are_marked_in_the_backup_list() {
        let library = Library::at_version("marked", 87);
        library.start(88, Local::now()).unwrap().expect("a backup");
        fs::write(library.backups.join("images_2026-12-30_09-00-00.db"), b"x").unwrap();

        let mut marked: Vec<bool> = list_backups_internal(&library.backups)
            .unwrap()
            .iter()
            .map(|backup| {
                assert_eq!(backup.before_upgrade, is_upgrade_backup(&backup.name));
                backup.before_upgrade
            })
            .collect();
        marked.sort();
        assert_eq!(marked, [false, true]);
    }

    #[cfg(windows)]
    #[test]
    fn free_space_is_known_for_a_folder_and_unknown_for_a_missing_one() {
        assert!(free_space(&std::env::temp_dir()).is_some_and(|free| free > 0));
        assert_eq!(free_space(Path::new("C:/ambit/no/such/folder")), None);
    }
}
