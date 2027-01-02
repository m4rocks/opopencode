import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { after, test } from "node:test";

import { Computers, ownName, reachable } from "../src/computers.ts";

type Json = any;
const closers: (() => void)[] = [];
after(() => { for (const close of closers) close(); });

/** A stand-in OpenCode server: one-time codes, and the plugin's calls answered by a real `Computers`. */
async function computer(name: string) {
  const saved = new Map<string, Json>();
  const computers = new Computers({ get: async (key) => saved.get(key), set: async (key, value) => void saved.set(key, value) });
  const codes = new Set<string>();
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const say = (status: number, value: Json) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    const code = /^\/auth\/connect\/(.+)$/.exec(request.url!)?.[1];
    if (code !== undefined) return codes.delete(code) ? say(200, { token: `token-${name}` }) : say(401, {});
    if (request.headers.authorization !== `Basic ${Buffer.from(`opencode:token-${name}`).toString("base64")}`) return say(401, {});
    if (request.url === "/api/info") return say(200, { hostname: name, urls: ["http://127.0.0.1:9", "http://192.168.1.5:9", "http://100.120.0.1:9", `https://${name}.tunnel.example`] });
    const method = /^\/api\/rpc\/opopencode\/computers\.(back|forget)$/.exec(request.url!)?.[1];
    const { input } = JSON.parse(body);
    const done = await (method === "back" ? computers.back(input) : computers.forget(input.name)).then(() => ({ value: {} }), (error) => ({ error: error.message }));
    say(200, { output: done });
  });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as Json).port;
  const own = Object.values(networkInterfaces()).flat().find((each) => each!.family === "IPv4" && !each!.internal)!.address;
  let issued = 0;
  return { computers, url: `http://${own}:${port}`, pair: () => { const code = `${name.replace(".", "-")}-${++issued}`; codes.add(code); return code; } };
}

test("one link works both ways, and forgetting does too", async () => {
  const [here, there] = [await computer("here"), await computer("there.lan")];
  assert.equal(await here.computers.link(`${there.url}/auth/connect/${there.pair()}`), "there");
  await here.computers.invite("there", { code: here.pair(), urls: ["http://127.0.0.1:1", here.url] });
  assert.deepEqual(await here.computers.list(), [{ name: "there", url: there.url, token: "token-there.lan" }]);
  assert.deepEqual(await there.computers.list(), [{ name: await ownName(), url: here.url, token: "token-here" }]);
  // Linking again replaces, never doubles.
  await here.computers.link(`${there.url}/auth/connect/${there.pair()}`);
  await here.computers.invite("there", { code: here.pair(), urls: [here.url] });
  assert.equal((await here.computers.list()).length + (await there.computers.list()).length, 2);
  await here.computers.part("there");
  assert.deepEqual([await here.computers.list(), await there.computers.list()], [[], []]);
});

test("a computer that can't be reached stays linked one way, and says why", async () => {
  const [here, there] = [await computer("here"), await computer("there")];
  await here.computers.link(`${there.url}/auth/connect/${there.pair()}`);
  await assert.rejects(here.computers.invite("there", { code: here.pair(), urls: ["http://127.0.0.1:4096", "http://localhost:4096"] }), /only accepts connections from this computer/);
  const dead = new URL(here.url); dead.port = "1";
  await assert.rejects(here.computers.invite("there", { code: here.pair(), urls: [dead.origin] }), /can't reach .* at http/);
  await assert.rejects(here.computers.invite("there", { code: "used", urls: [here.url] }), /expired or was already used/);
  assert.equal((await here.computers.list()).length, 1);
  assert.deepEqual(await there.computers.list(), []);
  // An address that doesn't answer doesn't use up the code.
  await here.computers.invite("there", { code: here.pair(), urls: [dead.origin, here.url] });
  assert.equal((await there.computers.list())[0].url, here.url);
});

test("Tailscale's address goes first, and this computer's own never", () => {
  assert.deepEqual(reachable(["http://127.0.0.1:1", "http://192.168.1.5:1", "http://[::1]:1", "http://100.101.5.6:1", "http://100.200.1.1:1"]), ["http://100.101.5.6:1", "http://192.168.1.5:1", "http://100.200.1.1:1"]);
});

test("two links, or a link and a forget, at once lose neither", async () => {
  const [here, one, two, three] = [await computer("here"), await computer("one"), await computer("two"), await computer("three")];
  await Promise.all([one, two].map((there) => here.computers.link(`${there.url}/auth/connect/${there.pair()}`)));
  assert.deepEqual((await here.computers.list()).map((each) => each.name).sort(), ["one", "two"]);
  await Promise.all([here.computers.forget("one"), here.computers.link(`${three.url}/auth/connect/${three.pair()}`)]);
  assert.deepEqual((await here.computers.list()).map((each) => each.name).sort(), ["three", "two"]);
});

test("a linked computer is known by its tunnel too, also while it is off, but not by a home network's address", async () => {
  const module: Json = {};
  new Function("module", readFileSync(new URL("../gui/tabs.js", import.meta.url), "utf8"))(module);
  const { linked } = module.exports;
  const [here, there] = [await computer("here"), await computer("there")];
  await here.computers.link(`${there.url}/auth/connect/${there.pair()}`);
  const [known] = await here.computers.known();
  assert.deepEqual(known!.urls, ["http://100.120.0.1:9", "https://there.tunnel.example"]);
  const servers = (key: string) => [...linked([{ key: "local", isLocal: true }, { key, name: "mine" }], [known], "opopencode")];
  assert.deepEqual(servers("https://there.tunnel.example/"), [["https://there.tunnel.example", "there"]].map(([key, name]) => [`${key}/`, name]));
  assert.deepEqual(servers("http://192.168.1.5:9"), []);
  closers.pop()!();
  assert.deepEqual((await here.computers.known())[0]!.urls, known!.urls);
});
