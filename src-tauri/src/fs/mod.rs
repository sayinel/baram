// §3.6 파일 시스템 모듈 — 읽기/쓰기/디렉토리 목록/이름변경/삭제/감시

pub(crate) mod archive;
mod copy_dir;
mod recheck;
mod walk_rules;
pub mod media;

pub use copy_dir::{copy_dir_all, CopyDirReport};
#[cfg(test)]
pub(crate) use recheck::seam;
pub(crate) use recheck::{read_note_now, same_object, still_unchanged};
pub use recheck::{write_file_if_unchanged, Expected};
pub use walk_rules::{is_hidden_name, is_note_name, is_skipped_relative};

use crate::commands::fs_cmd::FileEntry;
use notify::{
    event::ModifyKind, Event, EventKind, EventKindMask, RecommendedWatcher, RecursiveMode, Watcher,
};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::UNIX_EPOCH;
use tauri::Emitter;
use thiserror::Error;

#[derive(Error, Debug)]
pub enum FsError {
    #[error("파일을 찾을 수 없습니다: {0}")]
    NotFound(String),
    #[error("파일 읽기 실패: {0}")]
    ReadError(#[from] std::io::Error),
    /// §387 A directory could not be listed. Unlike `ReadError`, this says WHICH one: a
    /// walk over a vault fails as a whole on the first folder it cannot read, and with
    /// only an `io::Error` in hand the caller cannot tell the user where. A folder that is
    /// gone by the time the walk reads it is not one of them (`gone_is_empty`, issue 824).
    ///
    /// ‼️ The Display embeds an absolute path. The direct callers of the two walkers in
    /// `src-tauri/src` other than `cli` — `tag`, `task` and `index::extractor` — flatten
    /// the error with `to_string()` in place, so the path survives there as plain text and
    /// `plugin::vault_path::redact_fs_error` never sees this variant from them. A sandbox
    /// op built over any of those has to redact at its own boundary; `redact_fs_error` has
    /// an arm for this variant for a caller that hands it the `FsError` itself.
    #[error("디렉터리 읽기 실패: {}: {source}", .path.display())]
    ReadDir {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("파일 감시 실패: {0}")]
    WatchError(String),
    #[error("휴지통 이동 실패: {0}")]
    TrashError(String),
    /// §4.3 Folder access denied (macOS TCC / Unix EACCES). The Display string is a
    /// stable, locale-independent sentinel parsed by the frontend `listDir` wrapper.
    #[error("PERMISSION_DENIED:{0}")]
    PermissionDenied(String),
    /// §4.3 `create_file` found something already at the path. Like `PermissionDenied`, the
    /// Display string is a stable, locale-independent sentinel — the frontend `createFile`
    /// wrapper parses it.
    #[error("ALREADY_EXISTS:{0}")]
    AlreadyExists(String),
    /// #838 조건 9 `write_file_if_unchanged` 가 쓰지 않았다 — 호출자가 읽은 뒤 대상이 바뀌었다
    /// (`recheck.rs`). `AlreadyExists` 처럼 locale 과 무관한 sentinel 이다. 지금은 Rust 호출자가 모두
    /// 가로채 자기 보고(태스크의 `"stale"`, rename 의 `skipped_files`)로 바꾸므로 IPC 를 그대로 건너지
    /// 않는다.
    #[error("CHANGED:{0}")]
    ChangedSinceRead(String),
}

/// Directories excluded from markdown file collection.
pub const SKIP_DIRS: &[&str] = &["node_modules", ".git", ".obsidian", ".baram"];

/// §278 Recursively collect EVERY file under root, skipping hidden entries and SKIP_DIRS.
///
/// The link index scans only markdown for outgoing links, but a wikilink may *point* at
/// any file — `[[Paper.pdf]]`. Those targets have to be registered somewhere or the link
/// shows up as a dangling node in the graph and produces no backlink.
///
/// ‼️ No extension filter, deliberately. Enumerating the viewable types here would put a
/// second copy of a list that already lives in the frontend (`utils/file-type.ts`), and a
/// rule kept in two places is one that eventually only gets updated in one — the 1%
/// quantisation defect in the zoom path was exactly that. A target map entry for a file
/// nobody links to costs a string; it can only ever be reached by someone writing that
/// exact name.
pub async fn collect_all_files(root: &Path, files: &mut Vec<PathBuf>) -> Result<(), FsError> {
    let unreadable = |source: std::io::Error| FsError::ReadDir {
        path: root.to_path_buf(),
        source,
    };
    let mut read_dir = tokio::fs::read_dir(root).await.map_err(unreadable)?;
    while let Some(entry) = read_dir.next_entry().await.map_err(unreadable)? {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_hidden_name(&name) {
            continue;
        }
        let metadata = match entry.metadata().await {
            Ok(m) => m,
            Err(_) => continue,
        };
        if metadata.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) {
                let dir = entry.path();
                #[cfg(test)]
                before_entering(&dir);
                gone_is_empty(Box::pin(collect_all_files(&dir, files)).await)?;
            }
        } else if metadata.is_file() {
            files.push(entry.path());
        }
    }
    Ok(())
}

/// Recursively collect all .md file paths under root, skipping hidden dirs and SKIP_DIRS.
pub async fn collect_md_files(root: &Path, files: &mut Vec<PathBuf>) -> Result<(), FsError> {
    let unreadable = |source: std::io::Error| FsError::ReadDir {
        path: root.to_path_buf(),
        source,
    };
    let mut read_dir = tokio::fs::read_dir(root).await.map_err(unreadable)?;
    while let Some(entry) = read_dir.next_entry().await.map_err(unreadable)? {
        let name = entry.file_name().to_string_lossy().to_string();

        // Skip hidden files/dirs
        if is_hidden_name(&name) {
            continue;
        }

        let metadata = match entry.metadata().await {
            Ok(m) => m,
            Err(_) => continue,
        };

        if metadata.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) {
                let dir = entry.path();
                #[cfg(test)]
                before_entering(&dir);
                gone_is_empty(Box::pin(collect_md_files(&dir, files)).await)?;
            }
        } else if metadata.is_file() && is_note_name(&name) {
            files.push(entry.path());
        }
    }
    Ok(())
}

/// issue 824: what walking into a directory its parent just listed gave, with a directory that
/// is gone by the time it is read — removed (`NotFound`), or a file put in its place
/// (`NotADirectory`) — walked as an empty one. A `git checkout` deletes folders while a rebuild
/// walks them (§393), and failing the whole walk for one left the index on its old state. A walk
/// whose root is gone, and a folder that cannot be read for another reason (§387, a permission),
/// still fail. Only the entered directory's own read comes back here as gone: each level already
/// took its own children's.
fn gone_is_empty(walked: Result<(), FsError>) -> Result<(), FsError> {
    match walked {
        Err(FsError::ReadDir { path, source })
            if matches!(
                source.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            log::warn!(
                "issue 824 walk: {} went away before it was read; skipped: {source}",
                path.display()
            );
            Ok(())
        }
        walked => walked,
    }
}

#[cfg(test)]
thread_local! {
    /// issue 824: runs on each directory a walker is about to enter, after its parent listed
    /// it — where a test takes the directory away, as a `git checkout` can. `#[tokio::test]`
    /// runs on a current-thread runtime, so a test sees only the hook it set.
    pub(crate) static BEFORE_ENTERING: std::cell::Cell<Option<fn(&Path)>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn before_entering(dir: &Path) {
    if let Some(hook) = BEFORE_ENTERING.with(std::cell::Cell::get) {
        hook(dir);
    }
}

/// Validate a user-supplied path: reject null bytes and non-absolute paths.
pub fn validate_path(path: &str) -> Result<(), FsError> {
    if path.contains('\0') {
        return Err(FsError::ReadError(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Path contains null byte",
        )));
    }
    if !Path::new(path).is_absolute() {
        return Err(FsError::ReadError(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Only absolute paths are allowed",
        )));
    }
    // Defense-in-depth: reject any parent-dir (`..`) segment before path
    // resolution. The vault boundary (check_vault) already canonicalizes and
    // range-checks, but rejecting traversal here stops it one layer earlier and
    // also guards the vault-unconstrained callers (export commands).
    if path.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(FsError::ReadError(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Path traversal is not allowed",
        )));
    }
    Ok(())
}

/// UTF-8 파일 읽기
pub async fn read_file(path: &str) -> Result<String, FsError> {
    tokio::fs::read_to_string(path).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            FsError::NotFound(path.to_string())
        } else {
            FsError::ReadError(e)
        }
    })
}

/// 원자적 파일 쓰기 (§3.6: tmp → rename)
/// Unique tmp suffix per call prevents concurrent writes from overwriting
/// each other's tmp file (auto-save vs manual-save race).
///
/// #838 It replaces whatever the target holds by then. A writer that read the target and writes
/// a changed copy uses `write_file_if_unchanged` (`recheck.rs`) instead; this one is left to the
/// callers with no read to compare with — the webview's save and the plugin broker.
pub async fn write_file(path: &str, content: &str) -> Result<(), FsError> {
    StagedWrite::stage(path, content).await?.land().await
}

/// §313 반쯤 한 쓰기 — 글은 임시 파일에 다 썼고 기록은 예약했지만, 아직 대상 위로 rename 하지 않았다.
///
/// "앱의 쓰기" 와 "남의 쓰기" 를 가르는 기록이 rename **전에** 있어야 해서 두 단계다(`Reservation`):
/// 워처는 rename 을 `write_file` 이 돌아오기 전에 들을 수 있다. rename 은 옮기는 파일의 mtime 을
/// 건드리지 않으므로(POSIX `rename(2)` 이 갱신하라는 것은 두 부모 디렉터리의 시각이다. APFS 실측 —
/// 아래 `a_reservation_made_before_the_rename_vouches_for_the_file_it_puts_there`) 워처가 대상에서 읽을
/// mtime 은 임시 파일의 것이다.
struct StagedWrite {
    path: String,
    tmp_path: String,
    tmp_mtime: u64,
    reservation: Option<Reservation>,
}

impl StagedWrite {
    async fn stage(path: &str, content: &str) -> Result<Self, FsError> {
        let tmp_path = format!("{}.{}.tmp", path, uuid::Uuid::new_v4().as_simple());
        tokio::fs::write(&tmp_path, content).await?;
        let tmp_mtime = mtime_ms(Path::new(&tmp_path));
        Ok(StagedWrite {
            reservation: reserve(Path::new(path), AppWriteKind::Wrote, tmp_mtime),
            path: path.to_owned(),
            tmp_path,
            tmp_mtime,
        })
    }

    async fn land(self) -> Result<(), FsError> {
        let StagedWrite {
            path,
            tmp_path,
            tmp_mtime,
            reservation,
        } = self;
        tokio::fs::rename(&tmp_path, &path).await.map_err(|e| {
            // 실패 시 임시 파일 삭제 시도 — `reservation` 은 여기서 버려지며 기록을 거둔다
            let _ = std::fs::remove_file(&tmp_path);
            FsError::ReadError(e)
        })?;
        landed(Path::new(&path), tmp_mtime, reservation);
        Ok(())
    }
}

/// rename 이 임시 파일을 `target` 에 놓은 뒤의 기록 — `StagedWrite::land` 와 `recheck.rs` 가 함께 쓴다.
fn landed(target: &Path, tmp_mtime: u64, reservation: Option<Reservation>) {
    if let Some(reservation) = reservation {
        reservation.keep();
    }
    // 볼륨이 있던 이름을 지키면(`entry_key` 주석) 워처는 그 이름으로 온다 — 같은 쓰기를 그 이름으로도
    // 남긴다. mtime 은 임시 파일의 것이다: rename 이 mtime 을 지니는 볼륨에서 rename 뒤에 읽은 값이
    // 그와 다르면 그 사이 남이 쓴 것이고, 그것을 앱의 쓰기로 적으면 남의 편집이 앱의 것으로 둔갑한다.
    let key = app_write_key(target);
    if key != entry_key(target) {
        record(key, AppWriteKind::Wrote, tmp_mtime);
    }
}

/// §4.3 **새** 파일을 만든다 — 경로에 무엇이든(파일 · 디렉터리 · 링크) 이미 있으면 거부하고
/// 손대지 않는다. 그 거부는 `AlreadyExists` 다 — 디렉터리일 때 Windows 가 무엇을 보고하는지는
/// 확인하지 않았다(아래 테스트 주석).
///
/// `write_file` 은 임시 파일을 대상 위로 rename 하므로 있던 파일을 바꿔치운다. "새로 만든다"
/// 는 호출자는 프런트의 상태(파일 트리 · 링크 색인)만으로 경로가 비었음을 보일 수 없다 —
/// 트리는 이름을 그대로 비교하는데 macOS · Windows 의 기본 설정 볼륨은 대소문자를 가리지 않고,
/// 트리는 점으로 시작하는 파일을 숨긴다. 그래서 판정을 OS 에 맡긴다(`create_new` —
/// O_EXCL · CREATE_NEW): 로컬 파일시스템에서는 확인과 생성이 한 호출이라 그 사이에 끼어드는
/// 쓰기도 없다(오래된 NFS 처럼 O_EXCL 을 보장하지 않는 원격 파일시스템은 이 범위 밖이다).
///
/// §3.6 의 원자적 쓰기(tmp → rename)를 쓰지 않는 것은 rename 이 곧 덮어쓰기이기 때문이다.
/// 그 규칙이 지키려는 것 — 실패한 쓰기가 반쪽 파일을 남기지 않는 것 — 은 다르게 지킨다:
/// 내용을 쓰다 실패하면 방금 `create_new` 로 만든(그래서 이 호출의 것인) 파일을 지운다.
/// 프로세스가 쓰는 도중 죽는 경우는 남는다 — 그때 남는 것은 새 파일이고, 잃는 이전 내용은 없다.
pub async fn create_file(path: &str, content: &str) -> Result<(), FsError> {
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                FsError::AlreadyExists(path.to_string())
            } else {
                FsError::ReadError(e)
            }
        })?;
    // tokio 의 `File` 은 쓰기를 블로킹 스레드에 넘긴다 — flush 를 기다려야 쓰기 오류가 여기서
    // 드러나고, 아래에서 읽는 mtime 도 마지막 쓰기 뒤의 것이 된다.
    let written = match file.write_all(content.as_bytes()).await {
        Ok(()) => file.flush().await,
        Err(e) => Err(e),
    };
    if let Err(e) = written {
        drop(file);
        let _ = tokio::fs::remove_file(path).await;
        return Err(FsError::ReadError(e));
    }
    // 기록은 핸들을 닫은 뒤에 — NTFS 는 핸들이 닫힐 때 마지막 수정 시각을 확정할 수 있어서,
    // 열린 채로 읽은 mtime 은 워처가 보는 것과 다를 수 있다(`write_file` 도 rename 전에 닫는다).
    drop(file);
    note_app_write(Path::new(path));
    Ok(())
}

