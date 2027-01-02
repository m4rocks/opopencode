import { endChat, type Host, interrupt, KINDS, languageModel, left, offerCode, relock, remode, steer } from "./acp.ts";
import { addAgents } from "./agents.ts";
import { plainHistory } from "./cards.ts";
import { commands } from "./commands.ts";
import { backupFor } from "./backup.ts";
import { checkBeforeDone } from "./check.ts";
import { lastOf, limitModels, relimit } from "./compact.ts";
import { Computers } from "./computers.ts";
import * as remote from "./computers.ts";
import * as github from "./github.ts";
import { claudeEnv, claudeRateLimitOf, clock, inWords, isLimitError, knownLimits, limits as limitsFor, limitsOf, readGo, READERS, rememberClaude, resetOf, restoreClaude, windowsOf } from "./limits.ts";
import { languageTools, stopLsp } from "./lsp-tools.ts";
import { ownScheme, publishScheme, syncScheme } from "./appearance.ts";
import { OpenSessions, servesWindows } from "./open.ts";
import { closeAfterTurn, closeIfEnded, keepOpen, moreTools } from "./more-tools.ts";
import { moveMethods, Moves, moveTools, ownServer } from "./move.ts";
import { onChange, permissions } from "./permissions.ts";
import { databasePath, Projects } from "./projects.ts";
import { savedAccept, savedTabs } from "./snoozed.ts";
import { Settings } from "./settings.ts";
import { installWindow } from "./window.ts";
import { Skills, skillTool } from "./skills.ts";
import { wrap } from "./write-block.ts";
import { subagentTool } from "./subagent.ts";
import { Sync } from "./sync.ts";
import { UPDATE_METHODS, updateHandlers } from "./updates.ts";
import { nameSession, titleOf } from "./title.ts";
import { addTodo } from "./todo.ts";
import { addTools, announcers, asked, baseTools, waiting } from "./tools.ts";

type Json = any;

const GUIDANCE = `Never add co-author trailers, "generated with" footers or other agent credits to commits or pull requests.`;

/** OpenCode's own words, unless its config has others. */
const KEEP_ALIVE = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

/** `git`, with options of its own before the command: `git -C folder push`. */
const GIT = String.raw`\bgit\s+(?:-[Cc]\s+\S+\s+|-(?![Cc]\s)\S+\s+)*`;
/** The rest of one command, up to an argument. */
const WITH = String.raw`\b[^|;&\n]*\s`;
const RISKY: [RegExp, string][] = [
  [/(?<![\w-])rm\s(?:[^|;&\n]*\s)?-(?:\w*[rf]\w*|-recursive|-force)(?![\w-])|\bfind\b[^|;&\n]*\s-(?:delete\b|exec(?:dir)?\s+rm\b)|Remove-Item\b.*-Recurse|\brd\s+\/s|\brmdir\s+\/s/i, "Deletes files or folders for good."],
  [new RegExp(String.raw`${GIT}push${WITH}(?:--force|--mirror\b|-\w*f\w*(?![\w-])|\+\S)`, "i"), "Overwrites history on the remote."],
  [new RegExp(String.raw`${GIT}push${WITH}(?:--delete\b|-d\b|:\S)`, "i"), "Deletes a branch or tag on the remote."],
  [new RegExp(String.raw`${GIT}(?:reset${WITH}--hard|clean${WITH}-(?:\w*f|-force)|checkout${WITH}(?:--\s|\.(?!\S))|(?:checkout|switch)${WITH}(?:-f\b|--force\b|--discard-changes\b)|restore\s|stash\s+(?:drop|clear)\b)`, "i"), "Throws away uncommitted changes."],
  // Not `-d`, which git refuses for work that is nowhere else.
  [new RegExp(String.raw`${GIT}branch${WITH}-(?:\w*D|-delete\s+--force|-force\s+--delete)\b`), "Deletes a branch, also one that isn't merged."],
  [/\b(curl|wget|iwr|irm)\b.*\|\s*(ba|z)?sh\b|\biex\b/i, "Runs a script straight from the internet."],
  [/\b(npm|pnpm|yarn|cargo)\s+publish\b/i, "Publishes a package for everyone."],
  [/\bdrop\s+(table|database)\b/i, "Deletes a database or table."],
];
export const riskOf = (command: string): string | undefined => RISKY.find(([pattern]) => pattern.test(command))?.[1];

