//! #838 condition 9 (design D): a Rust writer that read a note, changed the text and writes it
//! back looks at the note again right before the write lands.
//!
//! The contract callers rely on: `write_file_if_unchanged` puts the new text at `path` only if the
//! target still holds the bytes the caller read (`Expected::Content`), or still does not exist
//! (`Expected::Absent`), and the path still names the object those bytes were read from when the
//! rename is about to run. Otherwise it writes nothing and answers `FsError::ChangedSinceRead`; the
//! temp file and the app-write reservation are taken back.
//!
//! A file the caller found absent is put there by a rename that does not replace
//! (`publish_new`: `renameat(RENAME_NOREPLACE)`, a hard link, or `MoveFileExW` without
//! `MOVEFILE_REPLACE_EXISTING`), so one made after the last look is not overwritten either. When
//! that rename fails for any other reason — chiefly a volume that offers none of these — one more
//! look and a plain rename follow.
//!
//! What it cannot do without an OS lock:
//! - over an existing file, a write that lands between the last look at the path and `rename(2)`
//!   returning is overwritten; so is a file made in that gap when the non-replacing rename could
//!   not be used;
//! - another object holding the same bytes passes the byte comparison when it was swapped in
//!   before the read (the caller read those bytes, so no text is lost);
//! - on Windows, a volume that cannot give a file ID (`FileIdInfo`) leaves the object check to the
//!   size and the write and change times;
//! - a write in place, of the same length, that lands within one tick of the file system's clock
//!   leaves the size and both times as they were and passes. The tick is a nanosecond on APFS but
//!   coarse on ext4 (a jiffy) and NTFS (about 15.6 ms by default). On Windows the times are only
//!   sure to move when the writer closes its handle, and a writer can ask to keep them, so there a
//!   same-length write in place can pass across ticks too.
//!
//! Order, everything after the temp file in one `spawn_blocking` closure so no await falls in the
//! gap: write the temp file → compare (the bytes, and the object before and after the read) →
//! reserve the app-write record → look at the path a last time → rename (one that does not replace,
//! for an absent file) → keep the record. The
//! reservation comes after the compare so a write refused there never claims the target's events.
//! `write_file` stays as it is: the webview save and the plugin broker have no read to compare.

use super::{landed, mtime_ms, reserve, AppWriteKind, FsError};
use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::Path;

/// What the caller read when it made the new text.
#[derive(Debug, Clone, Copy)]
pub enum Expected<'a> {
    /// The text `read_to_string` returned, exactly: not a copy split into lines or normalized.
    /// A BOM and CRLF stay in it, and the comparison is on bytes.
    Content(&'a str),
    /// The file was not there when the caller looked.
    Absent,
}

/// `Expected` owned, for the blocking closure.
enum Held {
    Content(Vec<u8>),
    Absent,
}

/// See the module doc. `ChangedSinceRead` when the target is not what the caller read; any other
/// error leaves the target as it was too.
pub async fn write_file_if_unchanged(
    path: &str,
    expected: Expected<'_>,
    content: &str,
) -> Result<(), FsError> {
    let expected = match expected {
        Expected::Content(text) => Held::Content(text.as_bytes().to_vec()),
        Expected::Absent => Held::Absent,
    };
    let tmp = TmpFile::write(path, content).await?;
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || land_checked(&path, tmp, &expected))
        .await
        .map_err(|e| FsError::ReadError(std::io::Error::other(e.to_string())))?
}

/// Whether `path` still holds what the caller read, by the write's own comparison and last look,
/// without writing. The archive asks before it appends lines it will then cut from the source:
/// a source that already changed would refuse the cut and leave the lines in two files.
pub(crate) async fn still_unchanged(path: &str, expected: Expected<'_>) -> Result<bool, FsError> {
    let expected = match expected {
        Expected::Content(text) => Held::Content(text.as_bytes().to_vec()),
        Expected::Absent => Held::Absent,
    };
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let target = Path::new(&path);
        #[cfg(test)]
        seam::reach(target, seam::Stage::BeforeRecheck);
        match still_as_read(target, &expected) {
            Ok(seen) => still_there(target, &seen),
            Err(FsError::ChangedSinceRead(_)) => Ok(false),
            Err(e) => Err(e),
        }
    })
    .await
    .map_err(|e| FsError::ReadError(std::io::Error::other(e.to_string())))?
}

