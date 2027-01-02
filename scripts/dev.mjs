// node scripts/dev.mjs [--no-window] : a second OpenCode with this checkout's plugin in it, beside the one you work in.
// It has its own server, window, settings, sign-ins and sessions, all in .dev/. Delete that folder to start afresh.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 4597;
const URL_ = `http://127.0.0.1:${PORT}`;
const root = fileURLToPath(new URL("..", import.meta.url));
const dev = join(root, ".dev");
const [stage, home, app] = ["plugin", "home", "app"].map((name) => join(dev, name));
// The app makes and opens this folder at its first launch, whatever it is told. The repository is around it, as git would
// otherwise take it for a part of this checkout, and agents with it.
const documents = join(app, "Documents");
const project = join(documents, "Default Project");
const windows = process.platform === "win32";
const installed = join(homedir(), "AppData", "Local", "Programs", "ai.opencode.desktop");
const server = process.env.OPOPENCODE_DEV_CLI || (windows ? join(installed, "opencode-cli.exe") : "opencode");
const desktop = process.env.OPOPENCODE_DEV_DESKTOP || (windows ? join(installed, "opencode-desktop.exe") : process.platform === "darwin" ? "/Applications/OpenCode.app/Contents/MacOS/OpenCode" : "opencode-desktop");

const taken = await new Promise((done) => {
  const socket = connect(PORT, "127.0.0.1", () => { socket.destroy(); done(true); }).on("error", () => done(false));
});
if (taken) {
  console.error(`Port ${PORT} is in use. The dev OpenCode is probably running already.`);
  process.exit(1);
}

const filesOf = async (folder) => (await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []))
  .filter((each) => each.isFile()).map((each) => join(each.parentPath, each.name).slice(folder.length + 1));

// OpenCode reloads a local plugin when anything in its folder changes, so it gets a folder with only what it loads.
async function update() {
  if (spawnSync(process.execPath, ["build.mjs"], { cwd: root, stdio: "inherit" }).status !== 0) return false;
  // The server half comes last: by then the rest is in place.
  for (const part of ["gui", "dist"]) {
    const names = await filesOf(join(root, part));
    for (const name of await filesOf(join(stage, part))) if (!names.includes(name)) await rm(join(stage, part, name));
    for (const name of names.sort((a, b) => Number(a === "server.js") - Number(b === "server.js"))) await copy(join(part, name));
  }
  await copy("package.json");
  return true;
}
async function copy(name) {
  const [from, to] = [join(root, name), join(stage, name)];
  if (existsSync(to) && (await readFile(from)).equals(await readFile(to))) return;
  await mkdir(dirname(to), { recursive: true });
  await cp(from, to);
}

if (!(await update())) process.exit(1);

const config = join(home, "config", "opencode", "opencode.json");
if (!existsSync(config)) {
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, `${JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [stage.replaceAll("\\", "/")], autoupdate: false }, null, 2)}\n`);
}
if (!existsSync(project)) {
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "README.md"), "# Scratch project\n\nThe dev OpenCode opens here. Agents may break anything in it.\n");
  const git = (...args) => spawnSync("git", ["-c", "user.name=dev", "-c", "user.email=dev@localhost", ...args], { cwd: documents, stdio: "ignore" });
  git("init", "-b", "main"); git("add", "."); git("commit", "-m", "Start");
}

// Started from a terminal in OpenCode, this inherits that one's password, session and folders.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENCODE|OPOPENCODE|RUNE|XDG)(_|$)/i.test(name)));
const password = randomBytes(24).toString("base64url");
await writeFile(join(dev, "password"), password, { mode: 0o600 });
Object.assign(env, {
  XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
  // Where the plugin looks for skills shared with other agents, so that trying the skills page leaves yours alone.
  OPENCODE_TEST_HOME: home,
  OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_SERVER_PASSWORD: password, OPENCODE_PASSWORD: password,
  RUNE_DIRS_ROOT: app,
  // --plugin-dir gives the window its half, so the plugin must not copy it into the app as well.
  OPOPENCODE_DEV: "1",
  // gh would look for its sign-in in XDG_CONFIG_HOME.
  GH_CONFIG_DIR: process.env.GH_CONFIG_DIR || (windows ? join(process.env.APPDATA, "GitHub CLI") : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gh")),
});

const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill();
  process.exitCode = code;
  setTimeout(() => process.exit(code), 1000);
}
function start(name, program, args, ended) {
  const child = spawn(program, args, { cwd: project, env, stdio: "inherit" });
  child.on("error", (error) => { console.error(`${name} did not start: ${error.message}`); stop(1); });
  child.on("exit", ended);
  children.push(child);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop());

start("The server", server, ["serve", "--hostname", "127.0.0.1", "--port", String(PORT)], (code) => { if (!stopping) { console.error(`The server ended (${code}).`); stop(1); } });
const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
async function within(seconds, path, init) {
  for (const end = Date.now() + seconds * 1000; !stopping && Date.now() < end; await new Promise((done) => setTimeout(done, 500))) {
    const answer = await fetch(URL_ + path, { ...init, headers: { authorization, "content-type": "application/json" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (answer?.ok) return true;
  }
  return false;
}
if (!(await within(60, "/api/session?limit=1")) && !stopping) { console.error("The server did not answer within a minute."); stop(1); }

if (!stopping) {
  if (!process.argv.includes("--no-window")) start("The window", desktop, ["--server", URL_, "--directory", project, "--plugin-dir", join(stage, "gui"), "--plugin-hot"], () => stop());
  const loaded = await within(30, `/api/rpc/opopencode/name?location%5Bdirectory%5D=${encodeURIComponent(project)}`, { method: "POST", body: '{"input":{}}' });
  if (!loaded && !stopping) console.error("The plugin did not load. Its error is in .dev/home/data/opencode/log.");
  console.log(`\nDev OpenCode: ${URL_}, user "opencode", password in .dev/password. Ctrl+C stops it.\nSaving in core/, src/, web/ or gui/ rebuilds and reloads the plugin.\n`);

  let timer, busy = Promise.resolve();
  for (const folder of ["core", "src", "web", "gui"]) watch(join(root, folder), { recursive: true }, (_, name) => {
    // The build writes this one itself.
    if (name === "github.page.js") return;
    clearTimeout(timer);
    timer = setTimeout(() => { busy = busy.then(update).then((fine) => console.log(fine ? "Plugin updated." : "Build failed; the last good plugin stays loaded."), (error) => console.error(error)); }, 200);
  });
}
