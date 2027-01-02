import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

type Json = any;
const module: Json = {};
new Function("module", readFileSync(new URL("../gui/limits.js", import.meta.url), "utf8"))(module);

/** What the sidebar says and draws for one plan: its texts, and the bars of each meter. */
function sidebar(showLeft: boolean | undefined) {
  const texts: string[] = [], labels: string[] = [], bars: number[][] = [];
  const ui = new Proxy({}, { get: (_, kind) => (first: Json) => {
    if (kind === "text") texts.push(first);
    if (kind === "canvas") { labels.push(first.label); bars.push(first.shapes.map((shape: Json) => (shape.rect[2] < 2 ? shape.rect[0] : shape.rect[2]))); }
    return {};
  } });
  let slot: Json;
  const window = { label: "Week", used: 30, resetsAt: null, minutes: 1, ahead: 10 };
  module.exports.setup({ AddSlot: (each: Json) => { slot = each; } }, {
    ui, attempt: (run: Json) => run, changed: { Fire() {} }, shown: { Get: () => ({}) }, left: String, weak: String, title: String, here: () => ({ server: "a" }), home: () => ({ server: "a" }),
    state: { limits: [{ id: "claude", name: "Claude", windows: [window] }], away: null, ...(showLeft === undefined ? {} : { settings: { showLeft } }) }, Tabs: { Changed: { Connect() {} } },
  });
  slot.render({ Handler: (run: Json) => run });
  return { texts, labels, bars: bars[0] };
}

test("the sidebar shows what is used, or what is left", () => {
  // The whole bar, its filled part, and the tick for even spending.
  for (const before of [undefined, false]) {
    const used = sidebar(before);
    assert.deepEqual([used.labels[0], used.bars], ["30% used", [100, 30, 19.4]]);
    assert.ok(used.texts.includes("30%") && used.texts.includes("30% used"));
  }
  const left = sidebar(true);
  assert.deepEqual([left.labels[0], left.bars], ["70% left", [100, 70, 79.4]]);
  assert.ok(left.texts.includes("70%") && left.texts.includes("70% left") && !left.texts.some((text) => String(text).includes("used")));
});