/// #838 The text a note holds now, read after a write to it was refused (it changed since the
/// caller's read), for the index to follow the disk. `None` when the path is gone or no longer a
/// regular file (a FIFO, a folder): neither is a note a build indexes. Opened as the recheck opens
/// (`open_for_recheck`), so a FIFO swapped in cannot hold the rename. A link is followed, as the
/// rename's first read of the file was. `InvalidData` when the bytes are not UTF-8.
pub(crate) async fn read_note_now(path: &str) -> std::io::Result<Option<String>> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut file = match open_for_recheck(Path::new(&path)) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        if !file.metadata()?.is_file() {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|e| std::io::Error::new(ErrorKind::InvalidData, e))
    })
    .await
    .map_err(|e| std::io::Error::other(e.to_string()))?
}

/// Whether two paths name one object: the same volume and file ID. `false` when either cannot be
/// looked at, or the platform or volume gives no ID. Two spellings that a volume folds together
/// (`Archive/` and `archive/` where case is folded) are one object.
pub(crate) fn same_object(a: &Path, b: &Path) -> bool {
    match (observe_path(a), observe_path(b)) {
        (Ok(a), Ok(b)) => a.id.is_some() && a.id == b.id,
        _ => false,
    }
}

/// The new text, written next to the target. Removed on drop unless it landed, so a refusal, a
/// failed rename, a panic or a dropped future leaves no `*.tmp` behind.
struct TmpFile {
    path: String,
    mtime: u64,
    landed: bool,
}

impl TmpFile {
    async fn write(target: &str, content: &str) -> Result<Self, FsError> {
        let mut tmp = TmpFile {
            path: format!("{}.{}.tmp", target, uuid::Uuid::new_v4().as_simple()),
            mtime: 0,
            landed: false,
        };
        tokio::fs::write(&tmp.path, content).await?;
        tmp.mtime = mtime_ms(Path::new(&tmp.path));
        Ok(tmp)
    }
}