/// §313 앱이 한 일의 기록 하나 — 그 일이 남긴 mtime 과 **그것을 기록한 시각**.
struct AppWrite {
    /// 단조 시계다(`Instant`). 벽시계를 쓰면 NTP 보정이나 사용자의 시계 변경이 기록을
    /// 임의로 늙게/젊게 만든다. 맥이 잠든 동안 `Instant`가 멈추는 것은 기록을 실제보다
    /// **젊게** 만들 뿐이라, 아래 두 방향 중 위험한 쪽(앱 자신의 쓰기가 외부 변경으로
    /// 둔갑하는 쪽)으로는 절대 기울지 않는다.
    at: std::time::Instant,
    mtime: u64,
    kind: AppWriteKind,
    /// 거둘 예약을 찾는 번호(`Reservation`) — 같은 열쇠 · mtime 의 기록이 둘일 수 있다.
    id: u64,
}

/// §313 · §3.6 앱이 그 경로에 한 일. 워처는 둘을 같은 rename(`Modify(Name)`)으로 듣는다 — 저장은 임시
/// 파일을 대상 위로 rename 하고(`write_file`), 이동도 rename 이다(`rename_file`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AppWriteKind {
    /// 새 글을 썼다 — `file:changed` 의 `origin: "app"`.
    Wrote,
    /// 있던 글을 이 이름으로 옮겼다 — 글이 바뀌지 않았으므로 `file:changed` 를 내지 않는다.
    Moved,
}

/// §313 기록이 유효한 시간.
///
/// **왜 시간 제한이 필요한가.** 판정 기준이 mtime 값 하나의 일치이므로, 기록을 영원히
/// 두면 그 값에 대한 영구 주장이 된다. mtime을 **복원하는** 외부 쓰기 — `cp -p`,
/// `rsync -t`, `tar -x`/`unzip`, Time Machine, 되돌린 버전을 내려받는 동기화 클라이언트
/// — 는 정확히 그 값에 착지할 수 있고, 그러면 남의 편집이 "앱 자신의 쓰기"로 둔갑한다.
/// 대가는 토스트가 사라지는 것에서 끝나지 않는다: 실행 취소 스택이 남의 편집 위로
/// 살아남아(`patchEditorContent`는 `addToHistory: false`), Ctrl+Z 한 번이 화면을 그
/// 편집 **너머로** 되돌리고 다음 저장이 그것을 파일에 쓴다.
///
/// **왜 하필 1분인가.** 좁히면 반대 방향이 깨진다 — 창을 넘긴 앱 자신의 쓰기는 "외부
/// 변경"이 되어 토스트와 히스토리 폐기를 부른다. 창이 견뎌야 하는 것은 쓰기에 걸리는
/// 시간이 아니라(쓰기는 기록 시점에 이미 끝나 있다) **워처 스레드가 밀린 시간**이다.
/// 측정값: 조용할 때 FSEvents 팬아웃은 최악 25ms. 같은 디렉토리에 파일이 쏟아지고(git
/// checkout·vault 임포트·압축 해제) 이벤트 소비가 느릴 때는 앱 자신의 이벤트가 처리되기
/// 까지 **6.4~7.2초**가 걸렸다(flood 2,000~20,000개 × 이벤트당 0.1~1ms). 1분은 그
/// 최악값의 8배로, 더 느린 기계와 디버그 빌드에도 여유를 둔다. 반대로 내주는 것은 "앱이
/// 이 파일에 쓴 지 1분 안에, 하필 그 mtime을 복원하는 외부 쓰기가 온다"는 우연 하나뿐이다.
const APP_WRITE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// §313 앱이 최근에 한 쓰기 · 이동의 기록 — 경로마다 `APP_WRITE_TTL` 안의 여러 칸.
///
/// 워처는 자기 프로세스가 쓴 파일도 남이 쓴 파일과 똑같은 이벤트로 본다. 그래서 판정을 **이벤트를
/// 받는 자리가 아니라 쓰는 자리**에 둔다: 기록을 남기는 것은 쓰는 함수 쪽(`write_file`, `create_file`,
/// `rename_file`)이라, 그 위의 호출자가 스스로를 "이건 내 쓰기다" 라고 신고할 필요가 없다 — 신고를 잊을
/// 수 있는 자리를 호출자마다 만들지 않는 것이 요점이다. 그 대신 문서를 쓰거나 옮기는 Rust 함수를 새로
/// 더하면 그 함수가 기록을 남겨야 한다 — rename 으로 놓으면 rename 전에 `reserve`, 제자리에 쓰면 쓴 뒤
/// `note_app_write`. 기록하지 않는 앱의 쓰기는 바깥 변경으로 들린다 — 예: `commands/fs_cmd.rs` 의
/// `write_binary_file` · `export_binary_file` · `copy_file` · `import_file` · `import_dir`, zip 추출
/// (`extract_zip`), 스냅샷 복원.
///
/// 한 칸이 아닌 이유: 기록은 rename 전에 들어가고, 워처는 이벤트를 처리하는 때 디스크의 mtime 을 읽는다.
/// 앞 쓰기의 이벤트를 다음 쓰기가 기록을 남긴 뒤 · rename 하기 전에 처리하면 디스크는 앞 쓰기의 mtime
/// 이다. 파일 rename 이 옮긴 노트를 곧바로 고쳐 쓸 때(`rename/passes.rs`)도 이동과 쓰기의 기록이 함께
/// 있어야 한다.
fn app_writes() -> &'static std::sync::Mutex<std::collections::HashMap<String, Vec<AppWrite>>> {
    static APP_WRITES: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Vec<AppWrite>>>,
    > = std::sync::OnceLock::new();
    APP_WRITES.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 파일의 mtime(밀리초). 읽을 수 없으면 `0` — `file:changed` 페이로드가 싣는 값과
/// **같은 함수**여야 한다. 두 벌로 두면 단위나 반올림이 갈리는 순간 판정이 조용히 죽는다.
pub fn mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 이 경로의 이 mtime 이 앱의 일이 남긴 것이면, 그 일이 무엇이었는가.
///
/// 조건은 둘이고 둘 다 필요하다: 기록의 mtime과 워처가 읽은 mtime이 같을 것, 그리고 그 기록이
/// `APP_WRITE_TTL` 안일 것. 앞의 조건만으로는 mtime을 **복원하는** 외부 쓰기를 막지 못한다
/// (`APP_WRITE_TTL` 주석 참조). 남이 평범하게 쓰면 mtime이 앞으로 움직이므로 즉시 일치가 깨진다 —
/// 외부 편집을 화면에 반영하는 경로는 그대로 산다. 둘 이상 맞으면 **나중에 기록된 것**이 답이다 — 그
/// mtime 을 마지막으로 남긴 앱의 일이다(대소문자만 바꾸는 이동은 그 파일의 앞선 저장과 같은 mtime 을
/// 지닌다).
///
/// 열쇠는 둘을 본다: rename 전의 예약이 남는 `entry_key` 와, rename 뒤 · 제자리 쓰기 뒤의 기록이 남는
/// `app_write_key`.
///
/// 항목을 **소비하지 않는다**(peek). FSEvents는 한 번의 쓰기에 여러 이벤트를 올릴 수
/// 있어서, 첫 이벤트가 항목을 가져가 버리면 뒤따르는 같은 쓰기의 이벤트가 외부 변경으로
/// 둔갑한다. 이 자리는 워처 스레드가 이벤트마다 도는 뜨거운 경로라 읽기만 하고, 만료된
/// 기록을 치우는 일은 `record`가 맡는다.
///
/// `mtime == 0`(워처가 metadata를 못 읽음)은 언제나 기록 없음이다 — 0을 일치로 읽으면
/// metadata를 못 읽는 모든 이벤트가 앱의 일로 둔갑한다.
fn record_of(path: &Path, mtime: u64) -> Option<AppWriteKind> {
    if mtime == 0 {
        return None;
    }
    let keys = [entry_key(path), app_write_key(path)];
    let map = app_writes().lock().ok()?;
    keys.iter()
        .filter_map(|key| map.get(key))
        .flatten()
        .filter(|w| w.mtime == mtime && w.at.elapsed() <= APP_WRITE_TTL)
        .max_by_key(|w| w.at)
        .map(|w| w.kind)
}

#[cfg(test)]
fn is_app_write(path: &Path, mtime: u64) -> bool {
    record_of(path, mtime) == Some(AppWriteKind::Wrote)
}

/// 기록을 하나 넣고 그 번호를 돌려준다. `mtime == 0` 은 넣지 않는다(`record_of` 가 그 값을 늘 기록
/// 없음으로 읽는다).
fn record(key: String, kind: AppWriteKind, mtime: u64) -> Option<u64> {
    static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    if mtime == 0 {
        return None;
    }
    let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut map = app_writes().lock().ok()?;
    // 만료된 기록은 여기서 쓸어낸다. 이 청소가 없으면 맵은 앱이 쓴 **서로 다른 파일
    // 수**만큼 영구히 자란다 — 이제 상한은 "최근 1분 안의 쓰기 · 이동 수"다.
    map.retain(|_, ws| {
        ws.retain(|w| w.at.elapsed() <= APP_WRITE_TTL);
        !ws.is_empty()
    });
    map.entry(key).or_default().push(AppWrite {
        at: std::time::Instant::now(),
        mtime,
        kind,
        id,
    });
    Some(id)
}

/// 제자리에 쓴 뒤의 기록 — 파일이 이미 있으므로 경로 전체를 정규화한 열쇠(`app_write_key`)다.
fn note_app_write(path: &Path) {
    record(app_write_key(path), AppWriteKind::Wrote, mtime_ms(path));
}

/// §313 rename **전에** 남기는 기록. 워처는 rename 을 그것을 한 호출이 돌아오기 전에 들을 수 있어서,
/// rename 뒤에 남기면 그 사이에 처리된 이벤트가 앱의 일을 남의 변경으로 읽는다. `keep` 하지 않고
/// 버려지면 — rename 이 실패해 `?` 로 돌아가면 — 기록을 거둔다: 일어나지 않은 rename 의 mtime 을 1분
/// 동안 주장하지 않게. future 가 rename 을 기다리는 도중 버려져도 거둔다 — 그때는 rename 이 끝났을 수
/// 있어, 그 쓰기의 메아리가 바깥 변경으로 들린다.
struct Reservation {
    key: String,
    id: u64,
    kept: bool,
}

impl Reservation {
    fn keep(mut self) {
        self.kept = true;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if self.kept {
            return;
        }
        if let Ok(mut map) = app_writes().lock() {
            if let Some(ws) = map.get_mut(&self.key) {
                ws.retain(|w| w.id != self.id);
                if ws.is_empty() {
                    map.remove(&self.key);
                }
            }
        }
    }
}

/// `path` 에 곧 놓일 rename 의 예약. 열쇠는 `entry_key` 다 — 그 경로에 아직 파일이 없을 수 있다.
fn reserve(path: &Path, kind: AppWriteKind, mtime: u64) -> Option<Reservation> {
    let key = entry_key(path);
    let id = record(key.clone(), kind, mtime)?;
    Some(Reservation {
        key,
        id,
        kept: false,
    })
}

/// 파일이 없어도 쓸 수 있는 열쇠 — 폴더를 정규화하고 이름은 적힌 그대로 붙인다. 아직 없는 파일에는
/// `canonicalize` 가 실패하므로 `app_write_key` 를 쓸 수 없다. 폴더의 심볼릭 링크(`/tmp` →
/// `/private/tmp`)는 접혀, 프런트가 준 경로와 워처가 준 경로가 같은 열쇠가 된다. 이름의 표기는 접지
/// 않는다 — 대소문자를 접는 볼륨이 있던 이름을 지키면(`note.md` 를 써도 `Note.md` 가 남는다, APFS
/// 실측) rename 뒤의 `app_write_key` 기록이 그 이름을 맞춘다.
fn entry_key(path: &Path) -> String {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return path.to_string_lossy().into_owned();
    };
    std::fs::canonicalize(dir)
        .map(|dir| dir.join(name).to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string_lossy().into_owned())
}

/// 쓰는 쪽은 프론트엔드가 준 경로를, 워처는 FSEvents가 준 경로를 들고 온다. macOS에서
/// 그 둘은 심볼릭 링크(`/tmp` → `/private/tmp`) 때문에 다른 문자열일 수 있으므로 양쪽을
/// 같은 방식으로 정규화한다. 정규화가 실패하면(파일이 사라진 뒤) 원문을 쓴다.
fn app_write_key(path: &Path) -> String {
    std::fs::canonicalize(path)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string_lossy().into_owned())
}

/// 디렉토리 목록 조회
pub async fn list_dir(path: &str, recursive: bool) -> Result<Vec<FileEntry>, FsError> {
    let path = Path::new(path);
    let mut entries = Vec::new();
    list_dir_inner(path, recursive, &mut entries).await?;
    entries.sort_by(|a, b| {
        // 디렉토리 먼저, 그 다음 이름순
        b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name))
    });
    Ok(entries)
}

async fn list_dir_inner(
    path: &Path,
    recursive: bool,
    entries: &mut Vec<FileEntry>,
) -> Result<(), FsError> {
    let mut read_dir = tokio::fs::read_dir(path).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            // §4.3 Surface a specific, path-tagged error the frontend can recognize.
            FsError::PermissionDenied(path.to_string_lossy().to_string())
        } else {
            FsError::ReadError(e)
        }
    })?;
    while let Some(entry) = read_dir.next_entry().await? {
        let metadata = entry.metadata().await?;
        let name = entry.file_name().to_string_lossy().to_string();

        // 숨김 파일 제외
        if name.starts_with('.') {
            continue;
        }

        // Build/cache dirs excluded from directory listing.
        const SKIP_HEAVY_DIRS: &[&str] = &[
            "node_modules",
            "target",
            "build",
            "dist",
            "__pycache__",
            ".next",
            ".git",
        ];
        if metadata.is_dir() && SKIP_HEAVY_DIRS.contains(&name.as_str()) {
            continue;
        }

        let file_entry = FileEntry {
            name: name.clone(),
            path: entry.path().to_string_lossy().to_string(),
            is_dir: metadata.is_dir(),
            size: metadata.len(),
            modified_at: metadata
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0),
        };

        entries.push(file_entry);

        if recursive && metadata.is_dir() {
            Box::pin(list_dir_inner(&entry.path(), true, entries)).await?;
        }
    }
    Ok(())
}

