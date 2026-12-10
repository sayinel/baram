// issue 824 — the keys `rescanIndex` sends must be the parameters `rescan_index` declares
// (`src-tauri/src/commands/index_cmd.rs`): `root`, and `paths`, an `Option` that Tauri reads as
// `None` when its key is absent or null. A misnamed or dropped `paths` key would not fail the
// call; every rescan would read its whole root. Fails if the wrapper stops sending the paths, or
// sends something other than null for a notice that named none.
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}));

const { rescanIndex } = await import("../link-index");

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue({
    contexts: [],
    linksChanged: false,
    notes: [],
    retry: false,
    treeChanged: false,
  });
});

describe("rescan_index arguments", () => {
  it("sends the root and the paths a notice named", async () => {
    await rescanIndex("/v", ["/v/.git"]);
    expect(invoke).toHaveBeenCalledWith("rescan_index", {
      paths: ["/v/.git"],
      root: "/v",
    });
  });

  it("sends null paths for a notice that named none", async () => {
    await rescanIndex("/v");
    expect(invoke.mock.calls[0]).toEqual([
      "rescan_index",
      { paths: null, root: "/v" },
    ]);
  });
});