impl Drop for TmpFile {
    fn drop(&mut self) {
        if !self.landed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn land_checked(path: &str, mut tmp: TmpFile, expected: &Held) -> Result<(), FsError> {
    let target = Path::new(path);
    #[cfg(test)]
    seam::reach(target, seam::Stage::BeforeRecheck);
    let seen = still_as_read(target, expected)?;
    // Dropped unkept on every early return below, which takes the record back.
    let reservation = reserve(target, AppWriteKind::Wrote, tmp.mtime);
    #[cfg(test)]
    seam::reach(target, seam::Stage::BeforeFinalVerify);
    if !still_there(target, &seen)? {
        return Err(changed(target));
    }
    #[cfg(test)]
    seam::reach(target, seam::Stage::BeforeRename);
    match seen {
        Seen::Absent => publish_new(Path::new(&tmp.path), target)?,
        Seen::Object(_) => std::fs::rename(&tmp.path, target)?,
    }
    tmp.landed = true;
    landed(target, tmp.mtime, reservation);
    Ok(())
}

/// What the compare saw at the target.
enum Seen {
    Object(Observed),
    Absent,
}

/// Whether the target still holds what the caller read. The handle is closed when this returns,
/// before the rename.
fn still_as_read(target: &Path, expected: &Held) -> Result<Seen, FsError> {
    // Nothing to read: the last look (`still_there`) is the whole check.
    let Held::Content(bytes) = expected else {
        return Ok(Seen::Absent);
    };
    let mut file = match open_for_recheck(target) {
        Ok(file) => file,
        // Deleted since the read: the rename must not bring the note back.
        Err(e) if e.kind() == ErrorKind::NotFound => return Err(changed(target)),
        Err(e) => return Err(FsError::ReadError(e)),
    };
    if !file.metadata()?.is_file() {
        return Err(changed(target));
    }
    let before = observe_file(&file)?;
    let mut read = Vec::with_capacity(bytes.len());
    // Short reads are taken until EOF.
    file.read_to_end(&mut read)?;
    #[cfg(test)]
    seam::reach(target, seam::Stage::AfterRead);
    let after = observe_file(&file)?;
    // The times catch a write in place during the read, which the bytes already read cannot show
    // — when it lands in a later tick of the file system's clock (module doc).
    if read != *bytes || after != before {
        return Err(changed(target));
    }
    Ok(Seen::Object(after))
}

/// The last look before the rename: the path still names what the compare saw.
fn still_there(target: &Path, seen: &Seen) -> Result<bool, FsError> {
    match seen {
        // Not followed: a link whose target is gone is still an entry the rename would replace.
        Seen::Absent => match std::fs::symlink_metadata(target) {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(true),
            Err(e) => Err(FsError::ReadError(e)),
            Ok(_) => Ok(false),
        },
        Seen::Object(was) => match observe_path(target) {
            Ok(now) => Ok(now == *was),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(FsError::ReadError(e)),
        },
    }
}

/// `tmp` renamed to `target` only while nothing is there: an entry made after the last look —
/// another capture creating the same inbox — refuses the rename instead of being replaced, and so
/// does the write. Any other failure — chiefly a volume without such a rename, where `tempfile`
/// returns the platform's error rather than replacing — gets one more look and a plain rename, as
/// before.
fn publish_new(tmp: &Path, target: &Path) -> Result<(), FsError> {
    let Some(e) = refused_rename(tmp, target) else {
        return Ok(());
    };
    if e.kind() == ErrorKind::AlreadyExists {
        return Err(changed(target));
    }
    #[cfg(test)]
    seam::reach(target, seam::Stage::BeforeFallback);
    if !still_there(target, &Seen::Absent)? {
        return Err(changed(target));
    }
    std::fs::rename(tmp, target)?;
    Ok(())
}

/// `tempfile`'s non-replacing rename — `renameat(RENAME_NOREPLACE)` where the kernel has it, else a
/// hard link and an unlink; `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` on Windows — and why
/// it failed, if it did. `tmp` stays in place on a failure: the plain rename may still need it, and
/// `TmpFile` removes it if nothing lands.
fn refused_rename(tmp: &Path, target: &Path) -> Option<std::io::Error> {
    let staged = match tempfile::TempPath::try_from_path(tmp) {
        Ok(staged) => staged,
        Err(e) => return Some(e),
    };
    // A test stands in for a volume without the rename by failing it the same way.
    #[cfg(test)]
    let outcome = if seam::noclobber_refused(target) {
        Err(tempfile::PathPersistError {
            error: ErrorKind::Unsupported.into(),
            path: staged,
        })
    } else {
        staged.persist_noclobber(target)
    };
    #[cfg(not(test))]
    let outcome = staged.persist_noclobber(target);
    match outcome {
        Ok(()) => None,
        Err(mut e) => {
            e.path.disable_cleanup(true);
            Some(e.error)
        }
    }
}

fn changed(target: &Path) -> FsError {
    FsError::ChangedSinceRead(target.to_string_lossy().into_owned())
}

/// Opened without waiting: on unix a FIFO swapped in at the path would block a plain open until
/// a writer came. The caller then refuses anything that is not a regular file.
fn open_for_recheck(target: &Path) -> std::io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    options.open(target)
}

/// What a look at the target sees: the object, when the platform can name it, its size, and the
/// times that a write and a metadata change move. Two looks that differ in any field are two
/// states of the target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Observed {
    id: Option<(u64, u128)>,
    size: u64,
    modified: i128,
    changed: i128,
}

#[cfg(unix)]
fn observed(meta: &std::fs::Metadata) -> Observed {
    use std::os::unix::fs::MetadataExt;
    let at = |secs: i64, nanos: i64| i128::from(secs) * 1_000_000_000 + i128::from(nanos);
    Observed {
        id: Some((meta.dev(), u128::from(meta.ino()))),
        size: meta.size(),
        modified: at(meta.mtime(), meta.mtime_nsec()),
        changed: at(meta.ctime(), meta.ctime_nsec()),
    }
}

#[cfg(unix)]
fn observe_file(file: &File) -> std::io::Result<Observed> {
    file.metadata().map(|meta| observed(&meta))
}

#[cfg(unix)]
fn observe_path(target: &Path) -> std::io::Result<Observed> {
    std::fs::metadata(target).map(|meta| observed(&meta))
}