/// 파일 이름 변경 / 이동
pub async fn rename_file(from: &str, to: &str) -> Result<(), FsError> {
    let (source, target) = (Path::new(from), Path::new(to));
    if !source.exists() {
        return Err(FsError::NotFound(from.to_string()));
    }
    // §3.6 이동은 같은 글이 새 이름으로 간 것이다. 워처는 그것을 임시 파일을 rename 하는 저장과 같은
    // `Modify(Name)` 으로 듣고, 이 기록이 둘을 가른다(`heard_for`). `write_file` 처럼 rename 전에 남긴다.
    let mtime = mtime_ms(source);
    let reservation = reserve(target, AppWriteKind::Moved, mtime);
    tokio::fs::rename(from, to)
        .await
        .map_err(FsError::ReadError)?;
    if let Some(reservation) = reservation {
        reservation.keep();
    }
    // 있던 파일을 대소문자만 다른 이름으로 덮으면 볼륨이 있던 이름을 지킨다 — 그 이름으로도.
    let key = app_write_key(target);
    if key != entry_key(target) {
        record(key, AppWriteKind::Moved, mtime);
    }
    Ok(())
}

/// 디렉토리 생성 (중간 디렉토리 포함)
pub async fn create_dir(path: &str) -> Result<(), FsError> {
    tokio::fs::create_dir_all(path)
        .await
        .map_err(FsError::ReadError)
}

/// 디렉토리를 OS 휴지통으로 이동 (영구 삭제 아님)
pub async fn delete_dir(path: &str) -> Result<(), FsError> {
    if !Path::new(path).exists() {
        return Err(FsError::NotFound(path.to_string()));
    }
    move_to_trash(path).await
}

/// 바이너리 파일 복사
pub async fn copy_file(from: &str, to: &str) -> Result<(), FsError> {
    if !Path::new(from).exists() {
        return Err(FsError::NotFound(from.to_string()));
    }
    tokio::fs::copy(from, to)
        .await
        .map_err(FsError::ReadError)?;
    Ok(())
}

/// 파일을 OS 휴지통으로 이동 (영구 삭제 아님)
pub async fn delete_file(path: &str) -> Result<(), FsError> {
    if !Path::new(path).exists() {
        return Err(FsError::NotFound(path.to_string()));
    }
    move_to_trash(path).await
}

/// trash crate는 blocking API이므로 spawn_blocking으로 감싼다.
/// 실패 시 영구 삭제로 폴백하지 않는다 (안전 우선 — spec §4.2).
async fn move_to_trash(path: &str) -> Result<(), FsError> {
    let owned = path.to_string();
    tokio::task::spawn_blocking(move || trash::delete(&owned))
        .await
        .map_err(|e| FsError::TrashError(e.to_string()))?
        .map_err(|e| FsError::TrashError(e.to_string()))
}

/// §D6 `extract_zip`이 적용하는 zip bomb 방어 한계.
///
/// `plugin::extract_zip_bounded`(§69)보다 전반적으로 넉넉하다 — Notion vault export는
/// 설치되는 코드가 아니라 사용자가 직접 고른 자신의 데이터이고, 페이지마다 마크다운·이미지·
/// PDF·비디오 첨부가 딸려 수천 개 엔트리와 수백 메가바이트급 단일 파일이 정상적으로 발생한다.
///
/// - `max_entries = 10_000`: 플러그인의 2,000(§69, "ESM 번들 하나"라는 다른 성격)의 5배.
///   대형 Notion 워크스페이스는 페이지 수천 개 + 페이지마다 딸린 자산까지 합쳐 이 자릿수에
///   실제로 닿는다.
/// - `max_entry_bytes = 512 MiB`: 내보내기에 흔한 단일 비디오/PDF 첨부 하나가 걸릴 수 있는
///   현실적 상한. 플러그인의 64 MiB(ESM 청크 기준)와 자릿수가 다른 이유가 바로 이것이다.
/// - `max_total_bytes = 2 GiB`: 전체 워크스페이스 export 하나의 현실적 상한. 폭탄은 이 값의
///   수십~수백 배를 목표로 만들어지므로, 이 정도로 넉넉해도 방어력은 그대로 유지된다.
/// - `max_ratio = 100`, `ratio_floor_bytes = 1 MiB`: 플러그인과 동일한 값을 그대로 가져온다
///   — 텍스트/마크다운의 실제 압축비(3~10:1)와 폭탄에 필요한 압축비(수백~수천:1) 사이의
///   간극은 콘텐츠의 출처와 무관하게 같다. 바꿀 근거가 없다.
/// - `max_path_depth = 16`: 플러그인과 동일. Notion의 페이지 계층이 이보다 깊게 중첩된
///   사례가 없고, 동일하게 유지하면 entries × depth 최악값이 플러그인 측정치(2,000 × 16 =
///   32,000 mkdir)의 5배(≈160,000)로만 늘어난다 — 두 한계를 독립적으로 함께 풀어
///   최악값을 곱절로 키우지 않기 위함이다.
const EXTRACT_BOUNDS: archive::ExtractBounds = archive::ExtractBounds {
    max_entries: 10_000,
    max_entry_bytes: 512 * 1024 * 1024,
    max_total_bytes: 2 * 1024 * 1024 * 1024,
    max_ratio: 100,
    ratio_floor_bytes: 1024 * 1024,
    max_path_depth: 16,
    allowed_compression: &[
        zip::CompressionMethod::Stored,
        zip::CompressionMethod::Deflated,
    ],
};

/// `archive::ArchiveError`를 이 모듈의 에러 관례로 접는다. `Refused`는 이미 이 함수가 Zip
/// Slip 거부에 쓰던 것과 같은 모양(`ReadError(InvalidInput)`)으로 맞춘다.
fn archive_error_to_fs_error(e: archive::ArchiveError) -> FsError {
    match e {
        archive::ArchiveError::Io(io) => FsError::ReadError(io),
        archive::ArchiveError::Refused(msg) => {
            FsError::ReadError(std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))
        }
    }
}

/// A relative path an entry may safely extract to, given what `ZipFile::enclosed_name()`
/// (called by the caller — it needs the open entry, not just its name) made of it. Used both
/// as a display name (error messages, the returned path list) and, joined onto a directory,
/// as the write target itself.
///
/// §D6 security review, BLOCKER fix — replaces a hand-rolled lexical normalize-then-
/// `starts_with` check whose `_ => {}` arm silently dropped `RootDir`/`Prefix` components, so
/// an absolute entry name (e.g. `/tmp/owned`) replaced `output_dir` outright in the old
/// `Path::join` and then passed containment trivially because the check compared against an
/// unrelated synthetic path it built beneath `canonical_output`. `enclosed_name()` operates
/// purely on the entry's own components: a leading root/prefix is re-rooted into a relative
/// path rather than rejected (the same safe behaviour `plugin::extract_zip_bounded` already
/// relies on), and any `..` that would climb above the top yields `None`, which is a hard
/// error here — fs's contract (unlike plugin's silent skip) has always been to refuse a Zip
/// Slip attempt loudly.
fn reject_escaping_entry(name: &str, enclosed: Option<PathBuf>) -> Result<PathBuf, FsError> {
    let escapes = || {
        FsError::ReadError(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("Zip entry escapes output directory: {name}"),
        ))
    };
    // `enclosed_name()` can also legally return an empty path (an entry literally named `/`
    // or `.`) — joining that onto a directory yields the directory itself, and creating that
    // as a "file" fails confusingly rather than safely. Treat it the same as an escape.
    match enclosed {
        Some(relative) if !relative.as_os_str().is_empty() => Ok(relative),
        _ => Err(escapes()),
    }
}

/// After every entry has passed every bound, move the staged tree into `output_dir` in TWO
/// passes: PREFLIGHT walks the staged tree read-only and rejects every failure condition that
/// can be determined ahead of time; only once the entire tree preflights clean does COMMIT
/// walk it again to actually `create_dir_all`/`rename`. A single combined "check this entry,
/// then move it" pass (the previous shape of this function) could reject entry N *after*
/// entries `1..N-1` had already been renamed into `output_dir` — a refusal that still left the
/// vault partially rewritten, contradicting the "refused ⇒ untouched" contract the rest of
/// this module relies on.
///
/// Directories are `create_dir_all`'d (merging into whatever already exists, so a repeat
/// extraction into a non-empty vault folder still succeeds); files are `fs::rename`'d, which
/// atomically replaces an existing file of the same name — preserving the extractor's
/// pre-existing overwrite behaviour — and, being on the same filesystem (`staged` is a
/// `tempdir_in(output_dir)`), cannot fail with a cross-device error partway through.
///
/// PREFLIGHT rejects, for every path in the staged tree, before a single directory is created
/// or file renamed:
/// - a symlink anywhere on the path an entry would land on or pass through in `output_dir`
///   (`reject_symlink_ancestors`, using `symlink_metadata` so it is never followed) — §D6
///   security review, BLOCKER, see below;
/// - a file/directory kind conflict: the staged entry is a directory but `output_dir` already
///   has a plain file at that path, or vice versa. `create_dir_all`/`rename` would otherwise
///   only discover this mid-walk — `rename`ing a file onto an existing directory, or
///   `create_dir_all`ing through an existing file, fails as a plain I/O error with whatever
///   earlier siblings already moved left in place.
///
/// Once PREFLIGHT passes clean, the failures COMMIT can still hit are ones a read-only pass
/// cannot rule out: any commit-stage I/O error — a read-only or full filesystem, quota or
/// inode exhaustion, a file lock, a parent whose ACL allows stat but not write — or something
/// outside this app changing `output_dir` in the window between the two passes. A COMMIT-stage
/// failure can therefore still leave a partial write behind; this is the one gap the "refused
/// ⇒ untouched" guarantee does not close, and is accepted for this app's threat model (a local
/// desktop user extracting an archive they just chose to import, not a multi-tenant server
/// under adversarial load). Building and tearing down the staging `TempDir` itself also
/// touches `output_dir`'s mtime — accepted as harmless, since nothing here reads that
/// timestamp as a content signal.
///
/// ‼️ Guards against a pre-existing symlink inside `output_dir`: before creating or renaming
/// into any path, every already-existing ancestor component (PREFLIGHT) — and, defensively,
/// again right before the syscall (COMMIT) — is checked with `symlink_metadata` (which does
/// not follow) and rejected if it is a symlink — otherwise `create_dir_all`/`rename` would
/// transparently follow it and land the write somewhere outside `output_dir` (§D6 security
/// review, BLOCKER). This still has a TOCTOU window between each check and the syscall that
/// follows it: closing it fully needs `openat`-style no-follow-by-directory-handle primitives
/// that Rust's std does not expose portably. The threat model here is a local desktop attacker
/// racing the app's own extraction of an archive the user just chose to import — not a
/// multi-tenant server — so that residual window is accepted rather than addressed with
/// platform-specific unsafe code.
fn commit_staged_extraction(staged_root: &Path, output_dir: &Path) -> Result<(), FsError> {
    fn reject_symlink_ancestors(output_dir: &Path, relative: &Path) -> Result<(), FsError> {
        let mut probe = output_dir.to_path_buf();
        for component in relative.components() {
            probe.push(component);
            // Fail closed: only a clean NotFound means "nothing there". Any other
            // metadata error (permission, I/O) must abort PREFLIGHT — treating it as
            // absence would wave the path through and let COMMIT discover the problem
            // mid-walk, after earlier siblings already moved (§review, MAJOR).
            match std::fs::symlink_metadata(&probe) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(FsError::ReadError(std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            format!(
                                "refusing to extract through an existing symlink at {}",
                                probe.display()
                            ),
                        )));
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(FsError::ReadError(err)),
            }
        }
        Ok(())
    }

    /// Read-only: verifies every path in the staged tree can be committed, without creating
    /// or renaming anything. Recurses into staged directories regardless of whether
    /// `output_dir` already has something at that path (merge is fine as long as the kinds
    /// match); the first path that cannot be committed aborts the whole preflight via `?`,
    /// before COMMIT ever runs.
    fn preflight(staged_root: &Path, dir: &Path, output_dir: &Path) -> Result<(), FsError> {
        // Deterministic order: `read_dir` order is filesystem-specific, which would make
        // both the walk and its regression pins depend on where the test happens to run.
        let mut entries = std::fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_unstable_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let relative = path
                .strip_prefix(staged_root)
                .expect("walked path is always under staged_root");
            reject_symlink_ancestors(output_dir, relative)?;

            let target = output_dir.join(relative);
            let staged_is_dir = entry.file_type()?.is_dir();
            // `reject_symlink_ancestors` above already ruled out `target` being a symlink, so
            // if `symlink_metadata` finds something here it is a plain file or directory.
            // Fail closed on metadata errors — only NotFound means the path is free.
            match std::fs::symlink_metadata(&target) {
                Ok(existing) => {
                    if existing.is_dir() != staged_is_dir {
                        return Err(FsError::ReadError(std::io::Error::new(
                            std::io::ErrorKind::AlreadyExists,
                            format!(
                            "refusing to extract {} over an existing {} of a different kind at {}",
                            relative.display(),
                            if existing.is_dir() {
                                "directory"
                            } else {
                                "file"
                            },
                            target.display()
                        ),
                        )));
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(FsError::ReadError(err)),
            }

            if staged_is_dir {
                preflight(staged_root, &path, output_dir)?;
            }
        }
        Ok(())
    }

    /// Only reached once `preflight` has cleared the entire staged tree. Every failure from
    /// here on is, by construction, one preflight could not have predicted — see the doc
    /// comment on `commit_staged_extraction`.
    fn commit(staged_root: &Path, dir: &Path, output_dir: &Path) -> Result<(), FsError> {
        let mut entries = std::fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_unstable_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let relative = path
                .strip_prefix(staged_root)
                .expect("walked path is always under staged_root");
            reject_symlink_ancestors(output_dir, relative)?;
            let target = output_dir.join(relative);
            if entry.file_type()?.is_dir() {
                std::fs::create_dir_all(&target)?;
                commit(staged_root, &path, output_dir)?;
            } else {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::rename(&path, &target)?;
            }
        }
        Ok(())
    }

    preflight(staged_root, staged_root, output_dir)?;
    commit(staged_root, staged_root, output_dir)
}

