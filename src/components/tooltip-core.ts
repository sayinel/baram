// The hover label's timing and its one-pill-at-a-time rule, in one place.
//
// `Tooltip.tsx` is the React trigger; `attachTooltip` below is the same thing for chrome that
// builds its own DOM (a plain ProseMirror NodeView — see `code-block-node-view.ts`). They MUST
// share this module's state rather than each keeping its own: the warm window is a property of
// the pointer's journey across the app, and the single-pill slot is what stops a React pill and
// an imperative pill painting on top of each other. Two copies of these four bindings would be
// two independent answers to both questions.
import type { Placement } from "@floating-ui/dom";

import { computePosition, flip, offset, shift } from "@floating-ui/dom";

/** How long the pointer rests on a trigger before its label appears. */
export const SHOW_DELAY_MS = 150;

/**
 * How long after one label hides the next one opens instantly.
 *
 * Without it, sweeping down a column of icons re-pays the delay at every stop, and a rail of
 * fifteen unlabeled icons stays unreadable no matter how short that delay is. With it the
 * label reads as one thing that re-titles itself as the pointer moves — which is what the
 * editors this bar is modelled on do.
 */
export const WARM_WINDOW_MS = 500;

/** Gap between the trigger and the pill. */
export const OFFSET_PX = 8;

/** What {@link attachTooltip} needs from its caller. */
export interface AttachTooltipOptions {
  /**
   * Read at every show rather than captured once: chrome built imperatively does not re-render
   * when the locale changes, so a string captured at attach time would be the language the
   * document was opened in.
   */
  label: () => string;
  placement?: Placement;
}

/** One imperative pill: the delay, the shared slot, the DOM node and its Escape key. */
export interface Pill {
  hide(): void;
  /** True while a `show` waits out the delay; false once its pill appears or the show is dropped. */
  isPending(): boolean;
  /** True once the pill is in the document; false while it waits out the delay. */
  isShowing(): boolean;
  /** Place the pill again — its anchor moved. Does nothing unless a pill is showing. */
  reposition(): void;
  /**
   * Arm a pill for `anchor`: it appears after the delay, or at once inside the warm window. `text` is
   * read when the pill appears, and an empty string shows nothing. Replaces this handle's pending or
   * showing pill.
   */
  show(anchor: HTMLElement, text: () => string, options?: PillOptions): void;
}

/** What {@link Pill.show} takes besides the anchor and the words. */
export interface PillOptions {
  /** A class beside `tooltip` on the pill. */
  className?: string;
  /**
   * Where the pill goes when `placement` does not fit, tried in order. A placement on the other
   * axis is taken only when the pill fits on neither side of its preferred axis; sticking out
   * along the anchor (above or below it, for a side placement) is left to `shift`. Left out,
   * floating-ui's default applies: the opposite side.
   */
  fallbackPlacements?: Placement[];
  /** Defaults to "top". */
  placement?: Placement;
}

/**
 * When the last visible tooltip hid, shared by every trigger — see the file header.
 */
let lastHiddenAt = 0;

/**
 * The one trigger currently showing a pill, so a second one can evict it.
 *
 * Shared because the defect it fixes is inherently cross-instance: focus an icon with the
 * keyboard and then hover a different one, and the focused trigger receives neither `blur` nor
 * `pointerleave` — nothing local to it can know it should stop. Two pills then paint in the same
 * column about 44px apart, which reads as a rendering bug rather than as two labels.
 */
let currentOwner: null | { hide: () => void; token: object } = null;

/**
 * Give a label to an element that is not a React trigger, and hand back its detach.
 *
 * Everything about the timing comes from this module, so an imperative trigger behaves exactly
 * like a `<Tooltip>` one — including being evicted by, and evicting, React pills.
 */
export function attachTooltip(
  el: HTMLElement,
  { label, placement = "top" }: AttachTooltipOptions,
): () => void {
  const pill = createPill();
  /** See `Tooltip.tsx`'s `pressedRef`: suppresses the focus a press delivers, and only that. */
  let pressed = false;
  let pressTimer: null | ReturnType<typeof setTimeout> = null;

  const hide = () => {
    pill.hide();
  };

  const show = () => {
    if (pressed || pill.isShowing()) return;
    // The accessible name is refreshed here, not at attach: the pill is only in the DOM while
    // it shows, so without a name on the trigger an icon-only button is nameless to a screen
    // reader for all the time it is not hovered.
    const text = label();
    if (!text) return;
    el.setAttribute("aria-label", text);
    pill.show(el, label, { placement });
  };

  const onPointerDown = () => {
    pressed = true;
    if (pressTimer !== null) clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressTimer = null;
      pressed = false;
    }, 0);
    hide();
  };

  el.addEventListener("pointerenter", show);
  el.addEventListener("pointerleave", hide);
  el.addEventListener("focus", show);
  el.addEventListener("blur", hide);
  el.addEventListener("pointerdown", onPointerDown);

  return () => {
    el.removeEventListener("pointerenter", show);
    el.removeEventListener("pointerleave", hide);
    el.removeEventListener("focus", show);
    el.removeEventListener("blur", hide);
    el.removeEventListener("pointerdown", onPointerDown);
    if (pressTimer !== null) clearTimeout(pressTimer);
    // `hide` takes the keydown listener with it, if this trigger had a pill up.
    hide();
  };
}

