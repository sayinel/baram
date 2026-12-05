// §394 spec 0080 D2–D4 — read the destination a plugin-rendered `data-note` element carries.
// Precedence `data-block` > `data-heading` > `data-line`, exactly one result. An attribute that is
// present but fails its check is logged (in dev builds) and treated as absent, so the next one is tried (D4).

import type { ScrollTarget } from "../../utils/editor/pending-scroll";

import { BLOCK_ID_PATTERN } from "../../extensions/plugins/block-id-widgets";
import { logger } from "../../utils/logger";
import { MAX_ACTION_CHARS } from "./limits";

const LINE_PATTERN = /^[1-9][0-9]{0,6}$/;

/**
 * `read` takes an attribute name and gives its value, `null` when absent. `BLOCK_ID_PATTERN` is read
 * only inside this body — never at module top level — so a circular import cannot hit its TDZ.
 */
export function noteTargetOf(
  read: (name: string) => null | string,
): null | ScrollTarget {
  const block = read("data-block");
  if (block !== null) {
    if (BLOCK_ID_PATTERN.test(block)) return { kind: "blockId", value: block };
    refuse("data-block", block);
  }
  const heading = read("data-heading");
  if (heading !== null) {
    if (heading.length >= 1 && heading.length <= MAX_ACTION_CHARS) {
      return { kind: "heading", value: heading };
    }
    refuse("data-heading", heading);
  }
  const line = read("data-line");
  if (line !== null) {
    if (LINE_PATTERN.test(line)) return { kind: "line", value: Number(line) };
    refuse("data-line", line);
  }
  return null;
}

function refuse(name: string, value: string): void {
  logger.warn("[PluginBlock] ignored", name, JSON.stringify(value));
}
