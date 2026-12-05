// §394 spec 0081 D9 — the error type for a coded `codeBlocks.setSource` refusal. A sibling of
// `EditorRefusalError`, not a use of it: that one's codes are the editor's and its messages say
// `editor.` (`editorRefusalMessage`).
import type { CodeBlockRefusal, CodeBlockRefusalCode } from "../types";

export class CodeBlockRefusalError extends Error implements CodeBlockRefusal {
  readonly code: CodeBlockRefusalCode;
  constructor(code: CodeBlockRefusalCode, reason: string) {
    super(`codeBlocks.setSource: ${reason}`);
    this.code = code;
    this.name = "CodeBlockRefusal";
  }
}
