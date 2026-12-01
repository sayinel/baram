// §5.12 — the images an HTML or PDF export may inline, read by the backend.
//
// Both exports clone the editor's DOM and inline its local images as data URIs:
// every local `<img>` (`convertImagesToDataURIs`, src/utils/export/
// export-html-media.ts) and every journal photo cell (export-journal-photos.ts).
// The webview used to fetch those bytes through `asset://`, whose scope is wider
// than the note — among others `$APPDATA/**`, the thumbnail cache, the plugin
// folders and every registered context — and which resolves symlinks before it
// asks the scope, so a symlink inside a shared vault, or a note inside a very
// broad folder context, put files from outside the note's own vault or folder
// into a document meant to be shared.
//
// The frontend judges each path on the string first (it is the half that lets
// `../../secret.png` become alt text and the export go through). This module is
// the boundary, and it trusts none of that: the ORIGINAL file is canonicalized
// and accepted only if the result lies under the canonical root the export
// named (`ContextManager::export_image_root`) AND `asset://` would serve it — an
// export inlines nothing the editor could not show. Only then is a rendition
// chosen: the editor draws a large image from a thumbnail-cache file, so the
// command asks the thumbnailer for that same rendition of the accepted original
// (`commands/export_cmd.rs`) and reads the cache file it names — never a cache
// path the webview supplied. The file this module reads — the original, or the
// cache file — goes through one checked handle (`open_regular_file`, shared with
// the Pandoc staging): a last path component swapped for a symlink between the
// check and the read is refused. Two swaps are not seen, and both take another
// process racing the export: a directory ABOVE that component swapped in the
// window (the Pandoc staging has the same gap), and, for a rendition, the
// original swapped before the thumbnailer opens it — the thumbnailer opens it by
// path and follows links (`thumbnail::source_identity`, the child's decoder).
//
// Only image bytes come back (`image_data_uri`): a crafted note must not pull a
// PDF or a text file from the note's folder into an `<img>` of a shared file.
//
// Every refusal is an `Err`; the command turns each into one message (no
// existence oracle for paths outside the root), and the frontend replaces that
// image by its alt text and counts it in the notice. Unlike the Pandoc route, a
// refusal here does not fail the export: each image is its own call, so the
// count of what was left out is known and reaches the user.

use base64::Engine as _;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::pandoc_images::{open_regular_file, MAX_IMAGE_BYTES};

/// The canonical form of `source`, an absolute path, when it lies under `root`
/// (itself canonical) and `served` says `asset://` would serve it. `Err` says
/// why not — for the log; the command does not hand the reason to the webview.
pub fn checked_source(
    root: &Path,
    source: &str,
    served: impl Fn(&Path) -> bool,
) -> Result<PathBuf, String> {
    let path = Path::new(source);
    if !path.is_absolute() {
        return Err("not an absolute path".to_string());
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| "cannot be found".to_string())?;
    // `Path::starts_with` compares whole components: `/v/Vault` does not take
    // `/v/Vault-secret`.
    if !canonical.starts_with(root) {
        return Err("outside the document's vault or folder".to_string());
    }
    if !served(&canonical) {
        return Err("not a file the editor may show".to_string());
    }
    Ok(canonical)
}

/// The bytes of `path`, read through the one handle `open_regular_file`
/// checked, at most `MAX_IMAGE_BYTES` of them.
pub fn read_checked(path: &Path) -> Result<Vec<u8>, String> {
    let Some((file, len)) = open_regular_file(path)? else {
        return Err("not a readable file".to_string());
    };
    let too_large = || format!("larger than {} MiB", MAX_IMAGE_BYTES / (1024 * 1024));
    if len > MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(usize::try_from(len).unwrap_or(0));
    file.take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

/// What one image becomes in the export: its data URI, and whether the bytes
/// are the original file rather than a thumbnail-cache rendition of it.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportImage {
    pub data_uri: String,
    pub original: bool,
}

/// The export's copy of the accepted original `canonical`: the thumbnailer's
/// `rendition` when it named a cache file, the original itself when it named
/// the original (an image already within the size asked for) or made nothing
/// (`None` — not a raster it can decode, a thumbnail failure: the editor draws
/// the original then too). `name` types the bytes (`image_data_uri`): the
/// source as the document wrote it for the original, the cache path for a
/// rendition.
pub fn read_rendition(
    canonical: &Path,
    rendition: Option<&Path>,
    name: &str,
) -> Result<ExportImage, String> {
    match rendition {
        Some(cache) if cache != canonical => {
            let bytes = read_checked(cache)?;
            Ok(ExportImage {
                data_uri: image_data_uri(&bytes, &cache.to_string_lossy())?,
                original: false,
            })
        }
        _ => {
            let bytes = read_checked(canonical)?;
            Ok(ExportImage {
                data_uri: image_data_uri(&bytes, name)?,
                original: true,
            })
        }
    }
}

