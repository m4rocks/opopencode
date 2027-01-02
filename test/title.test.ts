import assert from "node:assert/strict";
import test from "node:test";

import { nameSession } from "../src/title.ts";

const PLACEHOLDER = "New session - 2027-01-02T13:43:54.457Z";
/** What a session is called after its first step. */
async function named(title: string | undefined, messages: any[], meanwhile?: string) {
  const session: any = { id: "ses_x", title };
  await nameSession({ session: {
    get: async () => ({ ...session }),
    context: async () => { if (meanwhile !== undefined) session.title = meanwhile; return messages; },
    update: async (input: any) => { session.title = input.title; },
  } }, "ses_x");
  return session.title;
}
const said = (text: string) => [{ type: "synthetic", text: "a notice" }, { type: "user", text }, { type: "user", text: "and this" }];

test("a session an app made with a placeholder for a title is named after its first message", async () => {
  assert.equal(await named(PLACEHOLDER, said("add this please\n\nto the skills. push straight to main and wrap up.")), "add this please to the skills. push straight to main and wra");
});

test("a name somebody chose stays, and OpenCode names those it knows as new", async () => {
  for (const title of [undefined, "Mine", "New session - about titles", `${PLACEHOLDER} (fork)`]) assert.equal(await named(title, said("hello")), title);
  assert.equal(await named(PLACEHOLDER, said("hello"), "Mine"), "Mine");
  // Only a file or a skill, so there are no words to name it after.
  assert.equal(await named(PLACEHOLDER, said(" ")), PLACEHOLDER);
});
