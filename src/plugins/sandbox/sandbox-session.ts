// §260 Host-side sandbox session for ONE plugin. Manifest-authoritative:
// `activate` resolves with the DECLARED contributions; the sandbox's `ready`
// report is validated against it (warn on drift). Resends `activate` to survive
// the sandbox's async-listen race; per-call timeouts prevent hung invocations.
import type {
  CodeBlockInfo,
  PluginContributions,
  RenderedContent,
} from "../types";
import type {
  CodeBlockLangClaim,
  HostToSandbox,
  RenderActionTarget,
  SandboxHostRequest,
  SandboxRegisteredReport,
  SandboxToHost,
} from "./protocol";
import type { SandboxTransport } from "./transport";

import { logger } from "../../utils/logger";
import { fitsInlineFrame } from "../rendered/limits";
import {
  assertSerializable,
  isCodeBlockRefusalCode,
  isEditorRefusalCode,
} from "./protocol";
import { SandboxCalls } from "./sandbox-calls";
import { SandboxRenderCalls } from "./sandbox-render-calls";

/**
 * §260 3c-3 — the live smoke hit "Sandbox activate timed out" on the FIRST load of a
 * cold `tauri dev`, then worked on reload. In dev the first activate also pays for
 * Vite compiling `sandbox.html` + the sandbox entry on demand, while the app's own
 * startup competes for the same main thread — none of which says anything about the
 * plugin. A packaged build loads that entry from disk, so the tight budget (which
 * exists to catch a wedged sandbox) stays where it can mean something.
 */
const ACTIVATE_TIMEOUT_MS = import.meta.env.DEV ? 15_000 : 5_000;
const ACTIVATE_RETRY_MS = 250;

export type HostService = ServiceOf<SandboxHostRequest["kind"]>;
/** The frame a `data-action` click goes as (`invokeAction`). */
type ActionFrame = Extract<HostToSandbox, { type: "invokeAction" }>;
/** The service a mediated request belongs to, from its `kind` prefix. */
type ServiceOf<K> = K extends `${infer S}_${string}` ? S : never;

/**
 * §260 3c-2c / 4b — how many mediated requests of each SERVICE one plugin may have
 * outstanding.
 *
 * Originally one budget of 4 for everything, justified by `ai`: each request costs the
 * user tokens and holds a provider connection, so a plugin must not park an unbounded
 * number. But a slot is held until the handler SETTLES, and an `ai` stream may legitimately
 * run for `HOST_REQUEST_TIMEOUT_MS` — so four concurrent completions starved every other
 * service. The 4a review already noted the consequence for `ui` (a plugin could not show
 * the toast reporting its own AI failure); Phase 4b makes it worse, because a plugin doing
 * AI work then cannot read the document either.
 *
 * Split per service, because the reason for the bound is per service: `ai` is bounded by
 * what it COSTS, `editor` and `ui` by what they can do to the main thread — and neither of
 * those spends anything outside the app. A `Record` over the services derived from the
 * request union, so TypeScript refuses a new service without a budget.
 */
export const INFLIGHT_BUDGET: Record<HostService, number> = {
  ai: 4,
  editor: 4,
  // §395 spec 0074 D14 — `filetree_*`. The client sends one at a time (`sandbox-file-tree.ts`) and the
  // host makes a call beyond its buckets wait in the plugin's line (`file-decorations/decoration-host.ts`),
  // so four is a backstop against a sandbox that drives the transport itself, not a queue depth.
  filetree: 4,
  // §385 — one: a prompt occupies the user, and the app shows one at a time (spec 0061 D5). A
  // plugin's second request is refused here, before it reaches the gate.
  prompt: 1,
  // §394 — render_get_source, render_invalidate and render_set_source (spec 0081 D10): main-realm
  // work like editor's.
  render: 4,
  // §260 Phase 4c — the `Record` did its job: adding `settings_read` would not compile
  // without a budget here. Same 4 as `editor` for the same reason (main-realm work, no
  // external cost), though a settings read is far cheaper: it resolves at most
  // `MAX_SETTING_FIELDS` values. The client serialises staged reads anyway, so this bound
  // is a backstop against a plugin driving the transport directly, not a queue depth.
  settings: 4,
  // §394 plan 0126 — `ui_set_panel` shares it: the client keeps one per declared panel on its way
  // (`sandbox-ui.ts`; three panels at most), so panels leave five for the toast and the status bar —
  // except across a re-activation, which can start one while the previous activation's is still on
  // its way.
  ui: 8,
};