/// The volume and file ID (`FileIdInfo`) and the write and change times (`FileBasicInfo`), in
/// 100 ns ticks. A volume that answers neither (`FileIdInfo` needs Windows 8 and a file system
/// that keeps IDs) leaves `id` empty and falls back to std's write time.
#[cfg(windows)]
fn observe_file(file: &File) -> std::io::Result<Observed> {
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_ID_INFO,
    };
    let meta = file.metadata()?;
    let handle = file.as_raw_handle();
    let mut id_info = FILE_ID_INFO::default();
    // SAFETY: `handle` stays open while `file` lives, and the buffer is a `FILE_ID_INFO` of the
    // size passed.
    let has_id = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&raw mut id_info).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    } != 0;
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: as above, with a `FILE_BASIC_INFO`.
    let has_basic = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&raw mut basic).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    } != 0;
    let (modified, changed) = if has_basic {
        (
            i128::from(basic.LastWriteTime),
            i128::from(basic.ChangeTime),
        )
    } else {
        (i128::from(meta.last_write_time()), 0)
    };
    Ok(Observed {
        id: has_id.then(|| {
            (
                id_info.VolumeSerialNumber,
                u128::from_le_bytes(id_info.FileId.Identifier),
            )
        }),
        size: meta.file_size(),
        modified,
        changed,
    })
}

#[cfg(windows)]
fn observe_path(target: &Path) -> std::io::Result<Observed> {
    observe_file(&File::open(target)?)
}

/// Test seams: a hook that runs once when a recheck of a path reaches a stage, so a test can
/// change the target exactly there.
#[cfg(test)]
pub(crate) mod seam {
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};

    /// The points a recheck passes, in order.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub(crate) enum Stage {
        /// Before the target is opened again.
        BeforeRecheck,
        /// After its bytes were read, before the object is looked at again.
        AfterRead,
        /// After the reservation, before the last look at the path.
        BeforeFinalVerify,
        /// After the last look, before the rename.
        BeforeRename,
        /// After a non-replacing rename failed, before the plain rename's look.
        BeforeFallback,
    }

    type Hook = Box<dyn FnOnce() + Send>;

    /// Global, not thread-local: the recheck runs on a blocking-pool thread. Keys hold the
    /// path, so tests in separate temp dirs do not meet.
    fn hooks() -> &'static Mutex<HashMap<(String, Stage), Hook>> {
        static HOOKS: OnceLock<Mutex<HashMap<(String, Stage), Hook>>> = OnceLock::new();
        HOOKS.get_or_init(Default::default)
    }

    /// Run `f` once, the next time a recheck of `path` reaches `stage`. Keyed by
    /// `fs::entry_key`, which folds the parent folder only when it exists: create it first.
    pub(crate) fn at(path: &Path, stage: Stage, f: impl FnOnce() + Send + 'static) {
        let key = (crate::fs::entry_key(path), stage);
        hooks().lock().unwrap().insert(key, Box::new(f));
    }

    pub(super) fn reach(path: &Path, stage: Stage) {
        // The lock is released before the hook runs, so a hook that panics poisons nothing.
        let hook = hooks()
            .lock()
            .unwrap()
            .remove(&(crate::fs::entry_key(path), stage));
        if let Some(hook) = hook {
            hook();
        }
    }

    /// Paths whose next non-replacing rename answers as a volume without one would.
    fn refusing() -> &'static Mutex<std::collections::HashSet<String>> {
        static REFUSING: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
        REFUSING.get_or_init(Default::default)
    }

    /// The next non-replacing rename to `path` fails as `ENOTSUP` would.
    pub(crate) fn without_noclobber(path: &Path) {
        refusing()
            .lock()
            .unwrap()
            .insert(crate::fs::entry_key(path));
    }

    pub(super) fn noclobber_refused(path: &Path) -> bool {
        refusing()
            .lock()
            .unwrap()
            .remove(&crate::fs::entry_key(path))
    }

    /// The hooks set for `path` that have not run. A test asserts none is left, so a hook whose
    /// key never matched cannot pass for a check that held.
    pub(crate) fn pending(path: &Path) -> usize {
        let key = crate::fs::entry_key(path);
        hooks()
            .lock()
            .unwrap()
            .keys()
            .filter(|(k, _)| *k == key)
            .count()
    }
}