/// §53 ZIP 파일 추출 — Notion 내보내기 호환. §D6부터 zip bomb 방어(entry 수 · per-entry ·
/// total · ratio · path depth · compression method)가 걸린다 — 자세한 근거는
/// `EXTRACT_BOUNDS`.
///
/// §D6 security review, MAJOR fix — every entry extracts into a scratch directory staged
/// beneath `output_dir` (same filesystem, so the final commit can `rename` rather than copy)
/// and is only moved into `output_dir` once the ENTIRE archive has passed every bound. Before
/// this, `File::create` truncated the real destination — possibly an existing vault file —
/// before the per-entry cap was even checked, so a rejected archive could leave that file
/// overwritten with `cap + 1` attacker bytes and every earlier entry already extracted.
///
/// A refusal from any per-entry bound check in the loop below never touches `output_dir` at
/// all — nothing has been written anywhere but `staged` yet — and the staging `TempDir` is
/// dropped (removing everything written so far) the moment this function returns an `Err`, on
/// every return path, including a panic unwind. A refusal from the commit step that follows
/// (`commit_staged_extraction`) carries its own, narrower guarantee: see that function's doc
/// comment for exactly which failures it still leaves `output_dir` untouched against, and
/// which residual class it does not.
pub async fn extract_zip(zip_path: &str, output_dir: &str) -> Result<Vec<String>, FsError> {
    let zip_path = zip_path.to_string();
    let output_dir = output_dir.to_string();

    tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(&zip_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                FsError::NotFound(zip_path.clone())
            } else {
                FsError::ReadError(e)
            }
        })?;
        // 아카이브가 스스로 주장하는 크기가 아니라, wire 위에 실제로 있는 바이트 수 — ratio
        // 계산의 분모다. `ZipArchive::new`가 `file`을 소유해 버리기 전에 읽어 둔다.
        let compressed_len = file.metadata().map(|m| m.len()).unwrap_or(0);
        let mut archive = zip::ZipArchive::new(file).map_err(|e| {
            FsError::ReadError(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                e.to_string(),
            ))
        })?;

        archive::check_entry_count(archive.len(), &EXTRACT_BOUNDS, "zip archive")
            .map_err(archive_error_to_fs_error)?;

        let output_dir_path = Path::new(&output_dir);
        // Same filesystem as `output_dir` (a *sibling* tempdir under the OS temp root would
        // not be, defeating the atomic `rename` in `commit_staged_extraction`), and fresh —
        // nothing an attacker placed inside `output_dir` earlier (a symlink, say) is anywhere
        // on the path an entry writes to until the commit step, which checks for exactly
        // that.
        let staged = tempfile::Builder::new()
            .prefix(".baram-extract-")
            .tempdir_in(output_dir_path)
            .map_err(FsError::ReadError)?;

        let mut extracted_relative_paths: Vec<PathBuf> = Vec::new();
        let mut total_written: u64 = 0;

        for i in 0..archive.len() {
            let mut file = archive.by_index(i).map_err(|e| {
                FsError::ReadError(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    e.to_string(),
                ))
            })?;

            // zip 9 decodes the name on each call and returns `Result`. An undecodable name is
            // a refusal, like every other malformed entry here — not a silent skip.
            let raw_name = file
                .name()
                .map_err(|e| {
                    FsError::ReadError(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        e.to_string(),
                    ))
                })?
                .into_owned();

            // Skip __MACOSX and .DS_Store before any path operations
            if raw_name.starts_with("__MACOSX") || raw_name.ends_with(".DS_Store") {
                continue;
            }

            let relative_path = reject_escaping_entry(&raw_name, file.enclosed_name())?;
            let out_path = staged.path().join(&relative_path);

            let is_dir = file.is_dir();
            let method = file.compression();
            let depth = relative_path.components().count();

            let written = archive::extract_entry(
                &mut file,
                archive::EntryContext {
                    method,
                    is_dir,
                    depth,
                    raw_name: &raw_name,
                    relative_path: &relative_path,
                    out_path: &out_path,
                    compressed_len,
                    total_written,
                },
                &EXTRACT_BOUNDS,
                "zip archive",
            )
            .map_err(archive_error_to_fs_error)?;
            total_written += written;

            if !is_dir {
                extracted_relative_paths.push(relative_path);
            }
        }

        // Every entry passed every bound: commit the staged tree in one pass. `staged` is
        // dropped (deleting whatever remains of it) when this function returns either way.
        commit_staged_extraction(staged.path(), output_dir_path)?;

        Ok(extracted_relative_paths
            .into_iter()
            .map(|relative| {
                output_dir_path
                    .join(relative)
                    .to_string_lossy()
                    .into_owned()
            })
            .collect())
    })
    .await
    .map_err(|e| FsError::ReadError(std::io::Error::other(e.to_string())))?
}

/// issue 824: the watcher's config. `CORE` leaves out the access kinds notify's default adds
/// (open, close). Nothing here reads them — `heard_for` answers them with nothing — and on Linux
/// each is a queue entry, so the app's own reads (a build walks every note) pushed the queue
/// toward overflow. A rescan notice (`EventKind::Other`) passes every mask.
fn watcher_config() -> notify::Config {
    notify::Config::default().with_event_kinds(EventKindMask::CORE)
}

/// 디렉토리 감시 시작 — notify crate 기반
/// file:changed, file:created, file:deleted, file:rescan(issue 824) 이벤트를 프론트엔드로 emit
///
/// Returns the watcher, which must be kept alive by the caller.
/// Dropping the returned watcher closes the internal channel, causing the
/// background thread to exit naturally (RAII cleanup — no thread leak).
pub fn start_watching(
    path: &str,
    app_handle: tauri::AppHandle,
) -> Result<RecommendedWatcher, FsError> {
    let path = path.to_string();
    let (tx, rx) = mpsc::channel::<notify::Result<Event>>();

    let mut watcher: RecommendedWatcher =
        Watcher::new(tx, watcher_config()).map_err(|e| FsError::WatchError(e.to_string()))?;

    watcher
        .watch(Path::new(&path), RecursiveMode::Recursive)
        .map_err(|e| FsError::WatchError(e.to_string()))?;

    // Spawn a thread to receive file system events and emit to frontend.
    // The watcher is NOT moved here; it is returned to the caller who stores it
    // in managed state. When the managed state drops the watcher, the internal
    // tx is dropped, rx becomes disconnected, and this thread exits on its own.
    std::thread::spawn(move || {
        for result in rx {
            for (event, payload) in outgoing_for(result, &path) {
                let _ = app_handle.emit(event, payload);
            }
        }
    });

    Ok(watcher)
}

/// The events one notify result becomes, for the watcher rooted at `root`.
///
/// issue 824: when the OS drops events — FSEvents `MustScanSubDirs`, an inotify queue overflow,
/// a Windows buffer overflow — notify sends `EventKind::Other` flagged `Rescan`, with no path on
/// Linux and Windows and possibly an ancestor of the watch (`/`) on macOS. It becomes ONE
/// `file:rescan` naming the watch root as `watch_dir` was given it (`rescan_payload`), and the
/// index recovers from it by rebuilding (`commands::index_cmd::rescan_index`). Before this, a
/// rescan notice reached `heard_for` only through its paths and was answered with nothing, so
/// the changes it stood for never reached the index. A notify error is logged; it used to be
/// dropped unseen.
fn outgoing_for(
    result: notify::Result<Event>,
    root: &str,
) -> Vec<(&'static str, serde_json::Value)> {
    let event = match result {
        Ok(event) => event,
        Err(e) => {
            log::warn!("watcher under {root}: {e}");
            return Vec::new();
        }
    };
    if event.need_rescan() {
        return vec![("file:rescan", rescan_payload(&event, root))];
    }
    let mut out = Vec::new();
    for event_path in &event.paths {
        let path_str = event_path.to_string_lossy().to_string();

        // Skip .tmp files (atomic write intermediates)
        if path_str.ends_with(".tmp") {
            continue;
        }

        // Skip internal directories to prevent event floods
        // (e.g., git operations can generate hundreds of .git/ events)
        if path_str.contains("/.git/")
            || path_str.contains("/.baram/")
            || path_str.contains("/node_modules/")
            || path_str.contains("/.next/")
            || path_str.contains("/__pycache__/")
        {
            continue;
        }

        for heard in heard_for(&event.kind, event_path) {
            out.push(match heard {
                Heard::Created { is_dir } => (
                    "file:created",
                    serde_json::json!({ "path": path_str, "isDir": is_dir }),
                ),
                Heard::Deleted => ("file:deleted", serde_json::json!({ "path": path_str })),
                Heard::Changed { mtime, origin } => (
                    "file:changed",
                    serde_json::json!({
                        "path": path_str,
                        "mtime": mtime,
                        "origin": origin.as_str(),
                    }),
                ),
            });
        }
    }
    out
}

/// issue 824: `file:rescan`'s payload for a rescan notice — the watch root, and the paths the
/// notice names, when they say where the loss was. `FSEvents.h` (macOS SDK) asks a client that
/// gets `MustScanSubDirs` to rescan the directory the event names and all its children: events
/// may have been coalesced there (its example: events in `/Users/jsmith/Music` and
/// `/Users/jsmith/Pictures` sent as one at `/Users/jsmith`). `rescan_index` then rebuilds only
/// the indexes such a path can reach, and a `.git/` folder reaches none. `paths` is left out —
/// the whole root is read again — when the notice names none (inotify, Windows), or when it
/// says events were dropped: with the `UserDropped` or `KernelDropped` flag `FSEvents.h` asks
/// for a full scan of every directory the stream monitors. notify spells those two as an `info`
/// starting `rescan` (`rescan: user dropped`, `rescan: kernel dropped`); any other `info`
/// (FSEvents' `is: clone`) leaves the paths in.
fn rescan_payload(event: &Event, root: &str) -> serde_json::Value {
    let dropped = event.info().is_some_and(|info| info.starts_with("rescan"));
    if dropped || event.paths.is_empty() {
        return serde_json::json!({ "root": root });
    }
    let paths: Vec<String> = event
        .paths
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    serde_json::json!({ "root": root, "paths": paths })
}

/// What the frontend hears about one path of one watcher event.
#[derive(Debug, PartialEq, Eq)]
enum Heard {
    Created { is_dir: bool },
    Deleted,
    Changed { mtime: u64, origin: Origin },
}

/// §313 Who made a content change — `file:changed`'s `origin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Origin {
    App,
    External,
}

impl Origin {
    fn as_str(self) -> &'static str {
        match self {
            Origin::App => "app",
            Origin::External => "external",
        }
    }
}

fn heard_for(kind: &EventKind, path: &Path) -> Vec<Heard> {
    match kind {
        EventKind::Create(_) => vec![Heard::Created {
            is_dir: path.is_dir(),
        }],
        // §3.6 rename. 그 이름에 이제 파일이 있으면 그 파일의 글이 바뀐 것일 수 있다 — 임시 파일을 대상
        // 위로 rename 하는 저장(앱의 `write_file`, `sed -i`, Python `os.replace`)은 macOS 에서 대상에
        // `Modify(Name)` 만 내고 `Modify(Data)` 는 내지 않는다. 몇 초 안에 제자리 쓰기가 있었던 파일만
        // 그 쓰기의 플래그가 남아 `Modify(Data)` 가 함께 온다(2026-11-29 실측, #1031). 생긴 것으로만
        // 알리면 그 파일을 연 탭은 듣지 못하고 다음 자동 저장이 바깥 글을 덮는다. 앱의 이동만은 글이
        // 그대로라 빼고(`content_change`), 탭은 프런트가 직접 옮긴다.
        EventKind::Modify(ModifyKind::Name(_)) => {
            if !path.exists() {
                return vec![Heard::Deleted];
            }
            if path.is_dir() {
                return vec![Heard::Created { is_dir: true }];
            }
            let mut heard = vec![Heard::Created { is_dir: false }];
            heard.extend(content_change(path));
            heard
        }
        EventKind::Modify(_) => content_change(path).into_iter().collect(),
        EventKind::Remove(_) => vec![Heard::Deleted],
        _ => vec![],
    }
}

