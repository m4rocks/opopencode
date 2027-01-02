import assert from "node:assert/strict";
import test from "node:test";

import { KINDS } from "../src/acp.ts";
import { addAgents, problemOf } from "../src/agents.ts";

const AGY = "google-antigravity";
const VIBE = "mistral-vibe";
const model = { id: "m1", name: "One", efforts: ["high"], context: 1000 };
const working = { models: [model], commands: [{ name: "plan", description: "Plan" }, { name: "goal", description: "Goal" }] };
const absent = { models: [], commands: [], error: "vibe-acp could not start: spawn vibe-acp ENOENT" };
const signedOut = { models: [], commands: [], error: "Authentication required" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** One OpenCode server: credentials and storage are shared, each folder registers its own things. */
function server(stored: Record<string, unknown> = {}) {
  delete (globalThis as any).__opopencode_moved;
  const storage = new Map(Object.entries(stored));
  const credentials = new Map<string, string>();
  const listeners: (() => void)[] = [];
  let next = 0;
  const changed = () => { for (const listener of listeners.splice(0)) listener(); };
  const made: string[] = [];
  const connect = (id: string) => { credentials.set(id, `cred_${++next}`); made.push(`${id} cred_${next}`); changed(); };
  const disconnect = (id: string) => { credentials.delete(id); changed(); };
  function folder() {
    const transforms: ((editor: any) => void)[] = [];
    const statuses = new Map<string, any>();
    const ctx = {
      storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => { storage.set(key, value); } },
      integration: {
        transform: async () => {},
        connect: { external: async ({ integrationID }: any) => connect(integrationID) },
        connection: {
          active: async (id: string) => (credentials.has(id) ? { type: "credential", id: credentials.get(id) } : undefined),
          status: async ({ integrationID, status }: any) => { statuses.set(integrationID, status); },
        },
      },
      provider: { transform: async (transform: (editor: any) => void) => { transforms.push(transform); }, reload: async () => {} },
      agent: { reload: async () => {} },
      command: { list: async () => ({ data: [{ name: "goal" }] }) },
      event: { subscribe: async function* () { while (true) { await new Promise<void>((resolve) => listeners.push(resolve)); yield {}; } } },
    };
    const providers = () => {
      const added: any[] = [];
      for (const transform of transforms) transform({ add: (each: any) => added.push(each) });
      return Object.fromEntries(added.map((each) => [each.info.id, each.models.map((m: any) => m.id)]));
    };
    return { ctx, providers, statuses };
  }
  return { storage, credentials, made, connect, disconnect, folder };
}

test("agents that were on stay on, once; one turned off or never installed stays off", async () => {
  const host = server({ "agents.off": [VIBE] });
  await addAgents(host.folder().ctx, "/a", async () => working);
  await settle();
  assert.deepEqual([...host.credentials.keys()], [AGY]);
  // A disconnect after the move is not undone by the next folder or restart.
  host.disconnect(AGY);
  delete (globalThis as any).__opopencode_moved;
  await addAgents(host.folder().ctx, "/b", async () => working);
  await settle();
  assert.deepEqual([...host.credentials.keys()], []);

  const other = server();
  await addAgents(other.folder().ctx, "/a", async (id) => (id === VIBE ? absent : signedOut));
  await settle();
  assert.deepEqual([...other.credentials.keys()], [AGY], "an installed one that is signed out is still on");
});

test("two OpenCodes moving at once connect an agent once", async () => {
  const host = server();
  // The CLI takes its time, and another process connects it meanwhile.
  let slow = true;
  await addAgents(host.folder().ctx, "/a", async (id) => {
    if (id === VIBE && slow) { slow = false; await settle(); host.connect(VIBE); }
    return working;
  });
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(host.credentials.get(VIBE), host.made.filter((id) => id.startsWith(VIBE)).at(-1)!.split(" ")[1]);
  assert.equal(host.made.filter((id) => id.startsWith(VIBE)).length, 1);
});