/**
 * Which budget a request draws on. Unknown prefixes are refused rather than defaulted:
 * `budget[unknown]` is `undefined`, and `size >= undefined` is false — i.e. an unrecognised
 * kind would have been UNBOUNDED. Fail closed instead.
 */
function serviceOf(kind: string): HostService | null {
  const service = kind.slice(0, kind.indexOf("_"));
  return Object.hasOwn(INFLIGHT_BUDGET, service)
    ? (service as HostService)
    : null;
}

/**
 * Host-side bound on one mediated request — a STALL detector, not a wall-clock
 * ceiling: the timer is restarted by every streamed token (§260 3c-2c code review,
 * MEDIUM-4), so a completion that is visibly producing output is never cut off, while
 * a provider that goes quiet still releases its slot. Without any bound, a provider
 * that never answers would hold a slot forever and the plugin's `ai` would be dead
 * until reload.
 */
export const HOST_REQUEST_TIMEOUT_MS = 120_000;

/**
 * §260 3c-2c — services the host performs on a sandbox's behalf. Returns the value
 * to send back; tokens go through `onToken` as they arrive. The handler owns the
 * capability check and the policy — the session only routes (see
 * `host-ai-bridge.ts`).
 */
export type HostRequestHandler = (
  request: SandboxHostRequest,
  onToken: (token: string) => void,
) => Promise<unknown>;

export class SandboxSession {
  contributions: null | PluginContributions = null;
  registered: null | SandboxRegisteredReport = null;

  private activateSettle: null | {
    reject: (e: Error) => void;
    resolve: (c: PluginContributions) => void;
  } = null;
  /** Commands and `data-action` clicks waiting for their answers (`SandboxCalls`). */
  private readonly calls: SandboxCalls;
  private declared: null | PluginContributions = null;
  private disposed = false;
  private readonly emitHandlers = new Set<
    (event: string, args: unknown[]) => void
  >();
  /**
   * §260 3c-2c — mediated requests this session is carrying, by the sandbox's
   * correlation id.
   *
   * Two distinct states, because they end at different times (3c-2c security review,
   * F4/F5):
   * - `answered` — a `hostResponse` has been sent. At most one per id, ever.
   * - membership — the request is still OCCUPYING a slot, which lasts until the
   *   handler actually settles, NOT until it is answered.
   *
   * Freeing the slot at answer time was the defect: on timeout the provider stream
   * keeps running (nothing cancels it), so a plugin could fire 4, wait out the
   * timeout, fire 4 more, and hold unbounded concurrent LLM streams — defeating the
   * bound whose stated purpose is to limit what one plugin can spend. Keeping the
   * entry until settle also means a timed-out id cannot be replayed while its old
   * handler is alive, which is what kept old tokens from streaming into a new
   * request's callback.
   */
  private readonly inflightHost = new Map<
    string,
    {
      answered: boolean;
      /** Which budget this entry occupies (§260 Phase 4b). */
      service: HostService;
      timer: null | ReturnType<typeof setTimeout>;
    }
  >();
  private readonly offMessage: () => void;
  private readonly renders: SandboxRenderCalls;

  constructor(
    private readonly transport: SandboxTransport<SandboxToHost, HostToSandbox>,
    /** Absent when this plugin gets no host-mediated services (see `ai`). */
    private readonly hostRequestHandler?: HostRequestHandler,
  ) {
    this.calls = new SandboxCalls((frame) => this.transport.send(frame));
    this.renders = new SandboxRenderCalls((frame) =>
      this.transport.send(frame),
    );
    this.offMessage = transport.onMessage((m) => this.handle(m));
  }

  activate(
    pluginId: string,
    declared: PluginContributions,
    /** §394 — the claimed code block languages (`claimCodeBlocks`); absent without `codeblocks`. */
    codeBlockLangs?: CodeBlockLangClaim[],
    /**
     * §394 plan 0126 P11 — the panel ids declared in the manifest, granted or not; absent without
     * panels.
     */
    panelIds?: string[],
  ): Promise<PluginContributions> {
    this.declared = declared;
    return new Promise<PluginContributions>((resolve, reject) => {
      const send = () =>
        this.transport.send({
          ...(codeBlockLangs === undefined ? {} : { codeBlockLangs }),
          ...(panelIds === undefined ? {} : { panelIds }),
          pluginId,
          type: "activate",
        });
      const retry = setInterval(send, ACTIVATE_RETRY_MS);
      const timeout = setTimeout(() => {
        finish();
        reject(new Error(`Sandbox activate timed out for ${pluginId}`));
      }, ACTIVATE_TIMEOUT_MS);
      const finish = () => {
        clearInterval(retry);
        clearTimeout(timeout);
        this.activateSettle = null;
      };
      this.activateSettle = {
        reject: (e) => {
          finish();
          reject(e);
        },
        resolve: (c) => {
          finish();
          resolve(c);
        },
      };
      send();
    });
  }

