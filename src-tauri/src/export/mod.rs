// §5.10 PDF/HTML 내보내기 모듈 — chromiumoxide 기반 PDF 생성
// §55 Pandoc Extended Export — Pandoc 기반 다중 포맷 내보내기

pub mod html_images;
pub mod pandoc;
pub mod pandoc_images;

use chromiumoxide::browser::{Browser, BrowserConfig};
use chromiumoxide_cdp::cdp::browser_protocol::page::PrintToPdfParams;
use futures::StreamExt;
use serde::Deserialize;
use std::fs;
use std::io::Write;
use tempfile::tempdir;
use thiserror::Error;

#[derive(Error, Debug)]
pub enum ExportError {
    #[error("Chrome not found. Please install Google Chrome or Chromium to export PDF.")]
    ChromeNotFound,

    #[error("Failed to launch browser: {0}")]
    BrowserLaunchFailed(String),

    #[error("Failed to navigate to page: {0}")]
    NavigationFailed(String),

    #[error("PDF generation failed: {0}")]
    PdfGenerationFailed(String),

    #[error("Failed to create temporary file: {0}")]
    TempFileError(String),

    #[error("Failed to save PDF: {0}")]
    SaveError(String),

    #[error("Pandoc not found: {0}")]
    PandocNotFound(String),

    /// issue 545: an image the document refers to could not be staged for
    /// pandoc — it resolves outside every registered context, is not a
    /// regular file, or cannot be read. Named so the user can fix the note.
    #[error("Image not exported — {0}")]
    ImageRefused(String),

    #[error("Pandoc export failed: {0}")]
    PandocFailed(String),

    #[error("Custom export failed: {0}")]
    CustomExportFailed(String),
}

/// PDF export options matching frontend PdfOptions interface.
/// Uses camelCase for JSON deserialization from TypeScript.
///
/// ‼️ `#[serde(default)]` is load-bearing, not tidiness. Without it a MISSING
/// field deserialized to `None`, the builder below skipped it with `if let
/// Some`, and Chrome's own default won — so `Default::default()` right here
/// only ever applied when the frontend passed no options object AT ALL. It
/// never does: `ExportDialog` sends `{paperSize, scale}`, which meant every PDF
/// this app has produced was printed with `printBackground: false` (CDP's
/// default), silently dropping every background in the document. The declared
/// default said `true` the whole time.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PdfOptions {
    /// Paper size: "a4" or "letter"
    pub paper_size: Option<String>,
    /// Landscape orientation
    pub landscape: Option<bool>,
    /// Print background graphics
    pub print_background: Option<bool>,
    /// Scale factor (0.1 to 2.0)
    pub scale: Option<f64>,
    /// Top margin in inches
    pub margin_top: Option<f64>,
    /// Bottom margin in inches
    pub margin_bottom: Option<f64>,
    /// Left margin in inches
    pub margin_left: Option<f64>,
    /// Right margin in inches
    pub margin_right: Option<f64>,
}

impl PdfOptions {
    /// Paper width in inches
    fn paper_width(&self) -> f64 {
        match self.paper_size.as_deref() {
            Some("letter") => 8.5,
            _ => 8.27, // A4
        }
    }

    /// Paper height in inches
    fn paper_height(&self) -> f64 {
        match self.paper_size.as_deref() {
            Some("letter") => 11.0,
            _ => 11.69, // A4
        }
    }
}

impl Default for PdfOptions {
    fn default() -> Self {
        Self {
            paper_size: Some("a4".to_string()),
            landscape: Some(false),
            print_background: Some(true),
            scale: Some(1.0),
            margin_top: Some(0.4),
            margin_bottom: Some(0.4),
            margin_left: Some(0.4),
            margin_right: Some(0.4),
        }
    }
}