/// §313 그 파일의 글이 바뀐 것을 누가 했는가. 프론트엔드는 `origin` 으로 "외부 변경"과 "우리가 방금
/// 한 일"을 가른다 — 토스트를 띄울지, 실행 취소 스택을 버릴지가 여기서 갈린다. 앱이 옮긴 파일은
/// 바뀐 것이 없다 — 앞선 쓰기의 플래그가 남아 `Modify(Data)` 가 함께 와도 그렇다.
fn content_change(path: &Path) -> Option<Heard> {
    // §Phase2: include mtime so frontend can detect external changes
    let mtime = mtime_ms(path);
    let origin = match record_of(path, mtime) {
        Some(AppWriteKind::Moved) => return None,
        Some(AppWriteKind::Wrote) => Origin::App,
        None => Origin::External,
    };
    Some(Heard::Changed { mtime, origin })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// §275.4 B.1 — `src/ipc/fs.ts`'s `isFileNotFoundError` parses a rejection
    /// string by `startsWith`-matching this exact prefix (its own
    /// `READ_FILE_NOT_FOUND_PREFIX` constant). The two sides are coupled only
    /// through this string, with nothing enforcing it at compile time — a
    /// rewording here makes `isFileNotFoundError` return false for a genuine
    /// not-found, which sends `appendHighlightBlock`
    /// (`pdf-highlight-store.ts`) down its `throw e` branch instead of
    /// treating a missing companion note as "safe to create", breaking every
    /// first highlight on every PDF. Pin the prefix so a wording change here
    /// is caught here, not by that call failing silently in the app.
    #[test]
    fn not_found_display_prefix_is_what_the_frontend_parses() {
        assert!(FsError::NotFound("x".into())
            .to_string()
            .starts_with("파일을 찾을 수 없습니다:"));
    }

    /// §4.3 Same coupling as the prefix above: `createFile` (`src/ipc/fs.ts`) turns a
    /// rejection starting with this into `FileExistsError`, and the file tree's "New file"
    /// tells the user the name is taken. Reworded, the refusal reaches the user as a
    /// generic failure and only the log says why.
    #[test]
    fn already_exists_display_prefix_is_what_the_frontend_parses() {
        assert!(FsError::AlreadyExists("x".into())
            .to_string()
            .starts_with("ALREADY_EXISTS:"));
    }

    /// §4.3 `create_file` makes a new file, and records it as the app's own write the way
    /// `write_file` does — otherwise the watcher's echo of the creation reads as an
    /// external change to the tab the file tree just opened on it.
    #[tokio::test]
    async fn create_file_creates_a_new_file_and_records_the_write() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("new.md");
        create_file(p.to_str().unwrap(), "# new\n").await.unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "# new\n");
        assert!(is_app_write(&p, mtime_ms(&p)));
    }

    /// §4.3 …and never replaces one. The file tree's "New file" used `write_file`, which
    /// emptied an existing file of the same name.
    #[tokio::test]
    async fn create_file_refuses_a_taken_path_and_leaves_it_alone() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("taken.md");
        std::fs::write(&p, "keep me\n").unwrap();
        let err = create_file(p.to_str().unwrap(), "").await.unwrap_err();
        assert!(matches!(err, FsError::AlreadyExists(_)), "got: {err}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "keep me\n");
    }

    /// Anything at the path counts — a directory too, not only a file. Unix only, because
    /// that is where it has run: no workflow runs `cargo test` on Windows (the release
    /// build does not test), and what `CREATE_NEW` reports there for a directory was not
    /// checked. The open fails either way, so nothing is
    /// written — only which variant the caller sees is unverified.
    #[cfg(unix)]
    #[tokio::test]
    async fn create_file_refuses_a_directory_at_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("folder.md");
        std::fs::create_dir(&p).unwrap();
        let err = create_file(p.to_str().unwrap(), "").await.unwrap_err();
        assert!(matches!(err, FsError::AlreadyExists(_)), "got: {err}");
        assert!(p.is_dir());
    }

    /// The reason the check is the OS's and not the file tree's: on a volume that compares
    /// names case-insensitively (macOS and Windows by default) `readme.md` IS `README.md`.
    /// Skipped where the volume is case-sensitive — there the two names are two files and
    /// creating the second is correct, which is exactly what a name comparison in the
    /// frontend could not tell apart.
    #[tokio::test]
    async fn create_file_refuses_a_case_variant_where_the_volume_ignores_case() {
        let dir = tempfile::tempdir().unwrap();
        let upper = dir.path().join("README.md");
        std::fs::write(&upper, "keep me\n").unwrap();
        let lower = dir.path().join("readme.md");
        if !lower.exists() {
            return;
        }
        let err = create_file(lower.to_str().unwrap(), "").await.unwrap_err();
        assert!(matches!(err, FsError::AlreadyExists(_)), "got: {err}");
        assert_eq!(std::fs::read_to_string(&upper).unwrap(), "keep me\n");
    }

    #[test]
    fn validate_path_rejects_null_byte() {
        assert!(validate_path("/tmp/a\0b.md").is_err());
    }

    #[test]
    fn validate_path_rejects_relative() {
        assert!(validate_path("notes/file.md").is_err());
        assert!(validate_path("./file.md").is_err());
    }

    /// `/vault{rest}` made absolute on the platform running the test. A driveless `/vault/…`
    /// is not absolute on Windows, so `validate_path` would refuse it at the absolute check and
    /// never reach the one under test.
    fn absolute(rest: &str) -> String {
        if cfg!(windows) {
            format!(r"C:\vault{}", rest.replace('/', r"\"))
        } else {
            format!("/vault{rest}")
        }
    }

    // §backlog #7 — defense-in-depth: reject `..` traversal segments.
    #[test]
    fn validate_path_rejects_traversal() {
        for path in ["/../etc/passwd", "/notes/../../etc", "/.."] {
            let err = validate_path(&absolute(path)).unwrap_err().to_string();
            // The traversal check itself, not the absolute check before it.
            assert!(
                err.contains("Path traversal is not allowed"),
                "{path}: {err}"
            );
        }
    }

    #[test]
    fn validate_path_accepts_clean_absolute() {
        assert!(validate_path(&absolute("/notes/file.md")).is_ok());
        // A filename that merely contains dots (not a `..` segment) is fine.
        assert!(validate_path(&absolute("/a..b.md")).is_ok());
    }

    /// delete_file은 영구 삭제가 아니라 휴지통 이동이어야 한다.
    /// CI 컨테이너 등 휴지통 백엔드가 없는 환경에서는 TrashError로 조기 반환(스킵).
    #[tokio::test]
    async fn delete_file_moves_entry_out_of_place() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("trash-me.md");
        std::fs::write(&file, "bye").unwrap();
        let res = delete_file(file.to_str().unwrap()).await;
        if let Err(FsError::TrashError(_)) = res {
            return; // trash 백엔드 없는 환경 — 스킵
        }
        res.unwrap();
        assert!(!file.exists());
    }

    #[tokio::test]
    async fn delete_dir_moves_entry_out_of_place() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("subdir");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("inner.md"), "x").unwrap();
        let res = delete_dir(sub.to_str().unwrap()).await;
        if let Err(FsError::TrashError(_)) = res {
            return;
        }
        res.unwrap();
        assert!(!sub.exists());
    }
    /// §53 must DEGRADE, not crash, now that only deflate is compiled.
    ///
    /// Dropping `zip`'s default features removed the LZMA, PPMd, zstd, xz, bzip2 and AES
    /// decoders from the binary (#261 — the LZMA one allocates from a number in the archive
    /// before any byte is produced, and a failed alloc aborts the process). This importer is
    /// the user-facing consequence: a Notion export is Deflated, but somebody will eventually
    /// hand it an archive that is not, and the outcome has to be a readable error rather than
    /// a panic or a hang.
    #[tokio::test]
    async fn extract_zip_reports_a_codec_it_no_longer_compiles() {
        // Deflated on the wire, then the method field rewritten to 14 (LZMA) in both the
        // local and central headers — a codec this build has no decoder for.
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::<u8>::new());
        {
            let mut writer = zip::write::ZipWriter::new(&mut buf);
            writer
                .start_file("note.md", zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"# hello").unwrap();
            writer.finish().unwrap();
        }
        let mut data = buf.into_inner();
        let mut patched = 0;
        for i in 0..data.len().saturating_sub(4) {
            let offset = match &data[i..i + 4] {
                b"PK\x03\x04" => 8,
                b"PK\x01\x02" => 10,
                _ => continue,
            };
            data[i + offset..i + offset + 2].copy_from_slice(&14u16.to_le_bytes());
            patched += 1;
        }
        assert_eq!(
            patched, 2,
            "both headers must be patched, or this proves nothing"
        );

        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("export.zip");
        std::fs::write(&archive, &data).unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let err = extract_zip(archive.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("a codec we do not compile must not silently succeed");

        // An error the user can read, and nothing half-written left behind.
        assert!(!err.to_string().is_empty());
        assert!(
            std::fs::read_dir(&out).unwrap().next().is_none(),
            "nothing should have been extracted"
        );
    }

    /// §387 A walk fails as a whole on the first directory it cannot list; the error
    /// has to say which one. Unix only: the fixture is a permission bit. A directory that is
    /// gone when the walk reads it is skipped instead (the test below); this one also fails if
    /// that skip widens to every error.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_walk_that_fails_names_the_directory_it_could_not_read() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::TempDir::new().unwrap();
        let locked = dir.path().join("notes").join("locked");
        std::fs::create_dir_all(&locked).unwrap();
        std::fs::write(dir.path().join("notes").join("a.md"), "x").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Running as a user the permission bits do not bind (root): nothing to test.
        if std::fs::read_dir(&locked).is_ok() {
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            eprintln!("skipped: this user can read a 000 directory");
            return;
        }

        let mut files = Vec::new();
        let md = collect_md_files(dir.path(), &mut files).await;
        let mut files = Vec::new();
        let all = collect_all_files(dir.path(), &mut files).await;
        // Restored before any assertion, so a failure still lets the temp dir be removed.
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();

        for (walker, result) in [("collect_md_files", md), ("collect_all_files", all)] {
            match result {
                Err(FsError::ReadDir { path, .. }) => assert_eq!(path, locked, "{walker}"),
                other => panic!("{walker}: expected ReadDir for {locked:?}, got {other:?}"),
            }
        }
    }

    /// issue 824: a folder that goes away between its parent's listing and its own read — a
    /// `git checkout` deleting it, or putting a file where it was — is walked as an empty one,
    /// and the walk goes on. Fails if either walker stops skipping a gone folder (the walk
    /// fails with `ReadDir`), or if `NotADirectory` is not taken as gone (the `replaced` row).
    /// The file put in the folder's place is not collected: the parent listed a directory there.
    /// That is accepted, not wanted — the watcher's event for the new file brings it in.
    #[tokio::test]
    async fn a_folder_gone_before_the_walk_reads_it_is_walked_as_empty() {
        fn take_away(dir: &Path) {
            let name = dir.file_name().and_then(|n| n.to_str());
            if matches!(name, Some("removed" | "replaced")) {
                std::fs::remove_dir_all(dir).unwrap();
            }
            if name == Some("replaced") {
                std::fs::write(dir, "a file now").unwrap();
            }
        }
        /// Takes the hook off even when an assertion below fails.
        struct Unhook;
        impl Drop for Unhook {
            fn drop(&mut self) {
                BEFORE_ENTERING.with(|hook| hook.set(None));
            }
        }
        BEFORE_ENTERING.with(|hook| hook.set(Some(take_away)));
        let _unhook = Unhook;
        for gone in ["removed", "replaced"] {
            let dir = tempfile::TempDir::new().unwrap();
            std::fs::create_dir_all(dir.path().join(gone).join("deep")).unwrap();
            std::fs::write(dir.path().join(gone).join("lost.md"), "x").unwrap();
            std::fs::create_dir_all(dir.path().join("other")).unwrap();
            std::fs::write(dir.path().join("other").join("b.md"), "x").unwrap();
            std::fs::write(dir.path().join("a.md"), "x").unwrap();
            let expected = vec![
                dir.path().join("a.md"),
                dir.path().join("other").join("b.md"),
            ];

            let mut md = Vec::new();
            let md_walk = collect_md_files(dir.path(), &mut md).await;
            // The hook took the folder away; a second walker would find no folder to enter.
            assert!(!dir.path().join(gone).is_dir(), "{gone}: the hook ran");
            std::fs::remove_file(dir.path().join(gone)).ok();
            std::fs::create_dir_all(dir.path().join(gone)).unwrap();
            let mut all = Vec::new();
            let all_walk = collect_all_files(dir.path(), &mut all).await;
            assert!(
                !dir.path().join(gone).is_dir(),
                "{gone}: the hook ran again"
            );

            for (walker, walk, mut files) in [
                ("collect_md_files", md_walk, md),
                ("collect_all_files", all_walk, all),
            ] {
                assert!(walk.is_ok(), "{gone} {walker}: {walk:?}");
                files.sort();
                assert_eq!(files, expected, "{gone} {walker}");
            }
        }
    }
}

/// §D6 zip bomb 방어 — `plugin::extract_zip_bounded`(§69)가 이미 갖췄던 여섯 방어 중
/// `extract_zip`에는 없었던 나머지를 `crate::fs::archive`를 통해 채웠는지 검증한다.
///
/// 값을 축소해 주입할 파라미터가 없으므로(§53 IPC 표면은 경로 문자열 두 개뿐, `EXTRACT_BOUNDS`는
/// 상수) 실제 운영 한계 그대로 검사한다 — plugin의 `refuses_a_real_bomb_through_the_production_bounds`
/// 와 같은 방식: entry 수는 정확히 한계 + 1개의 빈 엔트리로, ratio는 2 MiB 제로가 수 킬로바이트로
/// 압축되는 모양으로 값싸게 트리거한다.
#[cfg(test)]
mod extract_zip_bomb_tests {
    use super::*;

