/** An Agent's reply with a change to a file (假資料). */
export const mockDiffReply = ['稅率改成照國家查（假資料）：', [
  '```diff', 'diff --git a/src/total.ts b/src/total.ts', '--- a/src/total.ts', '+++ b/src/total.ts', '@@ -1,16 +1,17 @@',
  ...Array.from({ length: 13 }, (_, at) => ` const fake${String(at + 1)} = ${String(at + 1)};`),
  '-const tax = 0.05;',
  '+const tax = rate(country); // FAKE: the rate comes from the table of countries, so a new country needs no new code here',
  '+const fee = 0;', ' const total = price * (1 + tax) + fee;', ' return total;', '```',
].join('\n'), '還沒有套用。'].join('\n\n');
