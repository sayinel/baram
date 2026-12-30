# Rust Backend — Baram (src-tauri)

## 이 디렉토리의 역할

Tauri 2.0 기반 Rust 백엔드. 파일 I/O, 검색 엔진, 링크 인덱싱, LLM 프록시, 내보내기 등
성능이 중요한 모든 로직을 처리한다. 프론트엔드와는 IPC(Tauri Commands + Events)로 통신한다.

## 아키텍처 (Part 3 §3.2)

```
commands/     ← IPC 핸들러 (thin layer, 로직은 각 모듈에 위임)
  ↓
fs/           ← 파일 읽기/쓰기/감시/이름변경 (notify crate)
search/       ← regex 기반 전문 검색 — 파일 워킹 (§5.11)
index/        ← 인메모리 링크/블록 인덱스 — HashMap (§29). 이름 · 링크 대상의 키는 `normalizer::fold_name`(NFC→소문자→NFC, §390)을 거친다 — `fold_gate.rs` 가 맨 대소문자 접기를 막는다
context/      ← 컨텍스트 관리자 — Vault 시스템 (§88)
approval/     ← vault 경계 승인 저장소 — 웹뷰가 못 건드리는 인가 기록 (§331)
cli/          ← 명령줄 도구 — `baram <command>`, tauri 를 시작하지 않고 vault 를 읽는다 (§387) · cli/mcp/ 는 같은 명령을 stdio MCP 서버의 도구로 (§389)
task/         ← 태스크 인덱스/필드 파싱 (§302~§318)
embedding/    ← 임베딩 — Knowledge Q&A (§11.4)
plugin/       ← 플러그인 **및 테마** 설치/레지스트리 (§69 · §360 — 같은 staging·swap 기계, InstallKind 로 트리만 가른다)
tag/          ← Vault 태그 인덱스 (§56m)
git/          ← git2 crate 기반 Git 연동 (vendored-openssl)
snapshot/     ← 파일 스냅샷/버전 히스토리 (similar + sha2)
llm/          ← LLM API 프록시 (Claude/OpenAI/Gemini/Ollama, 스트리밍)
export/       ← PDF (chromiumoxide headless Chrome) · Pandoc (§55: pandoc.rs = writer 바인딩·extra-arg
              #    allowlist·Lua 정책 필터, pandoc_images.rs = vault 경계 안 이미지만 tempdir에 stage, #545) · 커스텀
config/       ← 설정 파일 관리
thumbnail/    ← 미리보기 썸네일 생성
protocol/     ← 커스텀 프로토콜 핸들러      md/       ← 마크다운 유틸
logging/      ← 파일 로깅 (회전·상한)       menu.rs   ← 네이티브 메뉴/accelerator
```

## 로컬 명령

`npm run rust:check` — fmt → 프런트엔드 빌드 → clippy → test를 CI와 같은 순서·같은 플래그로 돌린다.
따로 돌릴 땐 `npm run rust:fmt` · `rust:clippy` · `rust:test` (뒤 둘은 프런트엔드 빌드를 먼저 한다).

‼️ **맨 `cargo test`·`cargo clippy`로 대체하지 말 것.** 스크립트가 더해 주는 두 가지가 빠진다:

- **프런트엔드 빌드.** `dist/`가 없으면 `generate_context!`가 컴파일을 못 한다 —
  ``The `frontendDist` configuration is set to `"../dist"` but this path doesn't exist``.
  `rust:*`의 `rust:prepare`(= `npm run build`)와 CI의 "Build frontend (required for Rust
  compilation)" 단계가 그래서 있다.
- **`-- -D warnings`.** pre-push hook과 CI의 clippy에는 이게 붙는다. 빼고 돌리면 경고가
  있어도 로컬은 초록이고 hook·CI만 빨간불이 된다.

PR이 Rust 경로를 건드리지 않으면 rust 잡 skip이 정상이고, 그 외 skip은 빨간불(`.claude/docs/ci-contract.md`).

## 명령줄 도구 규칙 (§387)