    fn zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::<u8>::new());
        {
            let mut writer = zip::write::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (name, body) in entries {
                writer.start_file(*name, opts).unwrap();
                writer.write_all(body).unwrap();
            }
            writer.finish().unwrap();
        }
        buf.into_inner()
    }

    fn write_zip(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    /// 이전에는 이 검사 자체가 없었다 — `probe_entry_count_currently_unbounded`(임시 검증,
    /// 이 커밋에서 이미 제거됨)로 지금 이 한계가 없으면 10,001개짜리 아카이브가 그대로
    /// 성공한다는 것을 먼저 확인한 뒤에 이 한계를 추가했다.
    #[tokio::test]
    async fn refuses_more_entries_than_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let names: Vec<String> = (0..=EXTRACT_BOUNDS.max_entries)
            .map(|i| format!("f{i}"))
            .collect();
        let entries: Vec<(&str, &[u8])> =
            names.iter().map(|n| (n.as_str(), b"" as &[u8])).collect();
        let zip_path = write_zip(dir.path(), "bomb-entries.zip", &zip_bytes(&entries));
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("an archive declaring more entries than the limit must be refused");

        assert!(
            err.to_string()
                .contains(&format!("over the {} limit", EXTRACT_BOUNDS.max_entries)),
            "{err}"
        );
        assert!(
            std::fs::read_dir(&out).unwrap().next().is_none(),
            "the entry-count check must run before any entry is touched"
        );
    }

    /// The canonical zip-bomb shape — `plugin::a_bomb_is_refused_before_it_can_fill_the_disk`
    /// pins the same property for the plugin installer.
    #[tokio::test]
    async fn refuses_a_high_ratio_archive() {
        let dir = tempfile::tempdir().unwrap();
        let bomb_body = vec![0u8; 2 * 1024 * 1024];
        let bytes = zip_bytes(&[("bomb.bin", &bomb_body)]);
        assert!(
            bytes.len() < 64 * 1024,
            "fixture must actually be a bomb: {} bytes on the wire",
            bytes.len()
        );
        let zip_path = write_zip(dir.path(), "bomb-ratio.zip", &bytes);
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("a high compression-ratio entry must be refused");

        assert!(err.to_string().contains("bytes allowed for its"), "{err}");
        // §D6 MAJOR fix — every entry now extracts into a staged `TempDir` and is only
        // moved into `output_dir` once the whole archive has passed every bound, so a
        // refusal must leave `output_dir` with nothing at all: not the `cap + 1` bytes the
        // bounded read let through, not the staging directory that briefly held them
        // (dropped on the way out). Before that fix this only asserted `written <
        // bomb_body.len()`, which a decoder writing almost the entire bomb would still pass.
        assert!(
            std::fs::read_dir(&out).unwrap().next().is_none(),
            "a refused archive must leave output_dir exactly as it was"
        );
    }

    /// The control — every refusal above only means something if ordinary Notion exports
    /// still extract untouched.
    #[tokio::test]
    async fn extracts_a_normal_archive_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = zip_bytes(&[("note.md", b"# hello"), ("sub/child.md", b"world")]);
        let zip_path = write_zip(dir.path(), "normal.zip", &bytes);
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let paths = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect("an ordinary archive within every bound must extract");

        assert_eq!(paths.len(), 2);
        assert_eq!(
            std::fs::read_to_string(out.join("note.md")).unwrap(),
            "# hello"
        );
        assert_eq!(
            std::fs::read_to_string(out.join("sub/child.md")).unwrap(),
            "world"
        );
    }

    /// Clears general-purpose bit 11 (the UTF-8 "language encoding" flag) in every local
    /// and central header — the shape of an archive whose zipper wrote UTF-8 names without
    /// declaring them. Asserts the writer had set the flag on each header, so the clear is
    /// never a no-op that leaves the fixture flagged, and that neither header carries an
    /// extra field, so no Unicode Path field (0x7075) can supply the name instead.
    fn without_utf8_flag(mut bytes: Vec<u8>) -> Vec<u8> {
        const UTF8_FLAG_HIGH_BYTE: u8 = 0x08; // bit 11 of the little-endian u16
                                              // (signature, offset of the flag's high byte, offset of the extra-field length)
        let headers: [(&[u8; 4], usize, usize); 2] =
            [(b"PK\x03\x04", 7, 28), (b"PK\x01\x02", 9, 30)];
        for (signature, high_flag_byte, extra_len) in headers {
            let starts: Vec<usize> = bytes
                .windows(4)
                .enumerate()
                .filter(|(_, w)| w == signature)
                .map(|(i, _)| i)
                .collect();
            assert_eq!(starts.len(), 1, "one entry, one {signature:?} header");
            let extra = starts[0] + extra_len;
            assert_eq!(
                &bytes[extra..extra + 2],
                &[0, 0],
                "{signature:?} has no extra field"
            );
            let at = starts[0] + high_flag_byte;
            assert_ne!(
                bytes[at] & UTF8_FLAG_HIGH_BYTE,
                0,
                "writer set the UTF-8 flag"
            );
            bytes[at] &= !UTF8_FLAG_HIGH_BYTE;
        }
        bytes
    }

    /// An entry whose name is UTF-8 but whose UTF-8 flag is unset extracts under its real
    /// name. zip 9 decodes a name as UTF-8 whenever its bytes are valid UTF-8 and falls
    /// back to CP437 only otherwise. zip 8.6 read an unflagged name as CP437 unless a
    /// Unicode Path extra field supplied it, and this fixture has none, so this archive
    /// extracted to `δà╕φè╕/φò£Ω╕Ç.md` (measured on 8.6.0 against these same bytes).
    #[tokio::test]
    async fn extracts_a_utf8_name_the_archive_did_not_flag_as_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = without_utf8_flag(zip_bytes(&[("노트/한글.md", b"# hello")]));
        let zip_path = write_zip(dir.path(), "unflagged.zip", &bytes);
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let paths = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect("an unflagged UTF-8 name must extract");

        assert_eq!(paths.len(), 1, "{paths:?}");
        assert!(Path::new(&paths[0]).ends_with("노트/한글.md"), "{paths:?}");
        assert_eq!(
            std::fs::read_to_string(out.join("노트/한글.md")).unwrap(),
            "# hello"
        );
    }

    /// Regression — the bomb bounds must not have loosened the pre-existing Zip Slip check
    /// (`normalized.starts_with(&canonical_output)` above), which predates this change and
    /// runs before any of the new bounds are even reached.
    #[tokio::test]
    async fn refuses_a_path_that_escapes_the_output_dir() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = zip_bytes(&[("../escape.txt", b"pwned")]);
        let zip_path = write_zip(dir.path(), "slip.zip", &bytes);
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("an entry that escapes the output dir must still be refused");

        assert!(
            err.to_string().contains("escapes output directory"),
            "{err}"
        );
        assert!(!dir.path().join("escape.txt").exists());
    }

    /// §D6 security review, BLOCKER — an absolute entry name must never land outside
    /// `output_dir`. `zip::ZipEntry::enclosed_name()` (used below in place of the old manual
    /// lexical loop) does not error on an absolute name; it re-roots it as a relative path
    /// (`/tmp/owned` → `tmp/owned`), which is the crate's documented-safe behaviour and the
    /// same one `plugin::extract_zip_bounded` already relies on. So the assertion that
    /// matters is CONTAINMENT, not refusal: regardless of whether the call succeeds, the
    /// absolute target must not have been touched.
    ///
    /// Before this fix, `probe_absolute_entry_writes_outside_output_dir` (removed once this
    /// landed) reproduced the escape against the unpatched code: the entry's absolute name
    /// replaced `output_dir` in `Path::join` outright, and the old lexical check's `_ => {}`
    /// arm ignored the leading `RootDir` component, so the file was written straight to the
    /// absolute path with `Ok(..)` returned.
    #[tokio::test]
    async fn refuses_to_let_an_absolute_entry_escape_output_dir() {
        let dir = tempfile::tempdir().unwrap();
        let victim = dir.path().join("victim");
        std::fs::create_dir_all(&victim).unwrap();
        let victim_target = victim.join("owned.txt");

        let absolute_name = victim_target.to_str().unwrap().to_string();
        let bytes = zip_bytes(&[(absolute_name.as_str(), b"pwned")]);
        let zip_path = write_zip(dir.path(), "absolute.zip", &bytes);

        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();

        let _ = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap()).await;

        assert!(
            !victim_target.exists(),
            "an absolute entry name must never write outside output_dir"
        );
    }

    /// §D6 security review, BLOCKER — a symlink an attacker (or an earlier, unrelated
    /// operation) left inside `output_dir` before this extraction runs must not be followed.
    /// Every entry stages into a FRESH `TempDir` first, so the symlink is never on the path
    /// anything writes to until the final commit — which is exactly where this is checked,
    /// in `commit_staged_extraction`'s `reject_symlink_ancestors`.
    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_to_extract_through_an_existing_symlink_directory() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();
        // A directory OUTSIDE `out` that `out/sub` will point at.
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, out.join("sub")).unwrap();

        let bytes = zip_bytes(&[("sub/pwned.txt", b"pwned")]);
        let zip_path = write_zip(dir.path(), "symlink-escape.zip", &bytes);

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("writing beneath an existing symlink directory must be refused");

        assert!(err.to_string().contains("existing symlink"), "{err}");
        assert!(
            !elsewhere.join("pwned.txt").exists(),
            "the entry must not have been written through the symlink"
        );
        assert!(
            std::fs::symlink_metadata(out.join("sub"))
                .unwrap()
                .file_type()
                .is_symlink(),
            "the pre-existing symlink itself must be left alone, not replaced"
        );
    }

    /// §D6 security review, MAJOR — a refused archive must leave what was already at
    /// `output_dir` untouched. Before staging, `File::create` opened (and so truncated) the
    /// FINAL destination before the per-entry bound was even checked, so a bomb entry
    /// sharing a name with an existing vault file overwrote it with `cap + 1` attacker bytes
    /// and left it that way even though the call returned `Err`.
    #[tokio::test]
    async fn refusal_leaves_an_existing_file_at_the_same_name_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("bomb.bin"), b"the user's actual file").unwrap();

        let bomb_body = vec![0u8; 2 * 1024 * 1024];
        let bytes = zip_bytes(&[("bomb.bin", &bomb_body)]);
        let zip_path = write_zip(dir.path(), "bomb-overwrite.zip", &bytes);

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("a bomb sharing a name with an existing file must still be refused");
        assert!(err.to_string().contains("bytes allowed for its"), "{err}");

        assert_eq!(
            std::fs::read_to_string(out.join("bomb.bin")).unwrap(),
            "the user's actual file",
            "a refused archive must not have touched the file it tried to overwrite"
        );
        let residue: Vec<_> = std::fs::read_dir(&out).unwrap().collect();
        assert_eq!(
            residue.len(),
            1,
            "no partial extraction residue may remain alongside it: {residue:?}"
        );
    }

    /// §D6 follow-up, MAJOR — `commit_staged_extraction` used to walk the staged tree and
    /// `rename` each entry into place as it went, so a later entry's rejection (here: a
    /// symlink `output_dir` already has at `sub`) could be discovered only after an earlier,
    /// wholly unrelated entry (`alpha.md`) had already been renamed in. The call still
    /// returned `Err`, but `output_dir` was left partially rewritten — contradicting every
    /// other test in this module, which all assume a refusal leaves `output_dir` untouched.
    /// Reproduced directly against the unpatched single-pass `commit_staged_extraction` before
    /// this fix: the rename for `alpha.md` had already landed in `output_dir` by the time the
    /// walk reached `sub/pwned.txt` and errored out. Both walks now sort entries by file
    /// name, so `alpha.md` deterministically precedes `sub` — this pin no longer depends on
    /// whatever order the filesystem happens to return `read_dir` entries in, and would catch
    /// a regression to the single-pass walk on any platform.
    ///
    /// The fix splits the function into a read-only PREFLIGHT pass that walks the whole staged
    /// tree and rejects every predictable failure — including this one — before COMMIT renames
    /// a single thing, so this now holds regardless of which order the filesystem happens to
    /// return entries in.
    #[cfg(unix)]
    #[tokio::test]
    async fn refusal_partway_through_leaves_earlier_entries_uncommitted() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, out.join("sub")).unwrap();

        let bytes = zip_bytes(&[("alpha.md", b"hello A"), ("sub/pwned.txt", b"pwned")]);
        let zip_path = write_zip(dir.path(), "partial-reflection.zip", &bytes);

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("the symlink ancestor must still refuse the whole archive");
        assert!(err.to_string().contains("existing symlink"), "{err}");

        assert!(
            !out.join("alpha.md").exists(),
            "a normal entry earlier in the walk must not have been committed \
             once a later entry in the same archive was refused"
        );
        assert!(
            !elsewhere.join("pwned.txt").exists(),
            "the rejected entry itself must not have been written through the symlink"
        );
        assert!(
            std::fs::symlink_metadata(out.join("sub"))
                .unwrap()
                .file_type()
                .is_symlink(),
            "the pre-existing symlink itself must be left alone, not replaced"
        );
        let residue: Vec<_> = std::fs::read_dir(&out).unwrap().collect();
        assert_eq!(
            residue.len(),
            1,
            "output_dir must have nothing beyond what was already there: {residue:?}"
        );
    }

    /// PREFLIGHT's second rejection: a staged entry and an existing entry at the same path
    /// disagree on file vs. directory. Before PREFLIGHT existed, this surfaced only when
    /// `commit_staged_extraction`'s single pass reached that entry and `fs::rename`/
    /// `create_dir_all` failed on it directly — after any earlier siblings had already moved.
    #[tokio::test]
    async fn refuses_a_staged_file_over_an_existing_directory_of_the_same_name() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir_all(out.join("x")).unwrap();
        std::fs::write(out.join("x/keep.txt"), "already here").unwrap();

        let bytes = zip_bytes(&[("x", b"pwned")]);
        let zip_path = write_zip(dir.path(), "kind-conflict.zip", &bytes);

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("a staged file must not silently replace an existing directory");
        assert!(err.to_string().contains("different kind"), "{err}");

        assert!(
            out.join("x").is_dir(),
            "the existing directory must survive the refusal"
        );
        assert_eq!(
            std::fs::read_to_string(out.join("x/keep.txt")).unwrap(),
            "already here",
            "content inside the existing directory must be untouched"
        );
    }

    /// The mirror rejection: a staged DIRECTORY over an existing FILE. `create_dir_all`
    /// through the existing file would otherwise fail mid-COMMIT as a plain I/O error.
    #[tokio::test]
    async fn refuses_a_staged_directory_over_an_existing_file_of_the_same_name() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("y"), "a plain file").unwrap();

        let bytes = zip_bytes(&[("y/inner.txt", b"nested")]);
        let zip_path = write_zip(dir.path(), "kind-conflict-dir.zip", &bytes);

        let err = extract_zip(zip_path.to_str().unwrap(), out.to_str().unwrap())
            .await
            .expect_err("a staged directory must not silently replace an existing file");
        assert!(err.to_string().contains("different kind"), "{err}");

        assert_eq!(
            std::fs::read_to_string(out.join("y")).unwrap(),
            "a plain file",
            "the existing file must survive the refusal"
        );
    }
}

#[cfg(all(test, unix))]
mod permission_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::TempDir;

    #[tokio::test]
    async fn list_dir_maps_permission_denied_to_sentinel() {
        let tmp = TempDir::new().unwrap();
        let dir = tmp.path().join("locked");
        std::fs::create_dir(&dir).unwrap();
        // Remove all permissions so read_dir fails with EACCES (mirrors macOS TCC EPERM,
        // both map to std::io::ErrorKind::PermissionDenied).
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o000)).unwrap();

        let result = list_dir(dir.to_str().unwrap(), false).await;

        // Restore permissions so TempDir cleanup succeeds.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        let err = result.expect_err("read of a 0o000 dir must fail");
        assert!(
            matches!(err, FsError::PermissionDenied(_)),
            "expected PermissionDenied, got {err:?}"
        );
        assert_eq!(
            err.to_string(),
            format!("PERMISSION_DENIED:{}", dir.to_str().unwrap())
        );
    }
}

/// §313 앱 자신의 쓰기와 남의 쓰기를 가르는 판정의 시험대.
#[cfg(test)]
mod app_write_tests {
    use super::*;
    use tempfile::TempDir;

    /// mtime이 실제로 바뀔 때까지 앱 밖에서 다시 쓴다. 파일시스템의 mtime 해상도가
    /// 거칠어도(HFS+는 1초) 결정적으로 끝나도록 한 번씩 기다리며 재시도한다.
    fn foreign_write_until_mtime_changes(path: &Path, was: u64) -> u64 {
        for _ in 0..120 {
            std::fs::write(path, "외부 편집기가 쓴 내용\n").unwrap();
            let now = mtime_ms(path);
            if now != was {
                return now;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("mtime이 바뀌지 않았다 — 파일시스템 해상도를 확인할 것");
    }

    #[tokio::test]
    async fn a_write_through_write_file_is_recognised_as_the_apps_own() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "- [ ] 할 일\n")
            .await
            .unwrap();

        let mtime = mtime_ms(&p);
        assert!(mtime > 0, "쓰기 직후 mtime을 읽을 수 있어야 한다");
        assert!(
            is_app_write(&p, mtime),
            "write_file이 만든 mtime은 앱 자신의 쓰기로 판정돼야 한다"
        );
    }