#[cfg(test)]
mod tests {
    use super::seam::{self, Stage};
    use super::*;
    use crate::fs::{app_writes, entry_key, record_of};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tempfile::TempDir;

    /// A note written outside the app (`std::fs`), so no app-write record exists for it yet.
    fn note(text: &str) -> (TempDir, PathBuf) {
        let d = TempDir::new().unwrap();
        let p = d.path().join("n.md");
        std::fs::write(&p, text).unwrap();
        (d, p)
    }

    async fn write(p: &Path, expected: Expected<'_>, w: &str) -> Result<(), FsError> {
        write_file_if_unchanged(p.to_str().unwrap(), expected, w).await
    }

    fn any_record_under(p: &Path) -> bool {
        app_writes().lock().unwrap().contains_key(&entry_key(p))
    }

    /// No temp file is left in the note's folder, and every hook the test set ran.
    fn tidy(d: &TempDir, p: &Path) {
        let tmps: Vec<_> = std::fs::read_dir(d.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(tmps.is_empty(), "temp files left: {tmps:?}");
        assert_eq!(seam::pending(p), 0, "a hook never ran");
    }

    /// `text` written over `path` in place, then its mtime set to 2001 — far from the note's own,
    /// so the change shows in the times on any file system clock.
    fn write_in_place(path: &Path, text: &str) {
        std::fs::write(path, text).unwrap();
        let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }

    fn is_changed(r: &Result<(), FsError>) -> bool {
        matches!(r, Err(FsError::ChangedSinceRead(_)))
    }

    /// The positive pair of every refusal below. Fails if the comparison is turned around.
    #[tokio::test]
    async fn writes_over_the_bytes_the_caller_read_and_records_the_write() {
        let (d, p) = note("C0");
        write(&p, Expected::Content("C0"), "W").await.unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "W");
        assert_eq!(
            record_of(&p, crate::fs::mtime_ms(&p)),
            Some(AppWriteKind::Wrote)
        );
        tidy(&d, &p);
    }

    /// U has C0's length, so only the byte comparison can catch it. Fails if that comparison is
    /// dropped (the disk becomes W) or if a refusal leaves the temp file.
    #[tokio::test]
    async fn leaves_a_note_whose_bytes_changed_since_the_read() {
        let (d, p) = note("C0");
        let at = p.clone();
        seam::at(&p, Stage::BeforeRecheck, move || {
            std::fs::write(&at, "U1").unwrap()
        });
        let r = write(&p, Expected::Content("C0"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "U1");
        assert!(!any_record_under(&p));
        tidy(&d, &p);
    }

    /// A line ending is a change: nothing is normalized before the comparison.
    #[tokio::test]
    async fn a_line_ending_change_is_a_change() {
        let (d, p) = note("a\n");
        let r = write(&p, Expected::Content("a\r\n"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "a\n");
        tidy(&d, &p);
    }

    /// What `read_to_string` returns, BOM and CRLF included, matches the file. Fails if either
    /// side is normalized.
    #[tokio::test]
    async fn bom_and_crlf_as_read_match_the_file() {
        let (d, p) = note("\u{FEFF}a\r\nb\r\n");
        let read = std::fs::read_to_string(&p).unwrap();
        write(&p, Expected::Content(&read), "W").await.unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "W");
        tidy(&d, &p);
    }

    /// Fails if a missing file passes: the rename would bring a deleted note back.
    #[tokio::test]
    async fn does_not_bring_back_a_note_deleted_since_the_read() {
        let (d, p) = note("C0");
        std::fs::remove_file(&p).unwrap();
        let r = write(&p, Expected::Content("C0"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert!(!p.exists());
        tidy(&d, &p);
    }

    /// `Absent` holds while nothing is at the path, and refuses a file made since. Fails if the
    /// check is skipped: the second write lands over U.
    #[tokio::test]
    async fn absent_holds_only_while_nothing_is_there() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        write(&p, Expected::Absent, "W").await.unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "W");

        let q = d.path().join("other.md");
        let at = q.clone();
        seam::at(&q, Stage::BeforeRecheck, move || {
            std::fs::write(&at, "U").unwrap()
        });
        let r = write(&q, Expected::Absent, "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&q).unwrap(), "U");
        tidy(&d, &q);
    }

    /// A file made between the compare and the rename. Fails if the last look accepts an entry
    /// at a path that was empty.
    #[tokio::test]
    async fn absent_refuses_a_file_made_before_the_last_look() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        let at = p.clone();
        seam::at(&p, Stage::BeforeFinalVerify, move || {
            std::fs::write(&at, "U").unwrap()
        });
        let r = write(&p, Expected::Absent, "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "U");
        tidy(&d, &p);
    }

    /// A file made after the last look, before the rename. Fails if an absent file is put there
    /// with a plain rename, which replaces U.
    #[tokio::test]
    async fn absent_refuses_a_file_made_after_the_last_look() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        let at = p.clone();
        seam::at(&p, Stage::BeforeRename, move || {
            std::fs::write(&at, "U").unwrap()
        });
        let r = write(&p, Expected::Absent, "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "U");
        assert!(!any_record_under(&p));
        tidy(&d, &p);
    }

    /// The non-replacing rename found U there: the write is refused at once. Fails if that failure
    /// goes on to the plain rename's look — U, gone by then, would be replaced by W while another
    /// writer may be about to put its own file there.
    #[tokio::test]
    async fn absent_refuses_at_once_when_the_rename_finds_a_file() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        let at = p.clone();
        seam::at(&p, Stage::BeforeRename, move || {
            std::fs::write(&at, "U").unwrap()
        });
        let gone = p.clone();
        seam::at(&p, Stage::BeforeFallback, move || {
            std::fs::remove_file(&gone).unwrap()
        });
        let r = write(&p, Expected::Absent, "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "U");
        assert!(!any_record_under(&p));
        // The fallback's hook never ran; it is the one left.
        assert_eq!(seam::pending(&p), 1);
    }

    /// A volume with no non-replacing rename still gets the file. Fails if that refusal is
    /// passed on as the write's error.
    #[tokio::test]
    async fn absent_falls_back_to_a_plain_rename_where_the_volume_has_no_other() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        seam::without_noclobber(&p);
        write(&p, Expected::Absent, "W").await.unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "W");
        assert!(!seam::noclobber_refused(&p), "the refusal was never asked");
        tidy(&d, &p);
    }

