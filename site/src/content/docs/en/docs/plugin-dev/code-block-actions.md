---
title: "Rewriting a code block's source"
---

A plugin that draws a code block (see [Code block renderers](/en/docs/plugin-dev/code-blocks/))
can also change the block's text when the user clicks a control in the drawing — a counter's
`+`, a button that sorts the lines, one that ticks an item off. The click names the block, and
one call replaces its text in the note.

## From a click (requires `codeblocks`)

A `data-action` click (see [Clicks](/en/docs/plugin-dev/code-blocks/#clicks)) gives your
`onAction` handlers two fields besides the name and the block's `info`: `block`, an opaque token
that names the clicked block, and `source`, the block's text at the click. Hand the token and
the new text to `setSource`:

```typescript
setSource(block: string, source: string): Promise<void>;

// RenderedAction = CodeBlockInfo & { action: string; block: string; source: string }
```

`setSource` is part of `ctx.codeBlocks` in both tiers, so `codeblocks` is the only capability it
needs — not `editor`. Only a click issues a token, and a render function gets none: `setSource`
reaches a block only after the user has clicked in it.

A ```` ```count ```` block whose text is a number, drawn with a `+` that adds one — with `count`
declared in `contributions.codeBlocks`:

```typescript
ctx.codeBlocks.register("count", (source) => ({
  html: `<b>${Number(source)}</b> <button data-action="inc">+</button>`,
}));
ctx.codeBlocks.onAction(async (action) => {
  if (action.lang !== "count" || action.action !== "inc") return;
  const n = Number(action.source);
  if (!Number.isSafeInteger(n)) return;
  try {
    await ctx.codeBlocks.setSource(action.block, String(n + 1));
  } catch (error) {
    if (typeof (error as { code?: unknown } | null)?.code !== "string") throw error;
    ctx.codeBlocks.invalidate("count");
  }
});
```

Build the new text from `action.source`, the text the token was issued for: if the block has
changed since, the write is refused rather than applied to text you did not see.

## What changes

`setSource` replaces the block's text and nothing else: the block keeps its language, and the
rest of the note is untouched. `""` leaves the block empty — still a code block of your
language.

The write is one undo step of its own, apart from the user's typing on either side of it. In a
note's tab it is an edit as typing is: it marks the tab unsaved, and auto-save treats it as it
treats typing. Baram then draws the block again as it does after typing, from the new text.

Baram writes the fences when it saves the note. If your text holds a run of three or more
backticks — a ```` ``` ```` line, say — the fence is one backtick longer than the longest run, so
the note reads back as one block holding your text.

## How long a block token lives

A token is good for one write: a `setSource` that succeeds ends it, and one that is refused
leaves it as it was. It also ends:

- **When the action ends** — every handler has settled, or the time limit has passed. The limit
  is 30 seconds. In the trusted tier it runs from the click. In the sandboxed tier it runs as a
  command's does: from the click, stopped while a [prompt](/en/docs/plugin-dev/context-prompts/)
  is open, and from 30 seconds again when the prompt closes.
- **When the plugin unloads** — it is turned off or reloaded, for example.
- **When the plugin's 17th live token is issued.** A plugin holds at most 16; the 17th ends the
  oldest.

Call `setSource` inside the handler and `await` it: a call that reaches Baram after the action has
ended is `block-expired`, and one made from a timer or from a promise the handler did not wait
for can arrive that late. Every `onAction` handler gets the same `block`, so once one of them has
written, the others' `setSource` with it is `block-expired` too.

A block token is not a selection `ref`: `ctx.editor` refuses it as a `replace` with
`ref-unknown`, and `setSource` refuses a `ref` with `block-expired`.

## Refusals

A refused `setSource` rejects with a `CodeBlockRefusal`: an `Error` whose `code` (a
`CodeBlockRefusalCode`) says why, and whose message is `codeBlocks.setSource: ` followed by the
reason below. Branch on `code`, not on the message.

| `code` | Reason in the message |
|---|---|
| `block-changed` | `the block changed after the click` — the user typed in it, changed its language or deleted it, for example |
| `block-expired` | `the block's token is unknown or has ended — its action is over, it was used, the plugin unloaded, the plugin's 17th live token ended it, or it is another plugin's` |
| `other-document` | `the block's note is not the active tab, or the note was loaded again after the click` — switching to source mode and back loads it again, for example |
| `not-editable` | `the block's editor cannot be edited` — Quick Capture has closed, for example |
| `surface-blocked` | the reason `ctx.editor` gives for its own `surface-blocked`: no file is open, the active tab is not markdown, it is in source mode, or it is still loading or being switched to |

The user's text wins. On any of these, call `invalidate` with your language and tell the user
nothing: the block is drawn again from the text it holds now, and the user can click again.

An error without a `code` is something else. The sandboxed tier rejects without one a `source`
longer than 65,536 UTF-16 code units (its `length`), a malformed `block`, a fifth code block
request while four are in flight (`invalidate` sends one too), and a request that times out. In
both tiers a `source` that is not a string is one — a `TypeError` in the trusted tier, which has
no length limit. Throw such an error on: a handler's failure is logged, and the user sees nothing.

The example plugin `examples/plugins/tally-block` in the Baram repository draws
```` ```tally ```` blocks of `name: number` lines with a minus and a plus button; a click rewrites
that line's number, and a refusal draws the block again.

## Where it works

A token remembers the editor that drew its block and the tab it held at the click. `setSource`
writes:

- **In a note in the active tab.** Leave the note's tab and the write is refused
  `other-document`. Once its tab is active again, a write to the unchanged block succeeds if
  Baram still holds the document it had at the click — a large note can keep its editor, for
  one — and is `other-document` otherwise.
- **In the Quick Capture window**, whether or not a tab is open and whatever the active tab
  holds. Once the window has closed, its tokens are `not-editable`.

For a note's block, `surface-blocked` comes before `other-document`: while no file is open, or
the active tab is not markdown, is in source mode, or is still loading or being switched to, the
write is `surface-blocked`, whichever note the active tab holds. A block in any other editor is
`not-editable`.

## Version floor

`setSource` and the action's `block` and `source` are newer than `context.codeBlocks`. Set
`engines.baram` to the first release whose notes list `setSource` — see
[Version floor](/en/docs/plugin-dev/manifest/#version-floor). On an older app that has
`context.codeBlocks`, `ctx.codeBlocks.setSource` is `undefined` and an action carries no `block`
or `source`.