    #[tokio::test]
    async fn an_edit_by_another_program_is_not_the_apps_own() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "- [ ] 할 일\n")
            .await
            .unwrap();
        let ours = mtime_ms(&p);

        let theirs = foreign_write_until_mtime_changes(&p, ours);

        assert!(
            !is_app_write(&p, theirs),
            "앱을 거치지 않은 쓰기는 외부 변경으로 남아야 한다 — 여기서 참이 되면 \
             외부 편집을 화면에 반영하는 경로 전체가 죽는다"
        );
    }

    #[tokio::test]
    async fn a_file_the_app_never_wrote_is_not_the_apps_own() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("stranger.md");
        std::fs::write(&p, "남이 만든 파일\n").unwrap();

        assert!(!is_app_write(&p, mtime_ms(&p)));
    }

    #[tokio::test]
    async fn an_unreadable_mtime_is_never_the_apps_own() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "- [ ] 할 일\n")
            .await
            .unwrap();

        // 워처가 metadata를 못 읽으면 0을 싣는다. 0을 "일치"로 읽으면 mtime을 못
        // 읽는 모든 이벤트가 앱의 쓰기로 둔갑한다.
        assert!(!is_app_write(&p, 0));
    }

    /// 앱을 거쳐 mtime 이 바뀔 때까지 다시 쓴다 — `foreign_write_until_mtime_changes` 의 앱 쪽 짝.
    async fn app_write_until_mtime_changes(path: &Path, content: &str, was: u64) -> u64 {
        for _ in 0..120 {
            write_file(path.to_str().unwrap(), content).await.unwrap();
            let now = mtime_ms(path);
            if now != was {
                return now;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("mtime이 바뀌지 않았다 — 파일시스템 해상도를 확인할 것");
    }

    /// 창 안의 기록은 모두 믿는다 — 가장 최근 것만이 아니다.
    ///
    /// 기록은 rename **전에** 들어가고(`write_file`), 워처는 이벤트를 처리하는 때 디스크의 mtime 을
    /// 읽는다. 그래서 앞 쓰기의 이벤트를, 다음 쓰기가 기록을 남겼지만 아직 rename 하지 않은 사이에
    /// 처리할 수 있다 — 그때 디스크는 앞 쓰기의 mtime 이다. 경로마다 한 칸이면 다음 쓰기의 기록이
    /// 그 칸을 덮어 앞 쓰기의 이벤트가 외부 변경이 된다. 지나간 값을 복원하는 남의 쓰기를 막는 것은
    /// 창이다(`an_external_write_that_restores_our_mtime_is_not_the_apps_own`).
    #[tokio::test]
    async fn every_app_write_inside_the_window_still_matches() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "첫 번째\n").await.unwrap();
        let first = mtime_ms(&p);
        let second = app_write_until_mtime_changes(&p, "두 번째\n", first).await;

        assert!(is_app_write(&p, second));
        assert!(
            is_app_write(&p, first),
            "창 안의 앞 쓰기도 앱의 것이어야 한다 — 뒤 쓰기가 기록을 덮으면 앞 쓰기의 늦은 \
             이벤트가 외부 변경이 된다"
        );
    }

    /// 기록을 실제로 기다리지 않고 창 밖(또는 창 안의 특정 지점)으로 밀어 놓는다 — 그 경로의
    /// 기록 전부를. 프로덕션이 쓰는 바로 그 맵을 건드리므로, 기록의 모양이 바뀌면 여기도 같이 깨진다.
    ///
    /// 잠금을 놓은 뒤에 실패한다 — 잠금을 쥔 채 패닉하면 맵이 오염되어, 같은 시험 바이너리의 다른 시험이
    /// 엉뚱한 자리에서 줄줄이 실패한다.
    fn rewind_record(path: &Path, by: std::time::Duration) {
        let rewound = app_writes()
            .lock()
            .unwrap()
            .get_mut(&app_write_key(path))
            .map(|entries| {
                entries
                    .iter_mut()
                    .all(|entry| match entry.at.checked_sub(by) {
                        Some(at) => {
                            entry.at = at;
                            true
                        }
                        None => false,
                    })
            });
        match rewound {
            Some(true) => {}
            Some(false) => panic!("Instant를 되감을 수 없다 — 부팅 직후인가?"),
            None => panic!("방금 쓴 파일의 기록이 있어야 한다"),
        }
    }

    /// 이 경로의 열쇠 아래 기록이 하나라도 있는가 — 실패한 쓰기 · 이동이 기록을 남기지 않았음을 본다.
    fn any_record_under(path: &Path) -> bool {
        app_writes().lock().unwrap().contains_key(&entry_key(path))
    }

    // ── #1031 기록은 rename 전에 남고, 이동은 쓰기와 따로 기록된다 ──

    /// 워처는 rename 을 그것을 한 호출이 돌아오기 **전에** 들을 수 있다. 그래서 `write_file` 은 기록을
    /// rename 전에 — 아직 그 경로에 파일이 없을 수도 있을 때 — 남긴다. 그 열쇠가 rename 이 놓은 파일을
    /// 워처가 찾는 열쇠와 같아야 한다.
    #[tokio::test]
    async fn a_reservation_made_before_the_rename_vouches_for_the_file_it_puts_there() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("new.md");
        let tmp = d.path().join("new.md.x.tmp");
        std::fs::write(&tmp, "앱이 쓴 글\n").unwrap();
        let mtime = mtime_ms(&tmp);

        let reservation = reserve(&p, AppWriteKind::Wrote, mtime);
        assert_eq!(
            record_of(&p, mtime),
            Some(AppWriteKind::Wrote),
            "rename 전 — 워처가 rename 을 먼저 들어도 앱의 쓰기로 읽혀야 한다"
        );
        std::fs::rename(&tmp, &p).unwrap();
        if let Some(r) = reservation {
            r.keep();
        }

        assert_eq!(
            mtime_ms(&p),
            mtime,
            "이 시험의 전제 — rename 은 mtime 을 지닌다"
        );
        assert_eq!(record_of(&p, mtime), Some(AppWriteKind::Wrote));
    }

    /// 약속한 rename 이 일어나지 않으면 기록도 거둔다 — 남으면 1분 동안 그 mtime 에 대한 거짓 주장이다.
    /// 긍정 짝은 바로 위 시험이다(같은 예약이 `keep` 되면 남는다).
    #[tokio::test]
    async fn a_dropped_reservation_is_withdrawn() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("new.md");
        let tmp = d.path().join("new.md.x.tmp");
        std::fs::write(&tmp, "앱이 쓴 글\n").unwrap();
        let mtime = mtime_ms(&tmp);

        drop(reserve(&p, AppWriteKind::Wrote, mtime));

        assert_eq!(record_of(&p, mtime), None);
        assert!(!any_record_under(&p), "거둔 뒤 빈 칸도 남지 않는다");
    }

    /// `write_file` 의 rename 이 실패하면 예약이 남지 않는다. 디렉터리 위로는 파일을 rename 할 수
    /// 없다(POSIX `rename(2)` 의 `EISDIR` — Windows 는 확인하지 않아 unix 에서만 돈다).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_save_leaves_no_record() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("taken");
        std::fs::create_dir(&p).unwrap();
        std::fs::write(p.join("child.md"), "x\n").unwrap();

        assert!(write_file(p.to_str().unwrap(), "글\n").await.is_err());

        assert!(
            !any_record_under(&p),
            "rename 하지 못한 쓰기의 예약이 남았다"
        );
    }

    /// 이동은 같은 글이 새 이름으로 간 것이다. 워처는 그것을 임시 파일을 rename 하는 저장과 같은
    /// `Modify(Name)` 으로 듣는다 — 기록이 둘을 가른다.
    #[tokio::test]
    async fn an_app_move_is_recorded_as_a_move() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("a.md");
        let to = d.path().join("b.md");
        std::fs::write(&from, "옮길 글\n").unwrap();

        rename_file(from.to_str().unwrap(), to.to_str().unwrap())
            .await
            .unwrap();

        assert_eq!(record_of(&to, mtime_ms(&to)), Some(AppWriteKind::Moved));
    }

    /// `write_file` 의 기록은 rename 전에 있다 — 준비한 쓰기가 착지하기 전에 워처가 대상을 읽어도
    /// 앱의 쓰기다. 착지한 뒤에 처음 남기면 그 사이에 처리된 이벤트가 앱의 저장을 남의 변경으로 읽는다.
    #[tokio::test]
    async fn a_staged_write_is_the_apps_own_before_it_lands() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");

        let staged = StagedWrite::stage(p.to_str().unwrap(), "앱이 쓴 글\n")
            .await
            .unwrap();
        let mtime = staged.tmp_mtime;
        assert!(!p.exists(), "이 시험의 전제 — 아직 착지하지 않았다");
        assert_eq!(record_of(&p, mtime), Some(AppWriteKind::Wrote));

        staged.land().await.unwrap();
        assert_eq!(record_of(&p, mtime_ms(&p)), Some(AppWriteKind::Wrote));
    }

    /// `dir` 안에서 `folded` 와 ASCII 대소문자만 다른 항목 — 볼륨이 지킨 이름을 읽는다. 그런 항목이
    /// **하나**일 때만 돌려준다. 대소문자를 가리는 볼륨에서는 덮였어야 할 이름과 새 이름이 둘 다 남고, 첫
    /// 일치를 고르면 `read_dir` 순서에 따라 손대지 않은 옛 파일을 고른다(Linux CI 와 대소문자를 가리는 APFS
    /// 이미지에서 실패, #1031).
    fn stored_name_of(dir: &Path, folded: &str) -> Option<PathBuf> {
        let mut matching = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(folded))
            });
        let only = matching.next()?;
        matching.next().is_none().then_some(only)
    }

    /// 대소문자를 접고 있던 이름을 지키는 볼륨에서 `note.md` 로 `Note.md` 를 덮어쓰면 `Note.md` 가
    /// 남고(APFS 실측), 워처는 그 이름으로 온다. 볼륨이 그럴 때만 단언한다 — 대소문자를 가리는
    /// 볼륨에서는 `note.md` 가 따로 생겨 단언할 것이 없다. 아래 이동 시험도 같다.
    #[tokio::test]
    async fn a_write_under_another_case_is_the_apps_own_under_the_kept_name() {
        let d = TempDir::new().unwrap();
        std::fs::write(d.path().join("Note.md"), "원래 글\n").unwrap();

        write_file(d.path().join("note.md").to_str().unwrap(), "앱이 쓴 글\n")
            .await
            .unwrap();

        let kept = stored_name_of(d.path(), "note.md");
        if let Some(kept) = kept.filter(|k| k.file_name().unwrap() == "Note.md") {
            assert_eq!(record_of(&kept, mtime_ms(&kept)), Some(AppWriteKind::Wrote));
        }
    }

    #[tokio::test]
    async fn a_move_onto_another_case_is_a_move_under_the_kept_name() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("a.md");
        std::fs::write(d.path().join("Note.md"), "덮일 글\n").unwrap();
        std::fs::write(&from, "옮길 글\n").unwrap();

        rename_file(
            from.to_str().unwrap(),
            d.path().join("NOTE.md").to_str().unwrap(),
        )
        .await
        .unwrap();

        let kept = stored_name_of(d.path(), "note.md");
        if let Some(kept) = kept.filter(|k| k.file_name().unwrap() == "Note.md") {
            assert_eq!(record_of(&kept, mtime_ms(&kept)), Some(AppWriteKind::Moved));
        }
    }

    /// 앱이 옮긴 파일에 곧바로 쓰면(파일 rename 이 그 노트 자신의 링크를 고쳐 쓴다 — `rename/passes.rs`)
    /// 두 기록이 함께 있다. 이동의 이벤트를 쓰기가 rename 하기 전에 처리하든 뒤에 처리하든 앱의 것이다.
    ///
    /// 옮길 파일의 mtime 을 과거로 돌려 둔다. 갓 쓴 파일을 옮기고 곧바로 쓰면 그 쓰기가 같은 밀리초에 떨어질
    /// 수 있고, 그러면 쓰기의 기록이 이동과 같은 mtime 을 지녀 더 최근인 "씀" 이 이긴다(Linux CI 에서 실패,
    /// #1031). 그 판정은 옳다 — 그 mtime 의 글은 앱이 쓴 것이다. 이 시험이 보는 것은 두 기록이 함께 남는가다.
    #[tokio::test]
    async fn a_write_after_a_move_keeps_both_records() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("a.md");
        let to = d.path().join("b.md");
        std::fs::write(&from, "옮길 글\n").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&from)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(10))
            .unwrap();
        rename_file(from.to_str().unwrap(), to.to_str().unwrap())
            .await
            .unwrap();
        let moved = mtime_ms(&to);

        let wrote = app_write_until_mtime_changes(&to, "링크를 고친 글\n", moved).await;

        assert_eq!(record_of(&to, moved), Some(AppWriteKind::Moved));
        assert_eq!(record_of(&to, wrote), Some(AppWriteKind::Wrote));
    }

    /// 실패한 이동은 기록을 남기지 않는다 — 두 이름 어디에도. 디렉터리 위로는 파일을 rename 할 수
    /// 없다(POSIX `rename(2)` 의 `EISDIR`, unix 에서만 돈다).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_move_leaves_no_record() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("a.md");
        let to = d.path().join("taken");
        std::fs::write(&from, "옮길 글\n").unwrap();
        std::fs::create_dir(&to).unwrap();
        std::fs::write(to.join("child.md"), "x\n").unwrap();

        assert!(rename_file(from.to_str().unwrap(), to.to_str().unwrap())
            .await
            .is_err());

        assert!(!any_record_under(&to));
        assert!(!any_record_under(&from));
    }

    /// 쓰는 쪽은 프런트가 준 경로를, 워처는 FSEvents 가 준 정규 경로를 들고 온다(`/tmp` →
    /// `/private/tmp`). rename 전의 기록은 아직 없는 파일의 것이라 경로 전체를 정규화할 수 없다 —
    /// 폴더를 정규화해 둘을 같은 열쇠로 접어야 한다.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_reservation_through_a_symlinked_folder_is_found_under_the_real_one() {
        let d = TempDir::new().unwrap();
        let real = d.path().join("real");
        let link = d.path().join("link");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let tmp = real.join("new.md.x.tmp");
        std::fs::write(&tmp, "앱이 쓴 글\n").unwrap();
        let mtime = mtime_ms(&tmp);

        let _reservation = reserve(&link.join("new.md"), AppWriteKind::Wrote, mtime);

        assert_eq!(
            record_of(&real.join("new.md"), mtime),
            Some(AppWriteKind::Wrote)
        );
    }

    /// §313 mtime을 **복원하는** 외부 쓰기가 앱 자신의 쓰기로 둔갑하면 안 된다.
    ///
    /// 판정이 mtime 값 하나의 일치이므로 기록을 영원히 두면 그 값에 대한 영구 주장이
    /// 된다. `cp -p`·`rsync -t`·`tar -x`·Time Machine·되돌린 버전을 내려받는 동기화
    /// 클라이언트는 정확히 그 값에 착지할 수 있다. 여기서 참이 되면 남의 편집 위로
    /// `patchEditorContent`가 돌아 실행 취소 스택이 살아남고, Ctrl+Z 한 번이 화면을 남의
    /// 편집 **너머로** 되돌린 뒤 다음 저장이 그것을 파일에 쓴다 — 토스트도 없이 조용히.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_external_write_that_restores_our_mtime_is_not_the_apps_own() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "- [ ] 할 일\n")
            .await
            .unwrap();
        let ours = mtime_ms(&p);

        // mtime 도장을 떠 둔다 — `cp -p`가 타임스탬프를 함께 복사한다.
        let stamp = d.path().join("stamp");
        assert!(
            std::process::Command::new("cp")
                .args(["-p", p.to_str().unwrap(), stamp.to_str().unwrap()])
                .status()
                .unwrap()
                .success(),
            "cp -p 실패"
        );

        // 이 파일에 쓴 지 한참 지났다 — 백업이 만들어지고 복원되기까지의 시간.
        rewind_record(&p, APP_WRITE_TTL + std::time::Duration::from_secs(1));

        // 남이 쓴다. 그리고 그 도구가 원래 mtime을 되돌려 놓는다.
        std::fs::write(&p, "복원된, 우리가 쓰지 않은 내용\n").unwrap();
        assert!(
            std::process::Command::new("touch")
                .args(["-r", stamp.to_str().unwrap(), p.to_str().unwrap()])
                .status()
                .unwrap()
                .success(),
            "touch -r 실패"
        );

        let restored = mtime_ms(&p);
        assert_eq!(
            restored, ours,
            "이 테스트의 전제 — 외부 도구가 mtime을 정확히 복원할 수 있어야 한다"
        );
        assert_ne!(
            std::fs::read_to_string(&p).unwrap(),
            "- [ ] 할 일\n",
            "디스크의 내용은 앱이 쓴 것이 아니어야 한다"
        );

        assert!(
            !is_app_write(&p, restored),
            "mtime만 같을 뿐 남이 쓴 내용이다 — 앱의 쓰기로 판정되면 실행 취소 스택이 \
             남의 편집 위로 살아남는다"
        );
    }

    /// 반대 방향 — 창이 좁으면 앱 자신의 쓰기가 다시 "외부 변경"이 된다.
    ///
    /// 창이 견뎌야 하는 것은 쓰기 시간이 아니라 **워처 스레드가 밀린 시간**이다(쓰기는
    /// 기록 시점에 이미 끝나 있다). 같은 디렉토리에 파일이 쏟아지고(git checkout·vault
    /// 임포트) 이벤트 소비가 느릴 때를 측정한 최악값이 7.2초였다. 그만큼 늦게 처리된
    /// 이벤트도 여전히 우리 것으로 읽혀야 한다 — 아니면 토스트가 뜨고 히스토리가 버려진다.
    #[tokio::test]
    async fn an_event_delayed_by_a_watcher_backlog_is_still_the_apps_own() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "- [ ] 할 일\n")
            .await
            .unwrap();
        let ours = mtime_ms(&p);

        rewind_record(&p, std::time::Duration::from_millis(7200));

        assert!(
            is_app_write(&p, ours),
            "측정된 최악의 이벤트 지연(7.2초)보다 창이 좁다 — 파일 이벤트가 몰리는 동안 \
             앱 자신의 저장이 외부 변경으로 둔갑한다"
        );
    }

    /// 만료된 기록은 맵에 남지 않는다 — 예전에는 쓴 파일 수만큼 영구히 자랐다.
    #[tokio::test]
    async fn an_expired_record_is_swept_out_of_the_registry() {
        let d = TempDir::new().unwrap();
        let old = d.path().join("old.md");
        let fresh = d.path().join("fresh.md");
        write_file(old.to_str().unwrap(), "옛날 것\n")
            .await
            .unwrap();
        let old_key = app_write_key(&old);
        assert!(app_writes().lock().unwrap().contains_key(&old_key));

        rewind_record(&old, APP_WRITE_TTL + std::time::Duration::from_secs(1));
        // 다음 쓰기가 만료된 기록을 쓸어낸다.
        write_file(fresh.to_str().unwrap(), "새 것\n")
            .await
            .unwrap();

        assert!(
            !app_writes().lock().unwrap().contains_key(&old_key),
            "만료된 기록이 남으면 맵은 앱이 지금까지 쓴 파일 수만큼 자란다"
        );
    }

    #[tokio::test]
    async fn two_files_do_not_share_one_verdict() {
        let d = TempDir::new().unwrap();
        let a = d.path().join("a.md");
        let b = d.path().join("b.md");
        write_file(a.to_str().unwrap(), "A\n").await.unwrap();
        std::fs::write(&b, "B\n").unwrap();

        assert!(is_app_write(&a, mtime_ms(&a)));
        assert!(
            !is_app_write(&b, mtime_ms(&a)),
            "판정은 경로별이어야 한다 — 한 파일의 쓰기가 다른 파일까지 덮으면 안 된다"
        );
    }
}

