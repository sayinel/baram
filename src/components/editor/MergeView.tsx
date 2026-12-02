// §3.6 3-way merge resolution UI — full-screen overlay that doubles as a diff
// view. Unchanged lines are context; one-sided edits (local/external) are shown
// as +/- diffs and auto-applied; conflicts offer local / external / both.
import { useState } from "react";

import type { MergeResult } from "../../ipc/types";

import { useTranslation } from "../../i18n/useTranslation";

type Choice = "both" | "external" | "local";

/** The label of each side a conflict can be resolved to. */
const CHOICE_LABEL_KEYS: Record<Choice, string> = {
  both: "conflict.mergeView.both",
  external: "conflict.mergeView.external",
  local: "conflict.mergeView.local",
};

interface MergeViewProps {
  filePath: string;
  merge: MergeResult;
  onApply: (merged: string) => void;
  onCancel: () => void;
}

export function MergeView({
  filePath,
  merge: { finalNewline, lineEnding, segments },
  onApply,
  onCancel,
}: MergeViewProps) {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<Record<number, Choice>>({});

  const conflictIndices = segments
    .map((s, i) => (s.kind === "conflict" ? i : -1))
    .filter((i) => i >= 0);
  const allResolved = conflictIndices.every((i) => choices[i] !== undefined);

  const buildMerged = (): string => {
    const lines: string[] = [];
    segments.forEach((seg, i) => {
      switch (seg.kind) {
        case "conflict": {
          const choice = choices[i];
          if (choice === "local") lines.push(...seg.local);
          else if (choice === "external") lines.push(...seg.external);
          else if (choice === "both") lines.push(...seg.local, ...seg.external);
          break;
        }
        case "external":
          lines.push(...seg.external);
          break;
        case "local":
          lines.push(...seg.local);
          break;
        case "unchanged":
          lines.push(...seg.lines);
          break;
      }
    });
    // A merge that keeps no line is the empty text, which has no line to end.
    if (lines.length === 0) return "";
    return lines.join(lineEnding) + (finalNewline ? lineEnding : "");
  };

  return (
    <div aria-modal="true" className="merge-overlay" role="dialog">
      <div className="merge-panel">
        <header className="merge-header">
          <span className="merge-title">
            {t("conflict.mergeView.title", { path: filePath })}
          </span>
          <div className="merge-header-actions">
            <button
              className="merge-btn merge-btn-apply"
              disabled={!allResolved}
              onClick={() => onApply(buildMerged())}
            >
              {t("conflict.mergeView.apply")}
            </button>
            <button className="merge-btn" onClick={onCancel}>
              {t("common.cancel")}
            </button>
          </div>
        </header>
        <div className="merge-body">
          {segments.map((seg, i) => {
            switch (seg.kind) {
              case "conflict": {
                const choice = choices[i];
                const localSel = choice === "both" || choice === "local";
                const externalSel = choice === "both" || choice === "external";
                return (
                  <div className="merge-conflict" key={i}>
                    <div className="merge-choice-row">
                      {(["local", "external", "both"] as Choice[]).map((c) => (
                        <button
                          className={cx(
                            "merge-choice",
                            choice === c && "merge-choice-active",
                          )}
                          key={c}
                          onClick={() =>
                            setChoices((prev) => ({ ...prev, [i]: c }))
                          }
                        >
                          {t(CHOICE_LABEL_KEYS[c])}
                        </button>
                      ))}
                    </div>
                    <div className="merge-candidates">
                      <pre
                        className={cx(
                          "merge-candidate merge-candidate-local",
                          localSel && "merge-candidate-selected",
                        )}
                      >
                        {seg.local.join("\n")}
                      </pre>
                      <pre
                        className={cx(
                          "merge-candidate merge-candidate-external",
                          externalSel && "merge-candidate-selected",
                        )}
                      >
                        {seg.external.join("\n")}
                      </pre>
                    </div>
                  </div>
                );
              }
              case "external":
                return (
                  <DiffBlock
                    base={seg.base}
                    key={i}
                    next={seg.external}
                    tone="external"
                  />
                );
              case "local":
                return (
                  <DiffBlock
                    base={seg.base}
                    key={i}
                    next={seg.local}
                    tone="local"
                  />
                );
              case "unchanged":
                if (seg.lines.length === 0) return null;
                return (
                  <pre className="merge-stable" key={i}>
                    {seg.lines.join("\n")}
                  </pre>
                );
            }
          })}
        </div>
      </div>
    </div>
  );
}

function cx(...parts: (false | string | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** A one-sided edit rendered as a +/- diff (base removed, new added). */
function DiffBlock({
  base,
  next,
  tone,
}: {
  base: string[];
  next: string[];
  tone: "external" | "local";
}) {
  return (
    <div className={`merge-change merge-change-${tone}`}>
      {base.map((line, j) => (
        <div className="merge-line merge-line-del" key={`b${j}`}>
          <span className="merge-line-prefix">-</span>
          <span className="merge-line-content">{line}</span>
        </div>
      ))}
      {next.map((line, j) => (
        <div className="merge-line merge-line-add" key={`n${j}`}>
          <span className="merge-line-prefix">+</span>
          <span className="merge-line-content">{line}</span>
        </div>
      ))}
    </div>
  );
}
