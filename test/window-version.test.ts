import assert from "node:assert/strict";
import { test } from "node:test";

import { type Files, windowNote } from "../scripts/window-version.ts";

const files = (version: string, init = "a", more: Record<string, string> = {}): Files =>
  new Map(Object.entries({ "plugin.toml": `id = "x"\nversion = "${version}"\ncontract = "1.22"\n`, "init.js": init, ...more }).map(([name, text]) => [name, Buffer.from(text)]));

test("the window half's version is raised when it changed, and only then", () => {
  const last = files("0.1.9");
  assert.match(windowNote(last, files("0.1.9")), /without asking/);
  // Raised for nothing, or lowered: everyone would be asked.
  for (const version of ["0.1.10", "0.1.8"]) assert.throws(() => windowNote(last, files(version)), /didn't change.*back to 0\.1\.9/);
  for (const version of ["0.1.10", "0.2.0", "1.0.0"]) assert.match(windowNote(last, files(version, "b")), /asks you to enable/);
  for (const version of ["0.1.9", "0.1.8", "0.0.99"]) assert.throws(() => windowNote(last, files(version, "b")), /changed \(init\.js\).*above 0\.1\.9/);
  // A file more or less, and the rest of the manifest, count too.
  assert.throws(() => windowNote(last, files("0.1.9", "a", { "new.js": "" })), /new\.js/);
  assert.throws(() => windowNote(files("0.1.9", "a", { "old.js": "" }), last), /old\.js/);
  const manifest = files("0.1.9", "a", { "plugin.toml": 'id = "x"\nversion = "0.1.9"\ncontract = "1.23"\n' });
  assert.throws(() => windowNote(last, manifest), /plugin\.toml/);
  assert.match(windowNote(null, last), /asks you to enable/);
  assert.throws(() => windowNote(null, files("new")), /no version/);
});