/// #1031 워처 이벤트 하나가 프런트에 무엇으로 들리는가.
#[cfg(test)]
mod heard_tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, Flag, RenameMode};
    use tempfile::TempDir;

    fn names(out: &[(&'static str, serde_json::Value)]) -> Vec<&'static str> {
        out.iter().map(|(name, _)| *name).collect()
    }

    /// issue 824: an inotify queue overflow or a Windows buffer overflow is a rescan notice with
    /// no path. Fails if the rescan check moves into the per-path loop (nothing goes out) or is
    /// removed (the notice is `EventKind::Other`, which `heard_for` answers with nothing).
    #[test]
    fn a_rescan_notice_without_a_path_is_one_rescan_of_the_watch_root() {
        let out = outgoing_for(
            Ok(Event::new(EventKind::Other).set_flag(Flag::Rescan)),
            "/v",
        );
        assert_eq!(
            out,
            vec![("file:rescan", serde_json::json!({ "root": "/v" }))]
        );
    }

    /// FSEvents may name an ancestor of the watch (`/`) or a folder inside it. Either way the
    /// root goes out once, with the paths it named for `rescan_index` to judge. Fails if the
    /// notice is fanned out per path, or drops its paths (the rescan would rebuild everything
    /// for a loss under `.git/`).
    #[test]
    fn a_rescan_notice_with_paths_rescans_the_watch_root_once_with_them() {
        let event = Event::new(EventKind::Other)
            .set_flag(Flag::Rescan)
            .add_path("/".into())
            .add_path("/v/sub".into());
        assert_eq!(
            outgoing_for(Ok(event), "/v"),
            vec![(
                "file:rescan",
                serde_json::json!({ "root": "/v", "paths": ["/", "/v/sub"] })
            )]
        );
    }

    /// A notice that says events were dropped asks for the whole root whatever path it names
    /// (`FSEvents.h`). Fails if the drop flag is not read (`paths` would go out), or if any
    /// `info` counts as one: the `is: clone` row keeps its paths.
    #[test]
    fn a_dropped_events_notice_rescans_the_whole_root() {
        for (info, whole) in [
            ("rescan: user dropped", true),
            ("rescan: kernel dropped", true),
            ("is: clone", false),
        ] {
            let event = Event::new(EventKind::Other)
                .set_flag(Flag::Rescan)
                .set_info(info)
                .add_path("/v/.git".into());
            let payload = if whole {
                serde_json::json!({ "root": "/v" })
            } else {
                serde_json::json!({ "root": "/v", "paths": ["/v/.git"] })
            };
            assert_eq!(
                outgoing_for(Ok(event), "/v"),
                vec![("file:rescan", payload)],
                "{info}"
            );
        }
    }

    /// The positive control for the two above: the same `Other` kind without the flag says
    /// nothing, so it is the flag that makes the rescan.
    #[test]
    fn an_unflagged_other_event_says_nothing() {
        let event = Event::new(EventKind::Other).add_path("/v/a.md".into());
        assert!(outgoing_for(Ok(event), "/v").is_empty());
    }

    /// issue 824: the watcher asks for no access events, and for every core kind. Fails if
    /// `watcher_config` goes back to `Config::default()`, which adds `ACCESS_OPEN` and
    /// `ACCESS_CLOSE`, or narrows the mask below `CORE`.
    #[test]
    fn the_watcher_asks_for_no_access_events_and_every_core_kind() {
        let kinds = watcher_config().event_kinds();
        assert!(!kinds.intersects(EventKindMask::ALL_ACCESS));
        assert!(kinds.contains(EventKindMask::CORE));
    }

    #[test]
    fn a_notify_error_says_nothing() {
        assert!(outgoing_for(Err(notify::Error::generic("boom")), "/v").is_empty());
    }

    /// The per-path events still go out through the same function, and the skip list still
    /// applies. Fails if the move into `outgoing_for` lost either.
    #[test]
    fn a_created_note_is_heard_and_a_git_path_is_not() {
        let d = TempDir::new().unwrap();
        let note = d.path().join("a.md");
        std::fs::write(&note, "x").unwrap();
        // The skip list matches `/.git/` as text, so the path is spelled with `/` here. A Windows
        // watcher reports `\` separators, which the list has never matched; that predates this
        // test.
        let git = std::path::PathBuf::from(format!("{}/.git/index", d.path().display()));
        let event = Event::new(EventKind::Create(CreateKind::File))
            .add_path(note.clone())
            .add_path(git);
        let out = outgoing_for(Ok(event), &d.path().to_string_lossy());
        assert_eq!(names(&out), vec!["file:created"]);
        assert_eq!(out[0].1["path"], note.to_string_lossy().as_ref());
    }

    fn renamed() -> EventKind {
        EventKind::Modify(ModifyKind::Name(RenameMode::Any))
    }

    /// `sed -i` · Python `os.replace` · `perl -pi` · `mv` 는 임시 파일을 대상 위로 rename 해서 저장한다.
    /// macOS 에서 그 저장은 대상에 `Modify(Name)` 만 낸다(2026-11-29 실측). 그것을 `file:created` 로만
    /// 알리면 열린 탭은 듣지 못하고, 다음 자동 저장이 바깥 글을 덮는다.
    #[test]
    fn a_rename_onto_a_file_is_heard_as_a_change_to_it() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        let tmp = d.path().join("note.md.sed");
        std::fs::write(&p, "원래 글\n").unwrap();
        std::fs::write(&tmp, "바깥 도구가 쓴 글\n").unwrap();
        std::fs::rename(&tmp, &p).unwrap();

        assert_eq!(
            heard_for(&renamed(), &p),
            vec![
                Heard::Created { is_dir: false },
                Heard::Changed {
                    mtime: mtime_ms(&p),
                    origin: Origin::External,
                },
            ]
        );
    }

    /// 앱 자신의 저장도 같은 rename 이라 같이 들린다 — 앱의 것으로 표시되어.
    #[tokio::test]
    async fn the_apps_own_save_is_heard_as_its_own_change() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        write_file(p.to_str().unwrap(), "앱이 쓴 글\n")
            .await
            .unwrap();

        assert_eq!(
            heard_for(&renamed(), &p),
            vec![
                Heard::Created { is_dir: false },
                Heard::Changed {
                    mtime: mtime_ms(&p),
                    origin: Origin::App,
                },
            ]
        );
    }

    /// 앱이 옮긴 파일은 글이 바뀌지 않았다 — 생긴 것으로만 들린다. 탭은 프런트가 직접 옮긴다.
    /// 앞선 쓰기의 플래그가 남아 함께 오는 `Modify(Data)` 도 내용 변경이 아니다.
    #[tokio::test]
    async fn an_app_move_is_heard_only_as_a_creation() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("a.md");
        let to = d.path().join("b.md");
        std::fs::write(&from, "옮길 글\n").unwrap();
        rename_file(from.to_str().unwrap(), to.to_str().unwrap())
            .await
            .unwrap();

        assert_eq!(
            heard_for(&renamed(), &to),
            vec![Heard::Created { is_dir: false }]
        );
        assert_eq!(
            heard_for(
                &EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                &to
            ),
            vec![]
        );
    }

    /// 대소문자만 바꾸는 이동(`Note.md` → `note.md`). 대소문자를 접는 볼륨에서는 옛 표기가 옮긴 파일로
    /// 풀린다(APFS 기본 설정 실측) — 그 표기로 온 이벤트도 내용 변경이 아니다. 대소문자를 가리는
    /// 볼륨에서는 옛 이름이 사라진다.
    #[tokio::test]
    async fn a_case_only_move_is_not_heard_as_a_change_under_the_old_name() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("Note.md");
        let to = d.path().join("note.md");
        std::fs::write(&from, "옮길 글\n").unwrap();
        rename_file(from.to_str().unwrap(), to.to_str().unwrap())
            .await
            .unwrap();

        let expected = if from.exists() {
            vec![Heard::Created { is_dir: false }]
        } else {
            vec![Heard::Deleted]
        };
        assert_eq!(heard_for(&renamed(), &from), expected);
    }

    /// 위와 같되 그 파일을 앱이 방금 저장했다 — 옛 표기의 열쇠에는 그 저장의 기록이, 새 표기에는 이동의
    /// 기록이 같은 mtime 으로 있다. 나중에 남은 이동이 답이다(`record_of`).
    #[tokio::test]
    async fn a_case_only_move_right_after_a_save_is_still_a_move() {
        let d = TempDir::new().unwrap();
        let from = d.path().join("Note.md");
        let to = d.path().join("note.md");
        write_file(from.to_str().unwrap(), "앱이 쓴 글\n")
            .await
            .unwrap();
        rename_file(from.to_str().unwrap(), to.to_str().unwrap())
            .await
            .unwrap();

        let expected = if from.exists() {
            vec![Heard::Created { is_dir: false }]
        } else {
            vec![Heard::Deleted]
        };
        assert_eq!(heard_for(&renamed(), &from), expected);
    }

    #[test]
    fn a_renamed_folder_is_heard_only_as_a_creation() {
        let d = TempDir::new().unwrap();
        let dir = d.path().join("notes");
        std::fs::create_dir(&dir).unwrap();

        assert_eq!(
            heard_for(&renamed(), &dir),
            vec![Heard::Created { is_dir: true }]
        );
    }

    /// rename 의 옛 이름 — 그 자리에 이제 아무것도 없다.
    #[test]
    fn a_name_gone_after_the_rename_is_heard_as_deleted() {
        let d = TempDir::new().unwrap();

        assert_eq!(
            heard_for(&renamed(), &d.path().join("gone.md")),
            vec![Heard::Deleted]
        );
    }

    /// 제자리 쓰기(`>>` · vim 기본 설정)는 이미 `file:changed` 였다 — 그대로다.
    #[test]
    fn an_in_place_write_is_heard_as_a_change() {
        let d = TempDir::new().unwrap();
        let p = d.path().join("note.md");
        std::fs::write(&p, "제자리에 쓴 글\n").unwrap();

        assert_eq!(
            heard_for(
                &EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                &p
            ),
            vec![Heard::Changed {
                mtime: mtime_ms(&p),
                origin: Origin::External,
            }]
        );
    }
}