/**
 * Claim the slot at the moment a pill actually appears.
 *
 * ‼️ NOT at schedule time. Evicting the previous owner when the timer is armed would blank the
 * label the pointer is leaving 150ms before the next one arrives — a flash of nothing on every
 * cold move, which is the exact feeling {@link WARM_WINDOW_MS} exists to remove.
 */
export function claimPill(token: object, hide: () => void): void {
  if (currentOwner && currentOwner.token !== token) currentOwner.hide();
  currentOwner = { hide, token };
}

/**
 * Make one pill that is driven by hand. Each handle has its own slot token, so two handles evict
 * one another, and `<Tooltip>` pills, like any two triggers.
 */
export function createPill(): Pill {
  const token = {};
  let pill: HTMLDivElement | null = null;
  let anchor: HTMLElement | null = null;
  let placement: Placement = "top";
  let fallbackPlacements: Placement[] | undefined;
  let timer: null | ReturnType<typeof setTimeout> = null;
  let releasePlacement: (() => void) | null = null;

  const hide = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    releasePlacement?.();
    releasePlacement = null;
    if (pill) {
      stampHidden();
      pill.remove();
      pill = null;
      document.removeEventListener("keydown", onKeyDown);
    }
    anchor = null;
    releasePill(token);
  };

  const reveal = (
    target: HTMLElement,
    text: () => string,
    className: string | undefined,
  ) => {
    const words = text();
    if (!words) return;
    claimPill(token, hide);
    anchor = target;
    pill = document.createElement("div");
    pill.className = className ? `tooltip ${className}` : "tooltip";
    pill.setAttribute("role", "tooltip");
    pill.textContent = words;
    document.body.append(pill);
    releasePlacement = placePill(target, pill, placement, fallbackPlacements);
    // ‼️ Registered HERE, not when a handle is made, and this is a performance property rather
    // than tidiness. Each code block in the document makes two handles: its view calls
    // `attachTooltip` itself (`code-block-node-view.ts`) and through `createCodeBlockCopyButton`
    // (`code-block-copy-button.ts`) — the two `attachTooltip(` call sites outside tests and this
    // file, counted 2026-12-11. Binding at attach would put 2N document-level keydown listeners
    // in front of every keystroke for N code blocks — against a 16ms typing budget, in a file
    // that can hold hundreds of code blocks. At most one pill exists at a time (the shared slot
    // guarantees it), so at most one listener should.
    document.addEventListener("keydown", onKeyDown);
  };

  // WCAG 1.4.13 Dismissible — hover content must be dismissible without moving the pointer.
  // Bound only while a pill is up; `reveal` says why.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") hide();
  };

  return {
    hide,
    isPending: () => timer !== null,
    isShowing: () => pill !== null,
    reposition: () => {
      if (!pill || !anchor) return;
      releasePlacement?.();
      releasePlacement = placePill(anchor, pill, placement, fallbackPlacements);
    },
    show: (target, text, options = {}) => {
      hide();
      placement = options.placement ?? "top";
      fallbackPlacements = options.fallbackPlacements;
      if (isWarm()) {
        reveal(target, text, options.className);
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        reveal(target, text, options.className);
      }, SHOW_DELAY_MS);
    },
  };
}

/** Whether a label may open with no delay because another one just closed. */
export function isWarm(): boolean {
  return Date.now() - lastHiddenAt < WARM_WINDOW_MS;
}

/**
 * Put the pill where floating-ui says, and fade it in. Returns a cancel for the pending
 * measurement — a trigger can stop showing before the promise lands.
 *
 * The fade lives here rather than in CSS because the pill starts transparent at the origin, so
 * a frame at (0, 0) is never painted and the same property that hides it fades it in.
 */
export function placePill(
  trigger: HTMLElement,
  floating: HTMLElement,
  placement: Placement,
  fallbackPlacements?: Placement[],
): () => void {
  let cancelled = false;
  void computePosition(trigger, floating, {
    middleware: [
      offset(OFFSET_PX),
      fallbackPlacements
        ? flip({ crossAxis: "alignment", fallbackPlacements })
        : flip(),
      shift({ padding: OFFSET_PX }),
    ],
    placement,
    // Must match `position: fixed` in tooltip.css. Left at the default "absolute", floating-ui
    // resolves the offset parent to the window and ADDS window scroll to the result — inert
    // only while base.css keeps html/body/#root at overflow: hidden.
    strategy: "fixed",
  }).then(({ x, y }) => {
    if (cancelled || !floating.isConnected) return;
    floating.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    floating.style.opacity = "1";
  });
  return () => {
    cancelled = true;
  };
}

/**
 * ‼️ Compare-and-clear, never an unconditional clear. An earlier trigger's late hide (Escape,
 * a delayed blur, an unmount) would otherwise wipe the NEWER owner's slot, after which the next
 * show evicts nobody and two pills are back — intermittently, which is the worst version.
 */
export function releasePill(token: object): void {
  if (currentOwner?.token === token) currentOwner = null;
}

/**
 * Start the warm window. Called only when a pill that was actually VISIBLE goes away — a hover
 * that left before the delay elapsed must leave the next trigger cold.
 */
export function stampHidden(): void {
  lastHiddenAt = Date.now();
}
