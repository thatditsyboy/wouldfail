<!-- wouldfail:sticky -->
### wouldfail: PASS 🟢 · test strength 4/5 (80%)

We made 5 small breaks in the code this PR changed. Tests caught 4. Passes at 80%. 1 likely equivalent, not scored.

**Not noticed: code was broken and no test failed (1 survived, 0 on lines no test runs)**
| Status | Where | Change | Tests that ran |
|---|---|---|---|
| survived | [`src/retry.ts:9`](https://github.com/octo/retry/blob/dddddddddddddddddddddddddddddddddddddddd/src/retry.ts#L9) | `const raw = baseMs * 2 ** attempt;` → `const raw = baseMs / 2 ** attempt;` | `src/retry.test.ts` |

<details><summary>More: 1 test stubs · 1 likely equivalent</summary>

Test stub for `src/retry.test.ts` (vitest):

```ts
// Once at the top of the file, if it is not there yet: import { expect, it } from "vitest";
it("the exact value of baseMs * 2 ** attempt with a non-trivial 2 ** attempt (not 0/1)", () => {
  // wouldfail: no test noticed src/retry.ts:9: const raw = baseMs * 2 ** attempt;  ->  const raw = baseMs / 2 ** attempt;
  // Call the code so that this break changes the result, then assert the exact value:
  // expect(actual).toEqual(expected);
  throw new Error("wouldfail stub: write this test");
});
```


- likely equivalent: `src/retry.ts:11` boundary `pattern:clamp`

</details>

`main...feature` · seed 42 · wouldfail `0.0.0` · gate · [What does this mean?](https://github.com/thatditsyboy/wouldfail/blob/main/docs/reading-the-report.md) · [False positive?](https://github.com/thatditsyboy/wouldfail/blob/main/docs/suppressing.md) · [Report an issue](https://github.com/thatditsyboy/wouldfail/issues/new/choose)