/// `bytes` as a data URI, typed the way `asset://` types the same file
/// (`MimeType::parse`, which the asset protocol calls on the request path) — so
/// an inlined image is the data URI the webview's own fetch used to build. A
/// type that is not `image/…` is refused: sniffed from the bytes, or for
/// `.svg` (which `infer` cannot sniff) taken from the name.
pub fn image_data_uri(bytes: &[u8], name: &str) -> Result<String, String> {
    let mime = tauri::utils::mime_type::MimeType::parse(bytes, name);
    if !mime.starts_with("image/") {
        return Err(format!("not an image ({mime})"));
    }
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{data}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const JPEG: &[u8] = b"\xff\xd8\xff\xe0\0\x10JFIF\0";

    fn write(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn served(_: &Path) -> bool {
        true
    }

    /// A vault and, beside it, a folder the vault must not reach.
    fn vault_and_outside() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(tmp.path()).unwrap();
        let vault = base.join("vault");
        let outside = base.join("outside");
        std::fs::create_dir_all(&vault).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        (tmp, vault, outside)
    }

    /// What fails this: accepting without the boundary — the outside file is accepted.
    #[test]
    fn accepts_an_image_inside_the_root_and_refuses_one_outside() {
        let (_tmp, vault, outside) = vault_and_outside();
        write(&vault.join("img/a.png"), PNG);
        write(&outside.join("secret.png"), PNG);

        let inside = vault.join("img/a.png");
        assert_eq!(
            checked_source(&vault, inside.to_str().unwrap(), served).unwrap(),
            inside
        );
        let secret = outside.join("secret.png");
        let err = checked_source(&vault, secret.to_str().unwrap(), served).unwrap_err();
        assert!(err.contains("outside"), "{err}");
    }

    /// The case a string check cannot see: the path is under the vault, the file is not.
    /// What fails this: comparing the path as written instead of its canonical form.
    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_inside_the_root_that_points_outside() {
        let (_tmp, vault, outside) = vault_and_outside();
        write(&outside.join("photo.png"), PNG);
        std::os::unix::fs::symlink(outside.join("photo.png"), vault.join("pic.png")).unwrap();

        let link = vault.join("pic.png");
        let err = checked_source(&vault, link.to_str().unwrap(), served).unwrap_err();
        assert!(err.contains("outside"), "{err}");
    }

    /// A symlink that stays inside the vault is accepted as the file it names.
    #[cfg(unix)]
    #[test]
    fn accepts_a_symlink_that_stays_inside_the_root() {
        let (_tmp, vault, _outside) = vault_and_outside();
        write(&vault.join("assets/a.png"), PNG);
        std::os::unix::fs::symlink(vault.join("assets/a.png"), vault.join("alias.png")).unwrap();

        let link = vault.join("alias.png");
        assert_eq!(
            checked_source(&vault, link.to_str().unwrap(), served).unwrap(),
            vault.join("assets/a.png")
        );
    }

    /// A file the editor would not show is not inlined either.
    /// What fails this: dropping the `served` question.
    #[test]
    fn refuses_a_file_asset_protocol_would_not_serve() {
        let (_tmp, vault, _outside) = vault_and_outside();
        write(&vault.join("a.png"), PNG);
        let path = vault.join("a.png");
        let err = checked_source(&vault, path.to_str().unwrap(), |_| false).unwrap_err();
        assert!(err.contains("may show"), "{err}");
    }

    #[test]
    fn refuses_a_relative_path_a_missing_file_and_a_directory() {
        let (_tmp, vault, _outside) = vault_and_outside();
        std::fs::create_dir_all(vault.join("dir.png")).unwrap();
        assert!(checked_source(&vault, "img/a.png", served).is_err());
        let missing = vault.join("missing.png");
        assert!(checked_source(&vault, missing.to_str().unwrap(), served).is_err());
        assert!(read_checked(&vault.join("dir.png")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_fifo_without_blocking() {
        let (_tmp, vault, _outside) = vault_and_outside();
        let fifo = vault.join("pipe.png");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(made.success());
        assert!(read_checked(&fifo).is_err());
    }

    /// The editor draws a large image from a cache file: the export reads THAT rendition
    /// of the accepted original. An image the thumbnailer kept as it is, or could not make
    /// anything of, is the original. What fails this: always reading the original (the
    /// export grows to full-size photos) or always the rendition path (a `None` reads nothing).
    #[test]
    fn reads_the_rendition_the_thumbnailer_named_and_the_original_otherwise() {
        let (_tmp, vault, outside) = vault_and_outside();
        let original = vault.join("big.png");
        write(&original, PNG);
        let cache = outside.join("cache/abc.jpg");
        write(&cache, JPEG);
        let name = original.to_str().unwrap();

        let rendition = read_rendition(&original, Some(&cache), name).unwrap();
        assert!(!rendition.original);
        assert!(rendition.data_uri.starts_with("data:image/jpeg;base64,"));

        for kept in [Some(original.as_path()), None] {
            let image = read_rendition(&original, kept, name).unwrap();
            assert!(image.original);
            assert!(image.data_uri.starts_with("data:image/png;base64,"));
        }
    }

    /// The type the asset protocol would have sent: sniffed from the bytes, and
    /// for `.svg` (which `infer` cannot sniff) taken from the extension.
    #[test]
    fn data_uri_carries_the_type_the_asset_protocol_would_send() {
        assert!(image_data_uri(PNG, "/v/a.bin")
            .unwrap()
            .starts_with("data:image/png;base64,"));
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
        assert_eq!(
            image_data_uri(svg, "/v/a.svg").unwrap(),
            format!(
                "data:image/svg+xml;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(svg)
            )
        );
    }

    /// A note in a folder full of other files must not pull a PDF or a text file into an
    /// `<img>` of a shared export. What fails this: dropping the `image/` test.
    #[test]
    fn refuses_bytes_that_are_not_an_image() {
        assert!(image_data_uri(b"%PDF-1.7\n", "/v/statement.png").is_err());
        assert!(image_data_uri(b"{\"secret\":1}", "/v/config.json").is_err());
        assert!(image_data_uri(b"plain words", "/v/notes.txt").is_err());
    }
}
