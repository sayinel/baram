---
title: "코드 블록 원문 고치기"
sourceHash: "a2d1dda9efe9"
---

코드 블록을 그리는 플러그인([코드 블록 렌더러](/ko/docs/plugin-dev/code-blocks/) 참조)은 사용자가 그림 안의
컨트롤을 누를 때 그 블록의 글도 바꿀 수 있습니다 — 카운터의 `+`, 줄을 정렬하는 버튼, 항목을 끝냄으로 표시하는
버튼 같은 것입니다. 클릭이 블록을 가리키고, 호출 하나가 노트에서 그 글을 바꿉니다.

## 클릭으로 (`codeblocks` 필요)

`data-action` 클릭([클릭](/ko/docs/plugin-dev/code-blocks/#클릭) 참조)은 `onAction` 핸들러에 이름과 블록의
`info` 말고도 두 필드를 줍니다. `block`은 누른 블록을 가리키는 불투명한 토큰이고, `source`는 클릭 순간의
블록의 글입니다. 토큰과 새 글을 `setSource`에 넘기십시오.

```typescript
setSource(block: string, source: string): Promise<void>;

// RenderedAction = CodeBlockInfo & { action: string; block: string; source: string }
```

`setSource`는 두 티어 모두 `ctx.codeBlocks`에 있으므로 필요한 권한은 `codeblocks` 하나입니다 — `editor`는
필요 없습니다. 토큰은 클릭에서만 나오고 렌더 함수는 토큰을 받지 못합니다. 그래서 `setSource`는 사용자가 안을
누른 블록에만 닿습니다.

글이 숫자인 ```` ```count ```` 블록을, 하나를 더하는 `+`와 함께 그리는 예입니다 — `count`는
`contributions.codeBlocks`에 선언해 둡니다.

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

새 글은 토큰이 나올 때의 글인 `action.source`에서 만드십시오. 그 뒤로 블록이 바뀌었으면 쓰기는 보지 못한
글에 적용되지 않고 거부됩니다.

## 바뀌는 것

`setSource`는 블록의 글만 바꿉니다. 블록의 언어는 그대로이고 노트의 나머지도 그대로입니다. `""`는 블록을
비웁니다 — 여전히 그 언어의 코드 블록입니다.

쓰기는 그 자체로 실행 취소 한 단계이고, 그 앞뒤에서 사용자가 입력한 것과 섞이지 않습니다. 노트의 탭에서는
입력과 같은 편집입니다 — 탭을 저장 안 됨으로 표시하고, 자동 저장은 이것을 입력과 똑같이 다룹니다. 그다음
Baram은 입력한 뒤처럼 새 글로 블록을 다시 그립니다.

fence는 Baram이 노트를 저장할 때 씁니다. 글에 백틱이 셋 이상 이어진 곳이 있으면 — 예를 들어 ```` ``` ```` 줄 —
fence를 가장 긴 연속보다 백틱 하나 길게 쓰므로, 노트를 다시 읽어도 그 글을 담은 블록 하나입니다.

## 블록 토큰의 수명

토큰 하나로 한 번 쓸 수 있습니다. 성공한 `setSource`는 토큰을 끝내고, 거부된 것은 토큰을 그대로 둡니다.
토큰은 다음 때에도 끝납니다.

- **action이 끝날 때** — 모든 핸들러가 끝났거나 시간 한도가 지났을 때입니다. 한도는 30초입니다. trusted
  티어에서는 클릭부터 흐릅니다. sandboxed 티어에서는 명령의 것처럼 흐릅니다 — 클릭부터 흐르고,
  [선택창이나 입력창](/ko/docs/plugin-dev/context-prompts/)이 열린 동안 멈추며, 닫히면 다시 30초부터 흐릅니다.
- **플러그인이 내려갈 때** — 예를 들어 끄거나 다시 불러올 때입니다.
- **플러그인의 17번째 살아 있는 토큰이 나올 때.** 한 플러그인은 최대 16개를 가지고, 17번째가 가장 오래된
  것을 끝냅니다.

`setSource`는 핸들러 안에서 부르고 `await`하십시오. action이 끝난 뒤에 Baram에 닿는 호출은
`block-expired`이고, 타이머에서 부르거나 핸들러가 기다리지 않은 promise에서 부른 호출은 그만큼 늦게 닿을 수
있습니다. 모든 `onAction` 핸들러가 같은 `block`을 받으므로, 그중 하나가 쓰고 나면 다른 핸들러가 그것으로 부른
`setSource`도 `block-expired`입니다.

블록 토큰은 선택의 `ref`가 아닙니다. `ctx.editor`는 그것을 `replace`로 받으면 `ref-unknown`으로 거부하고,
`setSource`는 `ref`를 `block-expired`로 거부합니다.

## 거부

거부된 `setSource`는 `CodeBlockRefusal`로 옵니다 — `code`(`CodeBlockRefusalCode`)가 이유를 말하는 `Error`이고,
메시지는 `codeBlocks.setSource: ` 뒤에 아래 이유가 붙습니다. 메시지가 아니라 `code`로 가르십시오.

| `code` | 메시지의 이유 |
|---|---|
| `block-changed` | `the block changed after the click` — 예를 들어 사용자가 블록에 입력했거나, 언어를 바꿨거나, 블록을 지웠습니다 |
| `block-expired` | `the block's token is unknown or has ended — its action is over, it was used, the plugin unloaded, the plugin's 17th live token ended it, or it is another plugin's` |
| `other-document` | `the block's note is not the active tab, or the note was loaded again after the click` — 예를 들어 소스 모드로 갔다 돌아오면 에디터가 노트를 다시 불러옵니다 |
| `not-editable` | `the block's editor cannot be edited` — 예를 들어 빠른 캡처가 닫혔습니다 |
| `surface-blocked` | `ctx.editor`가 자기 `surface-blocked`에 주는 이유 — 열린 파일이 없거나, 활성 탭이 마크다운이 아니거나, 소스 모드이거나, 아직 불러오는 중이거나 전환 중입니다 |

사용자의 글이 이깁니다. 이 가운데 무엇이 오든 자기 언어로 `invalidate`를 부르고 사용자에게는 아무것도 알리지
마십시오. 블록이 지금 담은 글로 다시 그려지고, 사용자는 다시 누를 수 있습니다.

`code`가 없는 오류는 다른 데서 온 것입니다. sandboxed 티어는 `length`(UTF-16 코드 단위 수)가 65,536을 넘는
`source`, 형식이 틀린 `block`, 네 개가 처리 중일 때 보낸 다섯 번째 코드 블록 요청(`invalidate`도 하나를
보냅니다), 시간이 초과된 요청을 `code` 없이 거부합니다. 문자열이 아닌 `source`도 두 티어 모두 그렇습니다 —
trusted 티어에서는 `TypeError`이고, 이 티어에는 길이 제한이 없습니다. 이런 오류는 다시 던지십시오. 핸들러의
실패는 로그에 남고 사용자에게는 아무것도 보이지 않습니다.

Baram 저장소의 예제 플러그인 `examples/plugins/tally-block`은 `name: number` 줄로 된 ```` ```tally ```` 블록을
빼기 버튼과 더하기 버튼과 함께 그립니다. 클릭하면 그 줄의 숫자를 고쳐 쓰고, 거부되면 블록을 다시 그립니다.

## 쓸 수 있는 곳

토큰은 블록을 그린 에디터와, 클릭할 때 그 에디터가 담고 있던 탭을 기억합니다. `setSource`는 다음 자리에서
씁니다.

- **활성 탭의 노트.** 노트의 탭을 떠나면 쓰기는 `other-document`로 거부됩니다. 그 탭이 다시 활성일 때,
  Baram이 클릭할 때의 문서를 아직 지니고 있으면 바뀌지 않은 블록에 쓰는 것은 성공하고 — 예를 들어 큰 노트는
  에디터를 지닐 수 있습니다 — 그렇지 않으면 `other-document`입니다.
- **빠른 캡처 창.** 탭이 열려 있든 없든, 활성 탭이 무엇을 담았든 씁니다. 창이 닫힌 뒤에는 그 토큰이
  `not-editable`입니다.

노트의 블록이면 `surface-blocked`가 `other-document`보다 먼저입니다. 열린 파일이 없거나, 활성 탭이 마크다운이
아니거나, 소스 모드이거나, 아직 불러오는 중이거나 전환 중이면, 활성 탭이 어떤 노트를 담았든 쓰기는
`surface-blocked`입니다. 그 밖의 에디터에 있는 블록은 `not-editable`입니다.

## 버전 하한

`setSource`와 action의 `block`·`source`는 `context.codeBlocks`보다 새것입니다. `engines.baram`을 릴리스 노트에
`setSource`가 처음 실린 버전으로 적으십시오 — [버전 하한](/ko/docs/plugin-dev/manifest/#버전-하한)을 보십시오.
`context.codeBlocks`가 있는 그보다 옛 앱에서는 `ctx.codeBlocks.setSource`가 `undefined`이고 action에 `block`과
`source`가 없습니다.
