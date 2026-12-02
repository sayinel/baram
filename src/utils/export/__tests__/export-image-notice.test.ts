// §5.12 — HTML and PDF export tell the user how many local images the image
// boundary left out, once the file is written, the way the Pandoc route does
// (issue 545).
import type { Editor } from "@tiptap/core";

import { afterEach, describe, expect, it, vi } from "vitest";

const save = vi.fn(async (): Promise<null | string> => "/tmp/out");
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: () => save() }));
vi.mock("../../../ipc/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../ipc/invoke")>()),
  exportBinaryFile: vi.fn(async () => undefined),
  exportPdf: vi.fn(async () => undefined),
}));
vi.mock("../export-font-embed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../export-font-embed")>()),
  buildFontFaceCSS: vi.fn(async () => ""),
}));
const captureEditorExport = vi.fn();
vi.mock("../export-html", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../export-html")>()),
  captureEditorExport: (...args: unknown[]) =>
    captureEditorExport(...args) as Promise<unknown>,
}));

const { exportAsHTML, exportAsPDF } = await import("../export");
const { useUIStore } = await import("../../../stores/ui/ui");
const { useSettingsStore } = await import("../../../stores/settings/store");

const editor = {} as unknown as Editor;
const NOTE = "/vault/notes/today.md";

function capturing(leftOut: number) {
  captureEditorExport.mockResolvedValue({
    html: "<p>x</p>",
    images: { leftOut, scoped: true },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  captureEditorExport.mockReset();
  save.mockClear();
});

describe.each([
  ["HTML", exportAsHTML],
  ["PDF", exportAsPDF],
] as const)("%s export and the image notice", (_name, exportAs) => {
  /** What fails this: not passing the note's path to the capture, or never showing the count. */
  it("passes the note on to the capture and says how many images it left out", async () => {
    useSettingsStore.setState({ locale: "en" });
    const toast = vi.spyOn(useUIStore.getState(), "showToast");
    capturing(2);

    await exportAs(editor, "t", { documentPath: NOTE });

    expect(captureEditorExport).toHaveBeenCalledWith(
      editor,
      expect.objectContaining({ documentPath: NOTE }),
    );
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain("2 image(s) left out");
    expect(toast.mock.calls[0][1]).toBe("warning");
  });

  it("says nothing when nothing was left out, or when the save was cancelled", async () => {
    const toast = vi.spyOn(useUIStore.getState(), "showToast");
    capturing(0);
    await exportAs(editor, "t", { documentPath: NOTE });

    capturing(3);
    save.mockResolvedValueOnce(null);
    await exportAs(editor, "t", { documentPath: NOTE });

    expect(toast).not.toHaveBeenCalled();
  });
});