`cli/` 는 IPC 커맨드가 아니다 — `main()` 이 `cli::mode_for(argv)` 로 갈라 `cli::run` 을 부르고, tauri 는 시작하지 않는다.
설계는 `dev/design/specs/0066-cli-read-only-design.md`. `cli::run` 은 `mcp` 를 stdout 을 잡기 전에 `cli::mcp::run`(stdio MCP 서버, §389,
`dev/design/specs/0068-mcp-server-design.md`)으로 보낸다 — 사용자가 부르는 실행 파일의 모드는 셋이다: GUI · CLI 명령 · MCP 서버.
넷째 · 다섯째는 내부용 자식 둘이다(§397) — 타일 피라미드(`thumbnail/tiles/child.rs`, 앱의 `image_tiles`)와 썸네일(`thumbnail/child.rs`,
앱의 `photo_thumbnail`). 앱이 같은 실행 파일을 띄우고, `main` 이 `cli::mode_for` 보다 **먼저** 그 플래그(`CHILD_FLAG` · `THUMBNAIL_FLAG`)를
가른다. 그 뒤에서 보면 CLI 의 사용법 오류로 끝난다. 종료 코드와 자식의 수명은 둘이 함께 쓴다(`thumbnail/child_process.rs`).

- **읽기 전용이다.** 명령을 더할 때 vault · 앱의 `config.json` · 앱 로그에 쓰는 것을 넣지 않는다 — `tests/cli.rs` 의
  `no_command_writes_into_the_vault_the_config_or_the_logs` 가 아홉 명령(텍스트 · `--json`) 전후로 vault 와 `HOME` · `XDG_DATA_HOME`
  을 담은 샌드박스 전체를 비교한다 — 그래서 vault 와 `config.json`, 앱 로그 디렉터리에 쓰는 것이 함께 잡힌다. 쓰는 명령은 열린 탭과
  충돌하므로 앱을 거쳐야 하고, 그것은 다른 설계다(스펙 §8-3).
- **명령을 더하면** `args.rs` 의 `Command` 와 `mod.rs` 의 `execute` 뿐 아니라 `tests/cli.rs` 의 `NINE` 과 기대 JSON 에도 더한다 —
  `the_nine_commands_are_the_ones_the_binary_knows` 가 `--help` 의 목록과 `NINE` 을 맞춘다.
- **출력 구조체는 CLI 의 것이다.** IPC 구조체(`TaskEntry` 등)를 그대로 직렬화하지 않는다 — CLI 의 JSON 은 사용자 스크립트가 읽는
  공개 계약이고, IPC 구조체는 프런트엔드 필요로 바뀐다.
- **`-` 플래그로 앱을 다시 띄우는 플러그인**(자동 시작 · single-instance)을 더하면 그 플래그를 `cli::mode_for` 의 GUI 쪽에 넣는다.
  넣지 않으면 그 실행이 CLI 사용법 오류로 끝난다.
- **`config.json` 의 모양**(`baram:context` · `baram:settings`)을 CLI 가 Rust 에서 직접 읽는다. 프런트 스토어의 `partialize` 에서
  CLI 가 읽는 필드의 이름을 바꾸면 `src/stores/__tests__/cli-persisted-config-contract.test.ts` 가 깨진다.
- **`baram mcp` 의 stdout 은 JSON-RPC 만 싣는다.** `mcp` 갈래 안에서 `print!` · `println!` 을 쓰지 않는다 — 경고 · 시작 오류는 stderr 로
  (`tests/mcp.rs` 의 `stdout_carries_only_protocol_messages_when_the_config_warns` 가 세션의 stdout 줄이 모두 JSON 인지 본다).
- **도구는 모두 `readOnlyHint: true` · `openWorldHint: false` 다**(`cli/mcp/catalog.rs` 의 `definitions`). 클라이언트가 그 표시로 확인을
  건너뛸 수 있으므로, 쓰기 · 네트워크 · 디스크 캐시가 있는 도구를 이 표시로 더하지 않는다. 읽기 전용은
  `a_session_writes_nothing_into_the_vault_the_config_or_the_logs` 가 CLI 와 같은 스냅샷으로 잰다.