  deliverEvent(event: string, args: unknown[]): void {
    if (!this.disposed)
      this.transport.send({ type: "deliverEvent", event, args });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Answer outstanding host requests BEFORE `deactivate` (§260 3c-2c code review,
    // MEDIUM-1). Answering matters because the awaiting promise lives in the SANDBOX,
    // so a dropped frame hangs the plugin's `await` instead of failing it — and the
    // client closes its transport the moment it sees `deactivate`
    // (`startSandboxClient`), which would drop exactly the frames this loop exists to
    // send. The original comment blamed `transport.close()` below for the ordering
    // constraint; the frame that actually stops delivery is `deactivate`.
    // (`answerHostRequest` skips ids already answered, e.g. timed out.)
    for (const requestId of [...this.inflightHost.keys()]) {
      this.answerHostRequest(requestId, {
        type: "hostResponse",
        requestId,
        ok: false,
        error: "Sandbox session disposed",
      });
    }
    this.transport.send({ type: "deactivate" });
    this.offMessage();
    this.activateSettle?.reject(new Error("Sandbox session disposed"));
    this.calls.dispose();
    this.renders.dispose();
    // Timers were cleared as each id was answered; anything still answered-but-held
    // only occupied a slot, and the slot dies with the session.
    for (const entry of this.inflightHost.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.inflightHost.clear();
    this.emitHandlers.clear();
    this.transport.close();
  }

  /**
   * §394 spec 0073 D11 ③ · D13 — a `data-action` click, a call like a command (`SandboxCalls`).
   * spec 0081 D10 — a code block's source rides the frame while it fits (`fitsInlineFrame`), as a
   * render's does; otherwise the frame goes without it, and it is held under the call's id for
   * `render_get_source` until the call settles.
   */
  invokeAction(target: RenderActionTarget, action: string): Promise<void> {
    if (this.disposed)
      return Promise.reject(new Error("Sandbox session disposed"));
    let release = () => {};
    return this.calls
      .start("actionResult", `action:${action}`, (id) => {
        const frame: ActionFrame = { action, id, target, type: "invokeAction" };
        if (
          target.kind !== "codeBlock" ||
          target.source === undefined ||
          fitsInlineFrame(frame)
        ) {
          return frame;
        }
        release = this.renders.hold(id, target.source);
        const { block, context, lang, path } = target;
        return {
          action,
          id,
          target: { block, context, kind: "codeBlock", lang, path },
          type: "invokeAction",
        };
      })
      .finally(() => release())
      .then(() => {});
  }

  invokeCommand(commandId: string, args: unknown[] = []): Promise<unknown> {
    if (this.disposed)
      return Promise.reject(new Error("Sandbox session disposed"));
    // §395 plan 0128 R10 — arguments travel now: the file tree menu's targets, and whatever a trusted
    // plugin's `commands.execute` passes. A function, a BigInt or a cycle is refused here, at once; any other value goes as `JSON.stringify` makes it —
    // sent, a BigInt or a cycle would reject inside tauri's `invoke`, which the send chain only logs, and
    // the call would wait out `CALL_TIMEOUT_MS`; a function would arrive as `null` (or vanish from an object).
    try {
      assertSerializable(args);
    } catch {
      return Promise.reject(
        new Error(
          `Sandbox command "${commandId}" was not sent: an argument holds a function, a BigInt or a cycle`,
        ),
      );
    }
    return this.calls.start("callResult", commandId, (callId) => ({
      type: "invokeCommand",
      callId,
      commandId,
      args,
    }));
  }

  onEmit(handler: (event: string, args: unknown[]) => void): () => void {
    this.emitHandlers.add(handler);
    return () => this.emitHandlers.delete(handler);
  }

  /** §394 spec 0073 D13 — ask the sandbox to draw one block; see `SandboxRenderCalls.start`. */
  renderCodeBlock(
    lang: string,
    source: string,
    info: CodeBlockInfo,
  ): Promise<RenderedContent> {
    if (this.disposed)
      return Promise.reject(new Error("Sandbox session disposed"));
    return this.renders.start(lang, source, info);
  }

  /**
   * §394 — the source of a render waiting for its answer, or of an action whose frame went without
   * it while that action runs, for `render_get_source`.
   */
  renderSource(id: string): string | undefined {
    return this.renders.source(id);
  }

  /**
   * Send the one response an id gets. Idempotent: whichever of {handler settles,
   * timeout, dispose} arrives second sees `answered` and drops out, so no id is ever
   * answered twice. Does NOT free the slot — see `inflightHost` and
   * `releaseHostRequest`.
   */
  private answerHostRequest(
    requestId: string,
    // Narrowed (3c-2c code review, LOW-2): this path consumes an in-flight entry, so
    // it must only ever emit the frame that answers one — not, say, a `deactivate`.
    msg: Extract<HostToSandbox, { type: "hostResponse" }>,
  ): void {
    const entry = this.inflightHost.get(requestId);
    if (!entry || entry.answered) return;
    entry.answered = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    this.transport.send(msg);
  }

  private handle(m: SandboxToHost): void {
    switch (m.type) {
      case "actionResult":
      case "callResult":
        this.calls.settle(m);
        break;
      case "activateError":
        this.activateSettle?.reject(new Error(m.error));
        break;
      case "emitEvent":
        this.emitHandlers.forEach((h) => h(m.event, m.args));
        break;
      case "hostRequest":
        this.onHostRequest(m.requestId, m.request);
        break;
      case "ready":
        if (!this.activateSettle || !this.declared) break; // late/duplicate ready
        this.registered = m.registered;
        this.validate(m.registered, this.declared);
        this.contributions = this.declared;
        this.activateSettle.resolve(this.declared);
        break;
      case "renderResult":
        this.renders.settle(m);
        break;
    }
  }

  private handleHostRequestRefusal(requestId: string, error: string): void {
    // Not routed through `answerHostRequest`: a refusal has no in-flight entry (that
    // is precisely why it is refused), so it answers directly.
    this.transport.send({ type: "hostResponse", requestId, ok: false, error });
  }

  private onHostRequest(requestId: string, request: SandboxHostRequest): void {
    if (this.disposed) return;
    if (!this.hostRequestHandler) {
      // Say so rather than dropping the frame: the plugin is awaiting a promise.
      this.handleHostRequestRefusal(
        requestId,
        "host-mediated services are not available to this plugin",
      );
      return;
    }
    if (this.inflightHost.has(requestId)) {
      this.handleHostRequestRefusal(
        requestId,
        `host request "${requestId}" is already in flight`,
      );
      return;
    }
    const service = serviceOf(request.kind);
    if (!service) {
      this.handleHostRequestRefusal(
        requestId,
        `unknown host service for request "${request.kind}"`,
      );
      return;
    }
    const budget = INFLIGHT_BUDGET[service];
    const inFlightForService = [...this.inflightHost.values()].filter(
      (e) => e.service === service,
    ).length;
    if (inFlightForService >= budget) {
      this.handleHostRequestRefusal(
        requestId,
        `too many "${service}" requests in flight (max ${budget}); ` +
          `a timed-out request still holds its slot until the handler settles`,
      );
      return;
    }
    const startTimer = () =>
      setTimeout(() => {
        this.answerHostRequest(requestId, {
          type: "hostResponse",
          requestId,
          ok: false,
          error: `Host request produced nothing for ${HOST_REQUEST_TIMEOUT_MS}ms`,
        });
      }, HOST_REQUEST_TIMEOUT_MS);
    const entry = { answered: false, service, timer: startTimer() };
    this.inflightHost.set(requestId, entry);
    // §385 — a person choosing is not the plugin running (spec 0061 §6): every call's timer stops.
    if (service === "prompt") this.calls.hold();

    const onToken = (token: string) => {
      // Compare the ENTRY, not just the id (3c-2c code review, MEDIUM-5): `requestId`
      // is sandbox-supplied, so a closure that trusts the id alone can deliver an old
      // stream's tokens under a newer request that reused it. Reference identity ties
      // each token to the request that actually started this handler.
      if (this.inflightHost.get(requestId) !== entry) return;
      // A token is proof of life, so the stall timer restarts (MEDIUM-4). Otherwise a
      // long completion that is streaming fine would be cut off at the bound.
      if (entry.answered) return;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = startTimer();
      // ‼️ SPLIT, because a frame is only safe while it is small (§260 Phase 4c security
      // review, LOW-4). A `hostStreamToken` is an object like every frame, so length alone
      // decides whether tauri parks it in the app-global channel-data queue — and a
      // provider's chunking is not ours to assume: Gemini emits one `part.text` per part,
      // which is far coarser than an SSE delta. Splitting keeps the whole class closed
      // instead of relying on every provider staying fine-grained.
      for (const piece of splitForFrame(token)) {
        this.transport.send({
          type: "hostStreamToken",
          requestId,
          token: piece,
        });
      }
    };
    // A handler that throws SYNCHRONOUSLY (rather than returning a rejected promise) would
    // otherwise skip the `.then`/`.finally` chain below entirely, leaving the slot taken and —
    // now that a prompt can hold this session's call timers — those timers held forever. Caught
    // here and turned into the same rejected promise, so every exit still takes the one road
    // `.finally` is.
    let settled: Promise<unknown>;
    try {
      settled = this.hostRequestHandler(request, onToken);
    } catch (err) {
      settled = Promise.reject(err);
    }
    settled
      .then(
        (value) =>
          this.answerHostRequest(requestId, {
            type: "hostResponse",
            requestId,
            ok: true,
            value,
          }),
        (err: unknown) =>
          this.answerHostRequest(requestId, {
            type: "hostResponse",
            requestId,
            ok: false,
            // §388 spec 0067 §10 · §394 spec 0081 D9 — a listed refusal code crosses as a field so
            // the plugin can branch on it, judged per service: from `editor` only an editor
            // refusal's code, from `render` only a code block refusal's. Each list is its API's
            // contract, so a failure from any other service — or a code from the other list —
            // crosses as text only, whatever its thrown value carries.
            ...(service === "editor"
              ? codeOf(err, isEditorRefusalCode)
              : service === "render"
                ? codeOf(err, isCodeBlockRefusalCode)
                : {}),
            // ‼️ TRUNCATED (§260 Phase 4c security review, MEDIUM-2). This was the last
            // uncapped object-shaped frame: an `ai` rejection carries the PROVIDER's error
            // text, and `llm/claude.rs` builds it as `HTTP {status}: {body}` from the whole
            // response body — a gateway's HTML error page clears 8 KiB easily, and a plugin
            // can provoke one. Over that threshold the frame enters the app-global
            // channel-data queue, which is exactly the disclosure this phase closed
            // everywhere else. A refusal only has to be legible.
            error: truncateForFrame(
              err instanceof Error ? err.message : String(err),
            ),
          }),
      )
      // Settling — not answering — is what frees the slot, so the bound tracks live
      // provider work. `finally` so a handler that throws still releases. A prompt's settle is
      // also the one road every prompt exit takes, so the command timers resume here — by
      // construction, not per exit path (§385 spec 0061 §6).
      .finally(() => {
        this.releaseHostRequest(requestId);
        if (service === "prompt") this.calls.resume();
      });
  }

  /** Give up the slot: the handler is done, however it ended. */
  private releaseHostRequest(requestId: string): void {
    const entry = this.inflightHost.get(requestId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.inflightHost.delete(requestId);
  }

  private validate(
    report: SandboxRegisteredReport,
    declared: PluginContributions,
  ): void {
    const declaredIds = new Set((declared.commands ?? []).map((c) => c.id));
    for (const id of report.commands) {
      if (!declaredIds.has(id))
        logger.warn(`[Sandbox] plugin bound undeclared command "${id}"`);
    }
    for (const id of declaredIds) {
      if (!report.commands.includes(id))
        logger.warn(`[Sandbox] declared command "${id}" was not registered`);
    }
  }
}

/**
 * How much of a frame's variable-length text may cross (§260 Phase 4c security review).
 *
 * Well under tauri's 8 KiB channel-data threshold rather than at it: a frame carries its
 * envelope too (`type`, `requestId`), and a bound that has to be re-derived every time a
 * field is added is a bound that will one day be wrong. What rides these is a refusal
 * message or one streamed chunk, and neither needs more.
 */
export const MAX_FRAME_TEXT_CHARS = 4096;

/** A thrown value's refusal code as a frame field, or nothing when `listed` does not accept it. */
function codeOf(
  err: unknown,
  listed: (value: unknown) => value is string,
): { code?: string } {
  const code = (err as null | undefined | { code?: unknown })?.code;
  return listed(code) ? { code } : {};
}

/** One chunk per frame, each safely under the threshold. Never empty — `""` still answers. */
export function splitForFrame(text: string): string[] {
  if (text.length <= MAX_FRAME_TEXT_CHARS) return [text];
  const pieces: string[] = [];
  for (let i = 0; i < text.length; i += MAX_FRAME_TEXT_CHARS) {
    pieces.push(text.slice(i, i + MAX_FRAME_TEXT_CHARS));
  }
  return pieces;
}

/** A message clipped to one frame, marked so a reader knows it was cut. */
export function truncateForFrame(text: string): string {
  return text.length <= MAX_FRAME_TEXT_CHARS
    ? text
    : `${text.slice(0, MAX_FRAME_TEXT_CHARS)}… (truncated)`;
}