/// Generate a PDF from standalone HTML content using headless Chrome (via chromiumoxide).
///
/// 1. Writes HTML to a temp file (avoids data URI length limits)
/// 2. Launches headless Chrome and navigates to the temp file
/// 3. Calls print_to_pdf with configured options
/// 4. Writes PDF atomically to output_path
pub async fn generate_pdf(
    html: &str,
    output_path: &str,
    options: Option<PdfOptions>,
) -> Result<(), ExportError> {
    let opts = options.unwrap_or_default();

    // 1. Write HTML to temp file
    let tmp_dir = tempdir().map_err(|e| ExportError::TempFileError(e.to_string()))?;
    let html_path = tmp_dir.path().join("baram-export.html");
    {
        let mut file =
            fs::File::create(&html_path).map_err(|e| ExportError::TempFileError(e.to_string()))?;
        file.write_all(html.as_bytes())
            .map_err(|e| ExportError::TempFileError(e.to_string()))?;
    }

    // 2. Launch headless Chrome
    let config = BrowserConfig::builder().no_sandbox().build().map_err(|e| {
        let msg = e.to_string();
        if msg.contains("not found") || msg.contains("No such file") {
            ExportError::ChromeNotFound
        } else {
            ExportError::BrowserLaunchFailed(msg)
        }
    })?;

    let (mut browser, mut handler) = Browser::launch(config).await.map_err(|e| {
        let msg = e.to_string();
        if msg.contains("not found") || msg.contains("No such file") {
            ExportError::ChromeNotFound
        } else {
            ExportError::BrowserLaunchFailed(msg)
        }
    })?;

    // Spawn a task to drive the browser handler — required for chromiumoxide to make progress
    let handler_task = tokio::spawn(async move {
        while let Some(h) = handler.next().await {
            if h.is_err() {
                break;
            }
        }
    });

    // Wrap page interaction in a block so we can clean up browser on error
    let pdf_result = async {
        // 3. Navigate to temp HTML file
        let file_url = format!("file://{}", html_path.display());
        let page = browser
            .new_page(&file_url)
            .await
            .map_err(|e| ExportError::NavigationFailed(e.to_string()))?;

        page.wait_for_navigation()
            .await
            .map_err(|e| ExportError::NavigationFailed(e.to_string()))?;

        // 4. Print to PDF
        let mut pdf_params = PrintToPdfParams::builder()
            .display_header_footer(false)
            .paper_width(opts.paper_width())
            .paper_height(opts.paper_height());

        if let Some(landscape) = opts.landscape {
            pdf_params = pdf_params.landscape(landscape);
        }
        if let Some(print_background) = opts.print_background {
            pdf_params = pdf_params.print_background(print_background);
        }
        if let Some(scale) = opts.scale {
            pdf_params = pdf_params.scale(scale);
        }
        if let Some(margin_top) = opts.margin_top {
            pdf_params = pdf_params.margin_top(margin_top);
        }
        if let Some(margin_bottom) = opts.margin_bottom {
            pdf_params = pdf_params.margin_bottom(margin_bottom);
        }
        if let Some(margin_left) = opts.margin_left {
            pdf_params = pdf_params.margin_left(margin_left);
        }
        if let Some(margin_right) = opts.margin_right {
            pdf_params = pdf_params.margin_right(margin_right);
        }

        let pdf_bytes = page
            .pdf(pdf_params.build())
            .await
            .map_err(|e| ExportError::PdfGenerationFailed(e.to_string()))?;

        Ok::<Vec<u8>, ExportError>(pdf_bytes)
    }
    .await;

    // 5. Close browser and wait for handler task
    let _ = browser.close().await;
    handler_task.abort();

    let pdf_bytes = pdf_result?;

    // 6. Atomic write: .pdf.tmp → rename → done
    let tmp_pdf_path = format!("{}.tmp", output_path);
    fs::write(&tmp_pdf_path, &pdf_bytes).map_err(|e| ExportError::SaveError(e.to_string()))?;
    fs::rename(&tmp_pdf_path, output_path).map_err(|e| ExportError::SaveError(e.to_string()))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pdf_options_default() {
        let opts = PdfOptions::default();
        assert_eq!(opts.paper_size.as_deref(), Some("a4"));
        assert_eq!(opts.landscape, Some(false));
        assert_eq!(opts.print_background, Some(true));
        assert_eq!(opts.scale, Some(1.0));
        assert_eq!(opts.margin_top, Some(0.4));
    }

    /// ‼️ 이 결함의 형태가 이 테스트의 전부다: **일부만 담긴** 옵션 객체.
    /// 전부 담긴 객체(`test_pdf_options_camel_case_deserialize`)도, 아예 없는
    /// 경우(`Default::default()`)도 언제나 옳았고, 그 사이의 실제 호출 형태
    /// (`ExportDialog`가 보내는 `{paperSize, scale}`)만 조용히 틀렸다.
    #[test]
    fn partial_options_still_take_the_declared_defaults() {
        let opts: PdfOptions =
            serde_json::from_str(r#"{"paperSize":"letter","scale":0.8}"#).unwrap();

        // 빠진 필드가 선언된 기본값을 받는다 — 특히 이것: 없으면 아래 빌더가
        // 건너뛰고 Chrome이 `false`로 인쇄해 문서의 배경이 통째로 사라진다.
        assert_eq!(opts.print_background, Some(true));
        assert_eq!(opts.landscape, Some(false));
        assert_eq!(opts.margin_top, Some(0.4));

        // 담긴 필드는 그대로 이긴다.
        assert_eq!(opts.paper_size.as_deref(), Some("letter"));
        assert_eq!(opts.scale, Some(0.8));
    }

    #[test]
    fn test_pdf_options_a4_dimensions() {
        let opts = PdfOptions {
            paper_size: Some("a4".to_string()),
            ..Default::default()
        };
        assert!((opts.paper_width() - 8.27).abs() < 0.01);
        assert!((opts.paper_height() - 11.69).abs() < 0.01);
    }

    #[test]
    fn test_pdf_options_letter_dimensions() {
        let opts = PdfOptions {
            paper_size: Some("letter".to_string()),
            ..Default::default()
        };
        assert!((opts.paper_width() - 8.5).abs() < 0.01);
        assert!((opts.paper_height() - 11.0).abs() < 0.01);
    }

    #[test]
    fn test_pdf_options_camel_case_deserialize() {
        let json = r#"{
            "paperSize": "letter",
            "landscape": true,
            "printBackground": false,
            "scale": 0.8,
            "marginTop": 0.5,
            "marginBottom": 0.5,
            "marginLeft": 0.75,
            "marginRight": 0.75
        }"#;
        let opts: PdfOptions = serde_json::from_str(json).unwrap();
        assert_eq!(opts.paper_size.as_deref(), Some("letter"));
        assert_eq!(opts.landscape, Some(true));
        assert_eq!(opts.print_background, Some(false));
        assert_eq!(opts.scale, Some(0.8));
        assert_eq!(opts.margin_left, Some(0.75));
    }

    #[tokio::test]
    #[ignore] // Requires Chrome installed — run with: cargo test -- --ignored
    async fn test_generate_pdf_integration() {
        let html = r#"<!DOCTYPE html>
<html><head><title>Test</title></head>
<body><h1>Hello PDF</h1><p>Test content</p></body></html>"#;

        let tmp_dir = tempdir().unwrap();
        let output_path = tmp_dir.path().join("test-output.pdf");
        let output_str = output_path.to_str().unwrap();

        let result = generate_pdf(html, output_str, None).await;
        assert!(result.is_ok(), "generate_pdf failed: {:?}", result.err());

        // Verify PDF was created and has reasonable size
        let metadata = std::fs::metadata(&output_path).unwrap();
        assert!(metadata.len() > 100, "PDF file too small");

        // Verify PDF magic bytes
        let bytes = std::fs::read(&output_path).unwrap();
        assert_eq!(&bytes[..5], b"%PDF-", "Not a valid PDF file");
    }

    /// §301: a video that cannot play becomes an `<a>` in the exported HTML, so
    /// the PDF has to carry that anchor as a clickable **link annotation** — a
    /// `/Link` annot with a `/URI` action — or the export is a dead end for the
    /// reader.
    ///
    /// ‼️ This asserts against the REAL path: `generate_pdf`, i.e. chromiumoxide's
    /// CDP `Page.printToPDF`, not Chrome's `--print-to-pdf` CLI entry point. The
    /// two share a printing backend but are different call sites, and the claim
    /// under test ("headless Chrome does not emit link annotations unless tagged
    /// PDF is requested") is about this one. It is false: no tagging flag is set
    /// anywhere in `generate_pdf` and the annotations are present regardless.
    ///
    /// It also pins the reason a document-relative href is useless here: Chrome
    /// resolves it against the print-time base URL, which is the temp file this
    /// function creates and then deletes — so a relative link lands inside a
    /// directory that no longer exists by the time anyone clicks it.
    #[tokio::test]
    #[ignore] // Requires Chrome installed — run with: cargo test -- --ignored
    async fn test_generate_pdf_emits_link_annotations() {
        let html = r#"<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>t</title></head>
<body><p><a href="https://youtu.be/ILDol5yPM0Q">remote</a></p>
<p><a href="assets/clip.mp4">local</a></p></body></html>"#;

        let tmp_dir = tempdir().unwrap();
        let output_path = tmp_dir.path().join("links.pdf");
        let result = generate_pdf(html, output_path.to_str().unwrap(), None).await;
        assert!(result.is_ok(), "generate_pdf failed: {:?}", result.err());

        let bytes = std::fs::read(&output_path).unwrap();
        let pdf = String::from_utf8_lossy(&bytes);
        assert!(
            pdf.contains("/Link"),
            "no /Link annotation in the PDF — anchors did not survive printing"
        );
        assert!(
            pdf.contains("/URI"),
            "no /URI action in the PDF — the link has no destination"
        );
        assert!(
            pdf.contains("https://youtu.be/ILDol5yPM0Q"),
            "the absolute URL is not in the PDF's link annotations"
        );
        // The relative href is resolved against the temp file's own directory,
        // which `generate_pdf` deletes on return. Pinned so that nobody
        // "fixes" a dead PDF link by making the exported href relative again.
        assert!(
            pdf.contains("file://") && pdf.contains("assets/clip.mp4"),
            "expected the relative href to be resolved against the print-time \
             base URL (the temp file), which is exactly why it cannot survive"
        );
    }
}