- **도구의 `vault` 는 허용 집합 안만 받는다**(`cli/mcp/scope.rs`) — 없는 경로와 집합 밖의 경로가 같은 메시지다. 경로 형태는 디스크에 묻지 않고 글자로
  맞춘다(`cli/spelling.rs` 의 `letters`): 루트의 표기(정규 경로 · 그 폴더를 등록한 경로 · 그 루트를 부른 경로 형태 `--vault` — `Member::spellings`)와 같을 때만
  받고, 도구의 절대 경로 인자도 그 표기로 시작해야 하며, 상대 경로 인자의 `..` 가 루트 밖으로 나가면 글자만으로 밖이다(`Vault::spellings` · `paths::written_path`. CLI 는 `None` 이라 디스크에서 푼 뒤 루트 안인지만 본다). 그 vault 안에서 도구의 파일
  경계는 `paths::locate` · `note_names_first` · `folder_arg` 다 — 도구가 받는 노트 · 폴더 경로는 모두 이 셋을 거친다(`backlinks` 는 `locate` 를 직접,
  `folder` 는 `folder_arg` 로, 노트를 읽는 `read_note` · `list_tasks` 의 `file` · `outgoing_links` 는 `note_names_first` 로 — CLI 의 `note_arg` 와
  규칙은 같고, 노트 규칙을 파일이 있는지보다 먼저 묻는다. 그 답이 갈리는 경로는 `note_names_first` 의 doc). CLI 에서는 범위 규칙이지만(호출자의 셸이 그 파일을 어차피 읽을 수 있다), MCP 에서는 도구의 파일 경계다 —
  호출자는 셸이 없는 모델이고, 그 인자는 노트 본문이 움직일 수 있다(스펙 D6).
- **핸들러 경로는 패닉하지 않는다**: `unwrap` · `expect` · `unreachable!` · 색인 접근(`v[i]`, serde_json `Value` 의 `IndexMut` 도)을 두지 않고, 덧셈은
  포화한다(`saturating_add`). 릴리스는 `panic = "abort"` 이고 `rmcp` 는 핸들러 패닉을 잡지 않는다.
- **도구를 더할 때**: `ToolName` 에 변형을 더하면 `about` · `output_schema`(`cli/mcp/catalog.rs`) · `call`(`cli/mcp/tools.rs`) 의 `match` 가 컴파일을
  멈춘다. 도구마다 `cli/mcp/catalog.rs` 의 인자 표(`About.arguments`) 하나에서 `cli/mcp/args.rs` 의 `schema` · `read` 가 입력 스키마와 인자 검사를
  함께 만든다. `ToolName::ALL` 은 손으로 쓴 목록이라 `tools_list_gives_the_nine_tools_of_the_spec` 가 이름을 고정한다. 링크 인덱스를 짓는 도구는
  `server.gate.run` 안에서 짓고, `cli/mcp/gate.rs` 의 `each_tool_that_builds_the_index_runs_inside_the_gate` 에 더한다 — 그 시험은 도구를 손으로 나열한다.

## IPC 커맨드 규칙

### 커맨드 정의 패턴
```rust
use tauri::command;

#[command]
pub async fn read_file(path: String) -> Result<String, String> {
    crate::fs::read_file(&path)
        .await
        .map_err(|e| e.to_string())
}
```

### 에러 처리
- 내부 모듈: `thiserror` 기반 커스텀 에러 타입 사용
- IPC 경계: `Result<T, String>`으로 변환 (Tauri 직렬화 제약)
- 프론트엔드에서 에러 메시지를 사용자에게 표시 가능하도록 한국어/영어 메시지 포함

### 이벤트 발행 패턴
```rust
use tauri::Emitter;

app_handle.emit("file:changed", FileChangedPayload {
    path: path.to_string(),
    kind: "modified".to_string(),
}).unwrap();
```

## IPC 커맨드 목록