test("connecting and disconnecting reach every open folder", async () => {
  const host = server({ "agents.moved": true });
  const one = host.folder(), two = host.folder();
  const a = await addAgents(one.ctx, "/a", async () => working);
  const b = await addAgents(two.ctx, "/b", async () => working);
  await settle();
  assert.deepEqual(one.providers(), {});
  assert.deepEqual((await a.commands()).commands, []);

  host.connect(AGY);
  await settle();
  for (const folder of [one, two]) assert.deepEqual(folder.providers(), { [AGY]: ["m1"] });
  assert.equal(b.on(AGY), true);

  host.disconnect(AGY);
  await settle();
  for (const folder of [one, two]) assert.deepEqual(folder.providers(), {});
  assert.equal(b.on(AGY), false);
});

test("an agent that can't be used keeps its row and says why", async () => {
  const host = server({ "agents.moved": true });
  host.connect(VIBE);
  const folder = host.folder();
  let offer: any = absent;
  await addAgents(folder.ctx, "/a", async () => offer);
  await settle();
  assert.deepEqual(folder.providers(), { [VIBE]: [] });
  assert.match(folder.statuses.get(VIBE).message, /not installed.*vibe --setup/);
  assert.match(folder.statuses.get(VIBE).url, /^https:\/\/docs\.mistral\.ai\//);
  assert.match(problemOf(VIBE, signedOut).message, /Authentication required.*sign in/);
  // Connecting again asks again.
  offer = working;
  host.connect(VIBE);
  await settle();
  assert.deepEqual(folder.providers(), { [VIBE]: ["m1"] });
  assert.equal(folder.statuses.get(VIBE), undefined);
});

test("an agent that was slow to start is asked again", async () => {
  const host = server({ "agents.moved": true });
  host.connect(VIBE);
  const folder = host.folder();
  let asked = 0;
  await addAgents(folder.ctx, "/a", async () => (++asked === 1 ? { models: [], commands: [], error: "initialize did not answer" } : working), 5);
  // A busy computer runs the timer late.
  for (let i = 0; i < 50 && !folder.providers()[VIBE]?.length; i++) await settle();
  assert.deepEqual(folder.providers(), { [VIBE]: ["m1"] });
  assert.equal(folder.statuses.get(VIBE), undefined);
});

test("a slow agent doesn't hold back another's commands", async () => {
  const host = server({ "agents.moved": true });
  host.connect(AGY);
  host.connect(VIBE);
  const agents = await addAgents(host.folder().ctx, "/a", (id) => (id === VIBE ? new Promise(() => {}) : Promise.resolve(working)));
  await settle();
  const { commands, pending } = await agents.commands();
  assert.deepEqual([commands.map((each) => each.provider), pending], [[AGY, AGY], true]);
});

test("a command keeps its own name unless the menu already has it", async () => {
  const host = server({ "agents.moved": true });
  host.connect(AGY);
  const agents = await addAgents(host.folder().ctx, "/a", async () => working);
  await settle();
  assert.deepEqual((await agents.commands()).commands.map(({ command, name }) => [command, name]), [["plan", "plan"], ["goal", "agy-goal"]]);
});

test("every connected kind offers its commands, one added later too, and loses them when disconnected", async () => {
  KINDS.later = { id: "later", name: "Later", program: "later-acp", args: [], env: {}, patience: 1, files: () => ({ state: [], settings: [] }) };
  try {
    const host = server({ "agents.moved": true });
    for (const id of [AGY, VIBE, "later"]) host.connect(id);
    const agents = await addAgents(host.folder().ctx, "/a", async (id) => ({ models: [model], commands: [{ name: "goal", description: `goal of ${id}` }] }));
    await settle();
    assert.deepEqual((await agents.commands()).commands.map(({ provider, name, description }) => [provider, name, description]), [
      [AGY, "agy-goal", `Antigravity: goal of ${AGY}`],
      [VIBE, "vibe-goal", `Mistral Vibe: goal of ${VIBE}`],
      ["later", "later-goal", "Later: goal of later"],
    ]);
    host.disconnect(VIBE);
    await settle();
    assert.deepEqual((await agents.commands()).commands.map((each) => each.provider), [AGY, "later"]);
  } finally { delete KINDS.later; }
});