    /// On such a volume the plain rename still looks once more. Fails if the fallback renames
    /// without that look: U is replaced.
    #[tokio::test]
    async fn absent_fallback_refuses_a_file_made_after_the_last_look() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        seam::without_noclobber(&p);
        let at = p.clone();
        seam::at(&p, Stage::BeforeRename, move || {
            std::fs::write(&at, "U").unwrap()
        });
        let r = write(&p, Expected::Absent, "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "U");
        assert!(!seam::noclobber_refused(&p), "the refusal was never asked");
        tidy(&d, &p);
    }

    /// A link whose target is gone is still an entry the rename would replace. Fails if `Absent`
    /// is checked with the following `metadata`, which reports such a link as not found.
    #[cfg(unix)]
    #[tokio::test]
    async fn absent_refuses_a_dangling_link() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("inbox.md");
        std::os::unix::fs::symlink(d.path().join("gone.md"), &p).unwrap();
        let r = write(&p, Expected::Absent, "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert!(std::fs::symlink_metadata(&p)
            .unwrap()
            .file_type()
            .is_symlink());
        tidy(&d, &p);
    }

    /// A write in place during the read, of the same length: the bytes already read match, so
    /// only the look before and after the read can see it. Fails if that comparison is dropped.
    /// The hook moves the mtime well away itself: on a coarse clock (ext4, NTFS) its write can
    /// land in the note's own tick and leave the times as they were (module doc).
    #[tokio::test]
    async fn an_in_place_write_during_the_read_is_a_change() {
        let (d, p) = note("aaaa");
        let at = p.clone();
        seam::at(&p, Stage::AfterRead, move || write_in_place(&at, "bbbb"));
        let r = write(&p, Expected::Content("aaaa"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "bbbb");
        tidy(&d, &p);
    }

    /// An atomic save (another object renamed over the path) between the compare and the rename.
    /// Fails if the last look is dropped, or if the refusal keeps the reservation.
    #[tokio::test]
    async fn a_note_swapped_in_before_the_last_look_is_a_change() {
        let (d, p) = note("C0");
        let (at, side) = (p.clone(), d.path().join("side.md"));
        seam::at(&p, Stage::BeforeFinalVerify, move || {
            std::fs::write(&side, "U1").unwrap();
            std::fs::rename(&side, &at).unwrap();
        });
        let r = write(&p, Expected::Content("C0"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "U1");
        assert!(!any_record_under(&p));
        tidy(&d, &p);
    }

    /// Deleted between the compare and the rename. Fails if the last look takes a missing path as
    /// unchanged: the rename would bring the note back.
    #[tokio::test]
    async fn a_note_deleted_before_the_last_look_is_not_brought_back() {
        let (d, p) = note("C0");
        let at = p.clone();
        seam::at(&p, Stage::BeforeFinalVerify, move || {
            std::fs::remove_file(&at).unwrap()
        });
        let r = write(&p, Expected::Content("C0"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert!(!p.exists());
        tidy(&d, &p);
    }

    /// A write in place, same length, between the compare and the rename. Fails if the last look
    /// is dropped. The hook moves the mtime itself, as above.
    #[tokio::test]
    async fn an_in_place_write_before_the_last_look_is_a_change() {
        let (d, p) = note("aaaa");
        let at = p.clone();
        seam::at(&p, Stage::BeforeFinalVerify, move || {
            write_in_place(&at, "bbbb")
        });
        let r = write(&p, Expected::Content("aaaa"), "W").await;
        assert!(is_changed(&r), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "bbbb");
        tidy(&d, &p);
    }

    /// The record is reserved after the compare and before the last look. Fails if the
    /// reservation moves into or before the compare (a refusal there would hold one) or after
    /// the last look.
    #[tokio::test]
    async fn reserves_after_the_compare_and_before_the_last_look() {
        let (d, p) = note("C0");
        let (early, late) = (
            Arc::new(AtomicBool::new(true)),
            Arc::new(AtomicBool::new(false)),
        );
        let (at, seen) = (p.clone(), early.clone());
        seam::at(&p, Stage::AfterRead, move || {
            seen.store(any_record_under(&at), Ordering::SeqCst)
        });
        let (at, seen) = (p.clone(), late.clone());
        seam::at(&p, Stage::BeforeFinalVerify, move || {
            seen.store(any_record_under(&at), Ordering::SeqCst)
        });
        write(&p, Expected::Content("C0"), "W").await.unwrap();
        assert!(!early.load(Ordering::SeqCst), "reserved before the compare");
        assert!(
            late.load(Ordering::SeqCst),
            "not reserved before the last look"
        );
        tidy(&d, &p);
    }

    /// A FIFO swapped in at the path, empty like the note, is refused at once. Fails if the open
    /// waits for a writer (`O_NONBLOCK` dropped) or if a non-regular file passes: its zero bytes
    /// would match.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_fifo_at_the_path_is_refused_without_waiting() {
        let (d, p) = note("");
        let at = p.clone();
        seam::at(&p, Stage::BeforeRecheck, move || {
            std::fs::remove_file(&at).unwrap();
            let c = std::ffi::CString::new(at.to_str().unwrap()).unwrap();
            // SAFETY: `c` is a NUL-terminated path that outlives the call.
            assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o644) }, 0);
        });
        let r = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            write(&p, Expected::Content(""), "W"),
        )
        .await;
        let Ok(r) = r else {
            // Open the FIFO for writing so the blocked read end returns and the runtime can stop.
            let _ = std::fs::OpenOptions::new().write(true).open(&p);
            panic!("the recheck waited on a FIFO");
        };
        assert!(is_changed(&r), "{r:?}");
        assert!(!std::fs::symlink_metadata(&p).unwrap().is_file());
        tidy(&d, &p);
    }

    /// A panic inside the blocking step still removes the temp file and takes the reservation
    /// back. Fails if `TmpFile` has no `Drop`.
    #[tokio::test]
    async fn a_panic_while_landing_leaves_no_temp_file() {
        let (d, p) = note("C0");
        seam::at(&p, Stage::BeforeFinalVerify, || panic!("hook"));
        let r = write(&p, Expected::Content("C0"), "W").await;
        assert!(matches!(r, Err(FsError::ReadError(_))), "{r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "C0");
        assert!(!any_record_under(&p));
        tidy(&d, &p);
    }

    /// Two files are two objects. Fails if a look stops reading the object id: both would be
    /// `None` and match.
    #[test]
    fn two_files_are_two_objects() {
        let (d, a) = note("x");
        let b = d.path().join("b.md");
        std::fs::write(&b, "x").unwrap();
        let (a, b) = (observe_path(&a).unwrap(), observe_path(&b).unwrap());
        assert!(a.id.is_some());
        assert_ne!(a.id, b.id);
    }

    /// The plain `write_file(` calls in a file's text, trimmed, outside its test-only modules: a
    /// top-level `mod … {` right under `#[cfg(test)]` or `#[cfg(all(test, …))]`, up to the first line
    /// that is `}` alone. Any other gate (`not(test)`, `any(test, …)`) may compile outside tests and
    /// is scanned; so is what follows a test module.
    fn writer_calls(text: &str) -> Vec<&str> {
        const CALL: &str = concat!("write_file", "(");
        let mut gated = false;
        let mut inside = false;
        let mut out = Vec::new();
        for line in text.lines() {
            if inside {
                inside = line != "}";
                continue;
            }
            if gated && line.contains("mod ") && line.ends_with('{') {
                inside = true;
                gated = false;
                continue;
            }
            gated = line == "#[cfg(test)]" || line.starts_with("#[cfg(all(test,");
            if line.contains(CALL) && !line.contains(concat!("fn ", "write_file", "(")) {
                out.push(line.trim());
            }
        }
        out
    }

    /// Fails if the scan stops at the first test module (a writer after it passes unseen), skips a
    /// module whose gate does not require tests, knows only `mod tests` (`fs/mod.rs` has four test
    /// modules), or counts the definition as a caller.
    #[test]
    fn the_scan_skips_only_test_modules() {
        let text = concat!(
            "pub async fn write_file(path: &str) {}\n",
            "#[cfg(test)]\n",
            "mod tests {\n",
            "    write_file(\"in a test\");\n",
            "}\n",
            "#[cfg(all(test, unix))]\n",
            "mod unix_tests {\n",
            "    write_file(\"in a unix test\");\n",
            "}\n",
            "#[cfg(not(test))]\n",
            "mod live {\n",
            "    write_file(\"not a test\");\n",
            "}\n",
            "fn after() { write_file(\"after the tests\"); }\n",
        );
        assert_eq!(
            writer_calls(text),
            vec![
                "write_file(\"not a test\");",
                "fn after() { write_file(\"after the tests\"); }",
            ]
        );
    }

    /// #838 Every Rust writer that read a note and writes it back goes through
    /// `write_file_if_unchanged`. A plain `write_file(` call is allowed only where there is no read
    /// to compare with: the webview's save and the plugin broker. Fails if one of the nine writers
    /// goes back to `write_file`, or a tenth starts with it — in `fs/` too, outside test modules
    /// (`writer_calls`). It does not see a writer that writes a note with `tokio::fs::write` or
    /// `std::fs::write` directly, nor a call inside a test module.
    #[test]
    fn only_writers_with_no_read_write_without_the_recheck() {
        const ALLOWED: &[(&str, &str)] = &[
            (
                "commands/fs_cmd.rs",
                "crate::fs::write_file(&path, &content)",
            ),
            (
                "commands/plugin_cmd.rs",
                "crate::fs::write_file(authorized_path_str(&resolved)?, &content)",
            ),
        ];
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut calls = Vec::new();
        collect(&src, &src, &mut calls);
        let calls: Vec<(&str, &str)> = calls
            .iter()
            .map(|(file, line)| (file.as_str(), line.as_str()))
            .collect();
        assert_eq!(calls, ALLOWED);

        fn collect(root: &Path, dir: &Path, out: &mut Vec<(String, String)>) {
            let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().collect();
            entries.sort_by_key(|e| e.path());
            for entry in entries {
                let path = entry.path();
                if path.is_dir() {
                    collect(root, &path, out);
                    continue;
                }
                if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                    continue;
                }
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                let text = std::fs::read_to_string(&path).unwrap();
                for line in writer_calls(&text) {
                    out.push((rel.clone(), line.to_owned()));
                }
            }
        }
    }
}