**`ipc-registry.json`이 canonical이다** — 개별 커맨드의 시그니처/설명은 거기서 확인할 것.
이 문서에는 전체 목록을 중복 기재하지 않는다 (과거 이 표가 실제 커맨드 수의 절반 수준으로 낡은 전례가 있음).

모듈별 커맨드 패밀리 요약:

| 모듈 | 커맨드 패밀리 |
|------|--------------|
| fs | read/write/list/rename/delete/copy, watch_dir, extract_zip, write_binary_file(vault 제약), export_binary_file(제약 없음) |
| config | get/set/remove_config |
| search | search_files (regex 전문 검색) · replace_search_matches (검색 패널 바꾸기 — 글을 받아 같은 패턴 · 줄 단위로 바꾼 글을 돌려준다) |
| index | 백링크/링크 그래프/인덱스 갱신, rename_file_with_links, unlinked mentions, block id |
| context | 컨텍스트(Vault) 관리 (§88) |
| embedding | Knowledge Q&A 임베딩 (§11.4) |
| llm | llm_complete(스트리밍) / list_models / cancel |
| export | HTML / PDF / Pandoc / 커스텀 내보내기 |
| git | status/stage/commit/diff/branch + 고급(§67: log, stash, remote, pull/push) |
| keyring | Keychain store/get/delete |
| plugin | 설치/제거/레지스트리 (§69) |
| theme | 테마 스테이징/커밋/폐기, staged 파일 읽기, 설치된 테마의 저장 CSS 읽기 (§360) |
| snapshot | 생성/목록/diff/복원/삭제/히스토리 (§71) |
| tag | Vault 태그 조회/검색/rename (§56m) |
| approval | 피커 경유 승인, 승인 목록 조회/회수, 경로 승인 여부 질의 (§331~§335) |
| task | 태스크 스캔/조회/갱신 (§302~§318) |
| thumbnail | 미리보기 썸네일 |

## 이벤트 목록

**`ipc-registry.json`의 `events`가 canonical이다** — 커맨드와 같은 이유로 이 문서에 목록을 중복 기재하지 않는다
(실제로 이 표는 3건 누락 + 유령 1건 상태로 낡았던 전례가 있다).

계열 요약: `file:*`(변경·생성·삭제·열기 요청) · `llm:*`(토큰·완료·에러) · `index:updated` · `app://close-requested` · `plugin:*`

## 파일 쓰기 규칙 (Part 3 §3.6)

항상 원자적 쓰기(atomic write)를 사용한다:
1. 같은 디렉토리에 임시 파일(`{name}.tmp`) 생성
2. 전체 내용을 임시 파일에 쓰기
3. `fs::rename()`으로 원본 파일을 교체 (OS 수준 원자적 보장)
4. 실패 시 임시 파일 삭제
5. #838 노트를 읽어 고친 글을 쓰는 Rust writer 는 `fs::write_file` 대신 `fs::write_file_if_unchanged` 로 쓴다 — 읽은 뒤 대상이 바뀌었으면 쓰지 않고 `FsError::ChangedSinceRead` 를 돌려준다(계약과 한계는 `fs/recheck.rs` 모듈 doc). 재확인 없는 `write_file(` 호출은 webview 저장과 plugin broker 둘뿐이고, 그 목록은 `fs/recheck.rs` 의 `only_writers_with_no_read_write_without_the_recheck` 가 고정한다

## vault 경계 인가 규칙 (§329–§336)

경계가 **자기를 인가하면 경계가 아니다**. `check_vault`는 등록된 컨텍스트를 신뢰하는데
그 컨텍스트를 등록하는 커맨드가 웹뷰 경로를 받았던 것이 §329의 결함이다.

- 웹뷰가 준 경로로 asset scope를 부여하는 커맨드는 부여 **전에**
  `commands::approval_cmd::ensure_approved`를 통과해야 한다 (`add_context` · `set_vault_root`).
  dev 폴더(§379)의 부여는 `plugin_dev_cmd::admit_folder` 하나가 하고, 부여 전에 승인 저장소가
  그 폴더를 덮는지 본다. 게이트는 부작용보다 **먼저** — 매니페스트를 읽으면서 scope까지 부여하는
  함수 뒤에 달면 존재 오라클이 새고 동의 전에 부여된다.