/** One paragraph for an agent that is spending too fast, or nothing. */
export function limitWarning(providerID: string, all = knownLimits(), model?: string | null): string | null {
  const windows = windowsOf(limitsOf(providerID, all), model).filter((window) => window.used >= 90 || (window.used >= 20 && (window.ahead ?? 0) >= 10));
  if (windows.length === 0) return null;
  return `Usage limit notice: ${windows.map((window) => inWords(window)).join("; ")}. Keep doing the task fully, but prefer focused reads over large dumps and avoid repeated retries.`;
}

/** The sessions a message mentions, each once: `@session:ses_…`, as the composer writes them. */
export const mentioned = (text: string): string[] => [...new Set([...text.matchAll(/@session:(ses_[A-Za-z0-9]{26})(?![\w/-])/g)].map((match) => match[1]!))];

const any = {} as const;
const SKILLS = ["list", "catalog", "preview", "install", "installRepo", "updates", "update", "remove", "toggle", "read"] as const;
const methods = [
  "limits", "name", "agents.commands",
  "github.list", "github.item", "github.comment", "github.diff", "github.act", "github.choices",
  "computers.list", "computers.link", "computers.back", "computers.forget", "computers.servers", "computers.sessions",
  "sync.state", "sync.content", "sync.receive", "sync.now", "sync.status",
  "scheme.get", "scheme.set", "scheme.sync",
  "secrets.waiting", "secrets.answer", "permissions.get", "permissions.set", "permissions.native",
  "sessions.open", "sessions.close", "sessions.snoozed", "window.install",
  "projects.list", "projects.archive", "projects.remove",
  "settings.get", "settings.set",
  "move.send", "move.places", "move.look", "move.receive", "move.finish", "move.discard", "move.holds",
  ...UPDATE_METHODS, ...SKILLS.map((name) => `skills.${name}`),
];
export const Rpc = { id: "opopencode", methods: Object.fromEntries(methods.map((name) => [name, { input: any, output: any }])), events: { secret: { schema: { type: "object" } }, open: { schema: { type: "object" } } } };