- 승인 기록은 Rust 소유 `{app_data_dir}/approved-roots.json`. **`config.json`에 두지 말 것** —
  `set_config`가 임의 키를 받으므로 웹뷰가 스스로를 승인하게 된다.
- 판정은 fail-closed: 파일 없음·파싱 실패·canonicalize 실패는 전부 "미승인".
  포함 판정은 `Path::starts_with`(컴포넌트 단위) — 문자열 접두사면 `/x/Vault`가 `/x/Vault-secret`을 먹는다.
- **`Scope::forbid_*` 호출 금지**: 영구적이고 allow보다 우선하며 해제 API가 없다.
  회수에서 부르면 그 세션의 재승인까지 죽는다.
- 두 전수 스캔 테스트가 `approval/mod.rs`에 있다 —
  `no_new_scope_forbid_call_anywhere_in_the_crate`, `no_new_asset_scope_grant_outside_the_allowlist`.
  새 `allow_directory`/`allow_file` 호출부는 allowlist에 **의도적으로** 넣기 전까지 빌드를 깨뜨린다.
  입구 열거는 이 작업에서 다섯 번 틀렸고, 매번 심볼 grep이 아니라 효과 grep·전수 스캔이 잡았다.

## zip 추출 규칙

- 모든 zip 추출은 `fs/archive.rs`의 `ExtractBounds` 공용 코어 경유 (6종 폭탄 방어; 경로 봉쇄는 호출자가 `enclosed_name` 기반으로).
- `fs::extract_zip`은 스테이징 2단계: 출력 폴더 내 tempdir에 전량 추출 → 읽기 전용 PREFLIGHT 전수 검사 → 통과 시에만 COMMIT(rename). 거부는 출력 폴더 무손상 — 계약 상세는 `commit_staged_extraction` doc.
- **`plugin/mod.rs`의 REVOCATION 상수 3개는 이동 금지** — 프론트 테스트 2개와 `scripts/rust-constants.ts`가 그 파일을 리터럴 경로로 스캔한다 (옮기면 컴파일은 통과, 검증은 무음 사망).

## Cargo.toml 의존성

**`Cargo.toml`이 canonical이다** — 이 문서에 버전 목록을 중복 기재하지 않는다 (과거 목록이 실제와 크게 어긋난 전례가 있음).

- tantivy / rusqlite는 **사용하지 않는다** — 검색은 regex 파일 워킹, 인덱스는 인메모리
- `git2`는 `vendored-openssl` feature 필수 — 아래 Universal Binary 참조

## macOS Universal Binary 릴리스

릴리스 macOS 빌드는 `--target universal-apple-darwin`(arm64 + x86_64 fat binary)이다 (이슈 198 / PR 200, 2026-07-12).
최소 지원 macOS는 **13.0** (`minimumSystemVersion`) — Vite 8 출력(Safari 16.4+ 기준)과 정합한다 (이슈 202).

- **git2 `vendored-openssl` 필수**: x86_64 슬라이스는 Apple Silicon 호스트에서 cross-compile되는데,
  Homebrew OpenSSL은 arm64뿐이라 openssl-sys(libgit2-sys + libssh2-sys 경유)가 빌드 실패한다.
  vendored feature가 타깃별로 OpenSSL을 소스 빌드하여 해결. 이 feature를 제거하면 릴리스 CI가 깨진다.
- 로컬 universal 빌드: `rustup target add x86_64-apple-darwin` 후
  `npm run tauri build -- --target universal-apple-darwin`
- 검증: `lipo -archs <바이너리>` → `x86_64 arm64` 두 아키텍처가 나와야 한다

## ipc-registry.json 유지 규칙

IPC 커맨드나 이벤트를 추가/수정할 때 반드시 `ipc-registry.json`도 업데이트할 것.
프론트엔드의 `src/ipc/types.ts`도 동기화 필요.