export default {
  id: "opopencode",
  async setup(ctx: Json) {
    const cwd: string = ctx.location.directory;
    await restoreClaude(ctx.storage);
    const computers = new Computers(ctx.storage);
    const sync = new Sync();
    const skills = new Skills({
      config: remote.configFolder(), project: cwd,
      discover: async (directory) => { const found = await ctx.skill.list(directory ? { location: { directory } } : undefined); return found?.data ?? found; },
    });
    const stopSync = sync.start(() => computers.list());
    const agents = await addAgents(ctx, cwd);
    const isOn = (id: string) => !(id in KINDS) || agents.on(id);
    /** Only the plans of providers that are on here. */
    const limits = async (refresh = false) => {
      await agents.ready;
      const found = await ctx.provider.list();
      const providers: Json[] = found?.data ?? found;
      return limitsFor([...providers.map((each) => each.id), ...Object.keys(KINDS)].filter(isOn), refresh, [...READERS.slice(0, 2), ["go", "OpenCode Go", () => readGo(ctx.integration.connection)], ...READERS.slice(2)], claudeEnv(providers.find((each) => each.id === "claude-agent")));
    };

    const switches = permissions(ctx);
    await switches.register();
    const stopRelock = onChange(() => { relock(); remode(); });
    // A session's own `run_with_secret` goes through the write block too.
    const held = async (sessionID: string) => {
      const spec = await switches.holding(sessionID);
      if (spec === null) return null;
      const { program, env } = wrap(spec, process.platform === "win32" ? process.env.COMSPEC || "C:\\Windows\\System32\\cmd.exe" : "/bin/sh");
      return { shell: program, env };
    };
    const api = ownServer();
    const config = () => api("GET", `/api/config?location[directory]=${encodeURIComponent(cwd)}`);
    const settings = new Settings(ctx.storage, ctx.options ?? {});
    const stopLimit = await limitModels(ctx, async () => (await settings.read()).compactAt, config);
    const moves = new Moves({ computers, store: ctx.storage, own: api, choice: async (sessionID) => { const { auto, lock } = await switches.get({ sessionID }); return { auto, lock }; }, choose: (sessionID, choice) => switches.set({ sessionID, ...choice }), opened: (sessionID) => void open.add([], [sessionID]).catch(() => {}) });
    const projects = new Projects({
      own: api, store: ctx.storage, dbPath: () => databasePath(process.env, ctx.app?.channel ?? "prod"),
      autoHide: async () => (await settings.read()).autoHideMissing,
    });
    const syncProjects = () => { if (ctx.app) void projects.syncMissing().catch(() => {}); };
    const syncTimer = ctx.app ? setInterval(syncProjects, 60_000) : null;
    syncTimer?.unref?.();
    syncProjects();
    const lsp = languageTools(ctx);
    await ctx.tool.hook("execute.before", lsp.before);
    await ctx.tool.hook("execute.after", lsp.after);
    const tools = [...baseTools(ctx, computers, limits, held), ...moreTools(ctx, computers), ...moveTools(ctx, moves), ...lsp.tools];
    await addTools(ctx, tools);
    await addTodo(ctx);

    const guidance = async () => ((await settings.read()).noCredits ? GUIDANCE : "");
    await ctx.session.hook("context", async (event: Json) => { if (event.model.providerID in KINDS) { offerCode(event); void nameSession(ctx, event.sessionID).catch(() => {}); } const text = await guidance(); if (text) event.system.push({ type: "text", text }); });

    // Told once per session and window level, so a long turn isn't reminded at every step.
    const told = new Map<string, string>();
    await ctx.session.hook("experimental.step", async (event: Json) => {
      if (!event.first) return;
      void limits().catch(() => {});
      if (!(await settings.read()).limitNudge) return;
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => null);
      const provider = session?.model?.providerID ?? session?.data?.model?.providerID;
      const model = session?.model?.id ?? session?.data?.model?.id;
      const warning = provider === undefined ? null : limitWarning(provider, undefined, model);
      const level = warning === null ? "" : windowsOf(limitsOf(provider), model).map((window) => `${window.label}${window.used >= 90}`).join();
      if (warning === null || told.get(event.sessionID) === level) return;
      told.set(event.sessionID, level);
      event.messages.push({ text: warning, description: "Told the agent about your usage limit" });
    });

    const askCheck = checkBeforeDone(ctx, api, async () => (await settings.read()).checkDone);
    await ctx.session.hook("experimental.idle", (event: Json) => askCheck(event).catch(() => {}));

    await ctx.session.hook("retry", async (event: Json) => {
      const body = event.error?.response?.body;
      if (typeof body === "string") {
        try { await rememberClaude(JSON.parse(body)); } catch {}
      }
      const { onLimit, backup } = await settings.read();
      if (onLimit === "stop" || !isLimitError(event.error.message)) return;
      const now = Date.now();
      // Not the answers themselves: one that failed just now has lost what was known before.
      await limits(true).catch(() => {});
      const known = knownLimits();
      let reset = resetOf(limitsOf(event.model.providerID, known), now, event.model.id);
      if (reset === null && event.model.providerID === "claude-agent" && typeof event.error.retryAfterMs === "number") reset = now + event.error.retryAfterMs;
      if (onLimit === "switch" && backup !== null) {
        // A model may stand for another one, so the chosen one is looked at too. When this fails, the chat waits.
        const switched = await (async () => {
          const [session, models] = (await Promise.all([ctx.session.get({ sessionID: event.sessionID }), ctx.model.list()])).map((found: Json) => found?.data ?? found);
          const next = backupFor(backup, [event.model, session.model], models, (id) => limitsOf(id, known));
          if (next !== null) await ctx.session.switchModel({ sessionID: event.sessionID, model: next });
          return next !== null;
        })().catch(() => false);
        if (switched) { event.decision = { retry: true, delay: 0 }; return; }
      }
      if (reset !== null) event.decision = { retry: true, delay: reset - Date.now() + 60_000 };
    });

    const askUser = async (sessionID: string, title: string, fields: Json[]): Promise<Record<string, Json> | null> => {
      const form = await ctx.session.form.create({ sessionID, title, fields, metadata: { kind: "question", opopencode: true } });
      return new Promise((resolve) => answers.set(form.id ?? form.data?.id, resolve));
    };
    const own = commands({ ask: askUser, limits, showLeft: async () => (await settings.read()).showLeft, switches, computers, moves });
    await ctx.command.transform((editor: Json) => { for (const each of own) editor.add(each); });

    await ctx.permission.hook("evaluate", (event: Json) => switches.evaluate(event, riskOf));

    // Their own agent loops have neither of these; OpenCode's models and Claude Agent already do.
    const lent = [...tools, skillTool(ctx), subagentTool(ctx)];

    const host: Host = {
      cwd, instructions: guidance,
      tools: () => lent,
      auto: switches.auto,
      locked: switches.locked,
      holding: switches.holding,
      messageOf: async (sessionID) => {
        const result = await ctx.session.context({ sessionID });
        return (result?.data ?? result).findLast((message: Json) => message.type === "assistant")?.id;
      },
      keepAlive: async () => {
        const prompt = lastOf(await config().catch(() => null), (info) => info.warming?.prompt);
        return typeof prompt === "string" && prompt !== "" ? prompt : KEEP_ALIVE;
      },
      load: (key) => ctx.storage.get(key),
      save: (key, value) => ctx.storage.set(key, value),
      permit: (sessionID, agent, request) => ctx.permission.assert({ sessionID, ...(agent ? { agent } : {}), ...request, metadata: { ...request.metadata, opopencode: true } }),
      ask: askUser,
      settle: async (sessionID) => {
        const [asks, forms] = await Promise.all([ctx.permission.list({ sessionID }), ctx.session.form.list({ sessionID })]);
        for (const ask of asks?.data ?? asks) if (ask.metadata?.opopencode) await ctx.permission.reply({ sessionID, requestID: ask.id, decision: "reject" }).catch(() => {});
        for (const form of forms?.data ?? forms) if (form.metadata?.opopencode) await ctx.session.form.cancel({ sessionID, formID: form.id }).catch(() => {});
      },
      refer: async (text) => Promise.all(mentioned(text).map(async (sessionID) => {
        const [session, messages] = await Promise.all([ctx.session.get({ sessionID }), ctx.session.context({ sessionID })]).catch(() => [null, null]);
        if (messages === null) return `The session ${sessionID} could not be read.`;
        return `<referenced_session id="${sessionID}" title=${JSON.stringify((session?.data ?? session)?.title ?? "")}>\n${remote.transcript(messages?.data ?? messages)}\n</referenced_session>`;
      })),
      wake: async (sessionID, name) => {
        const session = await ctx.session.get({ sessionID });
        // After a switch to another model, that one would answer. The agent's news waits for its next turn.
        if (KINDS[(session?.data ?? session)?.model?.providerID]?.name !== name) return;
        await ctx.session.synthetic({ sessionID, text: `[${name} went on by itself after a background task]`, description: `${name} continued` });
      },
    };
    // The "Auto" agent of earlier versions is gone; a session still on it could not run at all.
    void (async () => {
      if (await ctx.storage.get("auto.gone")) return;
      const found = await ctx.agent.list();
      if ((found?.data ?? found).some((agent: Json) => agent.id === "auto")) return;
      let cursor: string | undefined;
      do {
        const page = await ctx.session.list(cursor ? { cursor } : { limit: 100 });
        for (const session of page.data ?? page) if (session.agent === "auto") await ctx.session.switchAgent({ sessionID: session.id, agent: "build" }).catch(() => {});
        cursor = page.cursor?.next;
      } while (cursor);
      await ctx.storage.set("auto.gone", true);
    })().catch(() => {});

    for (const kind of Object.values(KINDS)) {
      await ctx.aisdk.hook("sdk", (event: Json) => { event.sdk = { languageModel: (id: string) => languageModel(kind.id, id, host) }; }, { providerID: kind.id });
      await ctx.aisdk.hook("language", (event: Json) => { event.language = languageModel(kind.id, String(event.model.modelID ?? event.model.id), host); }, { providerID: kind.id });
      await ctx.session.hook("model.request", (event: Json) => {
        Object.assign(event.headers, { "x-opopencode-session": event.sessionID, "x-opopencode-kind": event.kind, "x-opopencode-agent": event.agent ?? "", "x-opopencode-effort": event.model.variant ?? "" });
      }, { providerID: kind.id });
      await ctx.session.hook("title", (event: Json) => {
        const first = event.messages.find((message: Json) => message.role === "user")?.content;
        const text = (typeof first === "string" ? first : (first ?? []).map((part: Json) => part.text ?? "").join(" ")).trim();
        // OpenCode wraps the message in its own request for a title.
        const said = titleOf(/<message>\s*([\s\S]*?)\s*<\/message>/.exec(text)?.[1] ?? text);
        if (said) event.result = said;
      }, { providerID: kind.id });
    }
    // An agent's own session knows what its tools did. One that writes a summary doesn't, so it is told as well.
    for (const name of ["context", "compaction", "generate", "title"]) await ctx.session.hook(name, (event: Json) => { if (name === "compaction" || !(event.model.providerID in KINDS)) plainHistory(event.messages); });

    const open = new OpenSessions(ctx.storage, (sessionID) => ctx.session.get({ sessionID }), (state) => void registration.events.emit("open", state).catch(() => {}));
    const handlers: Record<string, (input: Json) => Promise<Json>> = {
      "limits": async (input) => (await limits(input?.refresh === true)).map((plan) => ({ ...plan, windows: plan.windows.map((window) => ({ ...window, clock: window.resetsAt === null ? null : clock(window.resetsAt) })) })),
      "github.list": ({ kind, search, state, limit }) => github.list(cwd, kind, search ?? "", state, limit),
      "github.diff": ({ number }) => github.diff(cwd, number),
      "github.act": async ({ kind, number, act }) => ({ text: await github.act(cwd, kind, number, act) }),
      "github.choices": ({ kind }) => github.choices(cwd, kind),
      "github.item": ({ kind, number }) => github.item(cwd, kind, number),
      "github.comment": async ({ kind, number, body }) => { await github.comment(cwd, kind, number, body); return {}; },
      "computers.list": async () => (await computers.list()).map(({ name, url }) => ({ name, url })),
      // With an invite the other computer links back. When it can't, the link still works one way.
      "computers.link": async ({ link, invite }) => {
        const name = await computers.link(link);
        const problem = invite === undefined ? "OpenCode here couldn't make a pairing code" : await computers.invite(name, invite).then(() => null, (error) => (error instanceof Error ? error.message : String(error)));
        return { name, problem };
      },
      "computers.back": async (input) => { await computers.back(input); return {}; },
      "computers.forget": async ({ name, told }) => { await (told === true ? computers.forget(name) : computers.part(name)); return {}; },
      // With the access tokens, for the window to open their sessions. Whoever may call this already has full access here.
      "computers.servers": () => computers.known(),
      "computers.sessions": async ({ name }) => remote.sessionsOn(await computers.named(name)),
      "sessions.open": ({ ids, opened }) => {
        const again = Array.isArray(opened) ? opened : [];
        for (const id of again) keepOpen(id);
        return open.add(Array.isArray(ids) ? ids : [], again);
      },
      // Asked for a session at work, which goes on and is archived when it is done.
      "sessions.close": ({ id }) => { closeAfterTurn(ctx, id); return open.remove(id); },
      "sessions.snoozed": ({ dir }) => savedTabs(String(dir)),
      "projects.list": async () => { await projects.syncMissing().catch(() => {}); return projects.list(); },
      "projects.archive": ({ id, archived }) => projects.archive(id, archived !== false),
      "projects.remove": ({ id, onlyEmpty }) => projects.remove(id, { onlyEmpty: onlyEmpty === true }),
      "settings.get": () => settings.read(),
      "settings.set": async (input) => {
        const next = await settings.set(input ?? {});
        if (input && typeof input === "object" && "autoHideMissing" in input) await projects.syncMissing().catch(() => {});
        if (input && typeof input === "object" && "compactAt" in input) await relimit();
        return next;
      },
      // scripts/dev.mjs hands the window its half itself.
      "window.install": async ({ dir }) => process.env.OPOPENCODE_DEV ? null : installWindow(String(dir)),
      ...moveMethods(moves),
      ...updateHandlers(ctx, computers),
      ...Object.fromEntries(SKILLS.map((name) => [`skills.${name}`, (input: Json) => skills[name](input ?? {})])),
      "name": () => remote.ownName(),
      "scheme.get": () => ownScheme(ctx.storage),
      "scheme.set": ({ scheme, time }) => publishScheme(ctx.storage, { scheme, time }),
      "scheme.sync": async (input) => syncScheme(ctx.storage, await computers.list(), input),
      "sync.state": () => sync.state(),
      "sync.content": ({ keys }) => sync.content(keys),
      "sync.receive": ({ state, contents, more }) => sync.apply(state, contents, more === true),
      "sync.now": async ({ name }) => sync.run(await computers.named(name)),
      "sync.status": async () => sync.status(),
      "secrets.waiting": async () => [...waiting.values()].map(({ id, sessionID, title, command }) => ({ id, sessionID, title, command })),
      "agents.commands": () => agents.commands(),
      "permissions.get": (input) => switches.get(input),
      "permissions.set": (input) => switches.set(input),
      "permissions.native": ({ dir }) => savedAccept(String(dir)),
      "secrets.answer": async ({ id, secret }) => { waiting.get(id)?.answer(secret); return {}; },
    };
    const registration = await ctx.rpc.register(Rpc, Object.fromEntries(methods.map((name) => [name, async (input: Json) => {
      // OpenCode answers a handler that throws with "RPC call failed" and drops the reason, so failures travel as data.
      try { return JSON.parse(JSON.stringify({ value: await handlers[name]!(input ?? {}) })); } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    }])));

    // The desktop window opens the password box; the secret itself only ever goes back over RPC.
    const announce = (each: Json) => void registration.events.emit("secret", each).catch(() => {});
    announcers.add(announce);

    let live = true;
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["form.replied", "form.cancelled", "session.deleted", "session.archived", "session.inbox.enqueued", "session.execution.interrupted", "session.execution.succeeded", "session.execution.failed", "session.step.ended", "session.step.failed", "project.updated"] })) {
        if (!live) return;
        if (event.type === "project.updated") { syncProjects(); continue; }
        if (event.type === "session.step.ended") {
          const info = claudeRateLimitOf(event.data?.native);
          if (info !== undefined) await rememberClaude(info).catch(() => {});
          continue;
        }
        if (event.type === "session.step.failed") {
          const body = event.data?.error?.response?.body;
          if (typeof body === "string") {
            try { await rememberClaude(JSON.parse(body)).catch(() => {}); } catch {}
          }
          continue;
        }
        if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") { closeIfEnded(ctx, event.data.sessionID); left(event.data.sessionID, new Date(event.created ?? Date.now()).getTime()); continue; }
        if (event.type === "session.execution.interrupted") {
          void host.settle(event.data.sessionID).catch(() => {});
          closeIfEnded(ctx, event.data.sessionID);
          left(event.data.sessionID, new Date(event.created ?? Date.now()).getTime());
          if (event.data.reason === "user" || event.data.reason === "inactivity") interrupt(event.data.sessionID, new Date(event.created ?? Date.now()).getTime());
          continue;
        }
        if (event.type === "session.inbox.enqueued") {
          if (event.data.item?.type === "user" && event.data.item.delivery === "steer" && !steered.has(event.data.inboxID)) {
            // Every open project folder hears this event; the message interrupts once.
            steered.add(event.data.inboxID);
            steer(event.data.sessionID, event.data.item.payload?.text ?? "");
          }
          if (event.data.item?.type === "user") keepOpen(event.data.sessionID);
          // Written to from anywhere, such as the phone app: every window gets its tab.
          if (servesWindows() && event.data.item?.type === "user") void open.add([], [event.data.sessionID]).catch(() => {});
          continue;
        }
        if (event.type === "session.archived" || event.type === "session.deleted") void open.remove(event.data?.sessionID).catch(() => {});
        if (event.type === "session.archived") continue;
        const id = event.data?.id;
        const answer = event.type === "form.replied" ? event.data.answer?.answer : null;
        if (event.type.startsWith("form.")) {
          answers.get(id)?.(event.type === "form.replied" ? event.data.answer : null);
          answers.delete(id);
          const question = asked.get(id);
          asked.delete(id);
          if (question !== undefined && answer !== null) await question.ctx.session.prompt({ sessionID: event.data.sessionID, text: `> ${question.question}\n\n${answer}`, delivery: "steer" }).catch(() => {});
        } else { endChat(event.data?.sessionID); await switches.forget(event.data?.sessionID).catch(() => {}); }
      }
    })().catch(() => {});
    return () => { if (syncTimer) clearInterval(syncTimer); stopSync(); void stopLsp(cwd); live = false; stopRelock(); stopLimit(); announcers.delete(announce); agents.stop(); };
  },
};

const answers: Map<string, (answer: Record<string, Json> | null) => void> = ((globalThis as Json).__opopencode_answers2 ??= new Map());
const steered: Set<string> = ((globalThis as Json).__opopencode_steered ??= new Set());
