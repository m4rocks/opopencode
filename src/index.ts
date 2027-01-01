import { AGY, AUTO, endChat, type Host, interrupt, KINDS, languageModel, type Offer, offerOf, steer } from "./acp.ts";
import { plainHistory } from "./cards.ts";
import { Computers } from "./computers.ts";
import * as remote from "./computers.ts";
import * as github from "./github.ts";
import { inWords, isLimitError, knownLimits, limits as limitsFor, limitsOf, resetOf } from "./limits.ts";
import { Sync } from "./sync.ts";
import { addTools, announcers, asked, waiting } from "./tools.ts";

type Json = any;

const GUIDANCE = `Never add co-author trailers, "generated with" footers or other agent credits to commits or pull requests.`;

const RISKY: [RegExp, string][] = [
  [/\brm\s+(-\w*[rf]\w*\s+)+|Remove-Item\b.*-Recurse|\brd\s+\/s|\brmdir\s+\/s/i, "Deletes files or folders for good."],
  [/\bgit\s+push\b.*(--force|-f\b)/i, "Overwrites history on the remote."],
  [/\bgit\s+(reset\s+--hard|clean\s+-\w*f|checkout\s+--\s|restore\s)/i, "Throws away uncommitted changes."],
  [/\b(curl|wget|iwr|irm)\b.*\|\s*(ba|z)?sh\b|\biex\b/i, "Runs a script straight from the internet."],
  [/\b(npm|pnpm|yarn|cargo)\s+publish\b/i, "Publishes a package for everyone."],
  [/\bdrop\s+(table|database)\b/i, "Deletes a database or table."],
];
export const riskOf = (command: string): string | undefined => RISKY.find(([pattern]) => pattern.test(command))?.[1];

/** One paragraph for an agent that is spending too fast, or nothing. */
export function limitWarning(providerID: string, all = knownLimits()): string | null {
  const windows = (limitsOf(providerID, all)?.windows ?? []).filter((window) => window.used >= 90 || (window.used >= 20 && (window.ahead ?? 0) >= 10));
  if (windows.length === 0) return null;
  return `Usage limit notice: ${windows.map((window) => inWords(window)).join("; ")}. Keep doing the task fully, but prefer focused reads over large dumps and avoid repeated retries.`;
}

/** The sessions a message mentions, each once: `@session:ses_…`, as the composer writes them. */
export const mentioned = (text: string): string[] => [...new Set([...text.matchAll(/@session:(ses_[A-Za-z0-9]{26})(?![\w/-])/g)].map((match) => match[1]!))];

const any = {} as const;
const methods = ["limits", "github.list", "github.item", "github.comment", "github.diff", "github.act", "computers.list", "computers.link", "computers.back", "computers.forget", "computers.servers", "computers.sessions", "sync.state", "sync.content", "sync.receive", "sync.now", "sync.status", "secrets.waiting", "secrets.answer", "agents", "agents.turn", "name"];
const Rpc = { id: "opopencode", methods: Object.fromEntries(methods.map((name) => [name, { input: any, output: any }])), events: { secret: { schema: { type: "object" } } } };

export default {
  id: "opopencode",
  async setup(ctx: Json) {
    const cwd: string = ctx.location.directory;
    const computers = new Computers(ctx.storage);
    const sync = new Sync();
    const stopSync = sync.start(() => computers.list());
    off.ids ??= new Set((await ctx.storage.get(OFF)) ?? []);
    const isOn = (id: string) => !off.ids!.has(id);
    /** Only the plans of providers that are on here. */
    const limits = async (refresh = false) => {
      const found = await ctx.provider.list();
      return limitsFor([...(found?.data ?? found).map((each: Json) => each.id), ...Object.keys(KINDS)].filter(isOn), refresh);
    };

    await addTools(ctx, computers, limits);

    await ctx.session.hook("context", (event: Json) => { event.system.push({ type: "text", text: GUIDANCE }); });

    // Told once per session and window level, so a long turn isn't reminded at every step.
    const told = new Map<string, string>();
    await ctx.session.hook("experimental.step", async (event: Json) => {
      if (!event.first) return;
      void limits().catch(() => {});
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => null);
      const provider = session?.model?.providerID ?? session?.data?.model?.providerID;
      const warning = provider === undefined ? null : limitWarning(provider);
      const level = warning === null ? "" : (limitsOf(provider)?.windows ?? []).map((window) => `${window.label}${window.used >= 90}`).join();
      if (warning === null || told.get(event.sessionID) === level) return;
      told.set(event.sessionID, level);
      event.messages.push({ text: warning, description: "Told the agent about your usage limit" });
    });

    await ctx.session.hook("retry", async (event: Json) => {
      if ((ctx.options?.onLimit ?? "wait") !== "wait" || !isLimitError(event.error.message)) return;
      const reset = resetOf(limitsOf(event.model.providerID, await limits(true)));
      if (reset !== null) event.decision = { retry: true, delay: reset - Date.now() + 60_000 };
    });

    await ctx.permission.hook("evaluate", (event: Json) => {
      if (event.metadata?.askFirst && event.effect === "allow") event.effect = "ask";
      const risk = event.effect === "ask" && event.resources.map(riskOf).find(Boolean);
      if (risk) event.message = risk;
    });

    const host: Host = {
      cwd, instructions: GUIDANCE,
      load: (key) => ctx.storage.get(key),
      save: (key, value) => ctx.storage.set(key, value),
      permit: (sessionID, agent, request) => ctx.permission.assert({ sessionID, ...(agent ? { agent } : {}), ...request, metadata: { ...request.metadata, opopencode: true } }),
      ask: async (sessionID, title, fields) => {
        const form = await ctx.session.form.create({ sessionID, title, fields, metadata: { kind: "question", opopencode: true } });
        return new Promise((resolve) => answers.set(form.id ?? form.data?.id, resolve));
      },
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
    let auto: string | undefined;
    // The mode menu reads Plan, Auto, Build. OpenCode puts its default first, so Plan is the default and new chats start in it.
    await ctx.agent.transform((editor: Json) => {
      if (editor.get("plan")) editor.default("plan");
      if (auto === undefined || !isOn(AGY)) return;
      const build = editor.get("build");
      editor.update(AUTO, (agent: Json) => Object.assign(agent, {
        ...(build ? structuredClone(build) : {}), name: "Auto", description: "Antigravity decides by itself what is safe to run",
        // Only Antigravity has it, so picking it picks an Antigravity model.
        model: { providerID: AGY, id: auto }, mode: "primary", hidden: false,
        // What the user denies stays denied; what would ask is left to Antigravity.
        permissions: [{ action: "*", resource: "*", effect: "allow" }, ...(build?.permissions ?? []).filter((rule: Json) => rule.effect === "deny")],
      }));
      // The others keep the order they were added in.
      if (build) { const copy = structuredClone(build); editor.remove("build"); editor.update("build", (agent: Json) => Object.assign(agent, copy)); }
    });

    const offers = new Map<string, (refresh?: boolean) => Promise<Offer>>();
    for (const kind of Object.values(KINDS)) {
      let offer: Offer = { models: [], commands: [] };
      await ctx.provider.transform((editor: Json) => {
        if (offer.models.length === 0 || !isOn(kind.id)) return;
        editor.add({
          info: { id: kind.id, name: kind.name, activation: "enabled", package: `aisdk:${kind.id}` },
          models: offer.models.map(({ id, name, efforts, context }) => ({
            id, modelID: id, providerID: kind.id, type: "chat", family: kind.id, name, package: `aisdk:${kind.id}`, settings: {},
            capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] }, variants: efforts.map((effort) => ({ id: effort })), time: { released: 0 }, cost: [], status: "active", enabled: true,
            limit: { context, output: 64_000 },
          })),
        });
      });
      if (kind.id === AGY) await ctx.command.transform((editor: Json) => {
        if (isOn(AGY)) for (const { name, description } of offer.commands) editor.add({
          name: `agy-${name}`, description: `Antigravity: ${description}`,
          execute: async ({ sessionID, prompt, delivery }: Json) => {
            const session = await ctx.session.get({ sessionID });
            if ((session?.model ?? session?.data?.model)?.providerID !== AGY) await ctx.session.switchModel({ sessionID, model: { providerID: AGY, id: offer.models[0]!.id } });
            await ctx.session.prompt({ sessionID, ...prompt, text: `/${name} ${prompt.text ?? ""}`.trim(), delivery });
          },
        });
      });
      // Starting the CLI to ask takes seconds; the provider appears once it has answered.
      const look = async (refresh = false) => {
        const found = await offerOf(kind.id, cwd, refresh);
        if (found.models.length === 0 || found === offer) return found;
        offer = found;
        await ctx.provider.reload();
        if (kind.id === AGY) { auto = found.models[0]!.id; await Promise.all([ctx.command.reload(), ctx.agent.reload()]); }
        return found;
      };
      offers.set(kind.id, look);
      if (isOn(kind.id)) void look().catch(() => {});
      await ctx.aisdk.hook("sdk", (event: Json) => { event.sdk = { languageModel: (id: string) => languageModel(kind.id, id, host) }; }, { providerID: kind.id });
      await ctx.aisdk.hook("language", (event: Json) => { event.language = languageModel(kind.id, String(event.model.modelID ?? event.model.id), host); }, { providerID: kind.id });
      await ctx.session.hook("model.request", (event: Json) => {
        Object.assign(event.headers, { "x-opopencode-session": event.sessionID, "x-opopencode-kind": event.kind, "x-opopencode-agent": event.agent ?? "", "x-opopencode-effort": event.model.variant ?? "" });
      }, { providerID: kind.id });
      await ctx.session.hook("title", (event: Json) => {
        const first = event.messages.find((message: Json) => message.role === "user")?.content;
        const text = (typeof first === "string" ? first : (first ?? []).map((part: Json) => part.text ?? "").join(" ")).trim();
        // OpenCode wraps the message in its own request for a title.
        const said = (/<message>\s*([\s\S]*?)\s*<\/message>/.exec(text)?.[1] ?? text).trim();
        if (said) event.result = said.replace(/\s+/g, " ").slice(0, 60);
      }, { providerID: kind.id });
    }
    for (const name of ["context", "compaction", "generate", "title"]) await ctx.session.hook(name, (event: Json) => { if (!(event.model.providerID in KINDS)) plainHistory(event.messages); });

    // Turning an agent on or off counts for every open folder.
    const turned = async (id: string) => {
      if (isOn(id)) await offers.get(id)!();
      await Promise.all([ctx.provider.reload(), ...(id === AGY ? [ctx.command.reload(), ctx.agent.reload()] : [])]);
    };
    off.listeners.add(turned);

    const handlers: Record<string, (input: Json) => Promise<Json>> = {
      "limits": (input) => limits(input?.refresh === true),
      "github.list": ({ kind, search, state, limit }) => github.list(cwd, kind, search ?? "", state, limit),
      "github.diff": ({ number }) => github.diff(cwd, number),
      "github.act": async ({ kind, number, act }) => ({ text: await github.act(cwd, kind, number, act) }),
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
      "computers.servers": () => computers.list(),
      "computers.sessions": async ({ name }) => remote.sessionsOn(await computers.named(name)),
      "name": () => remote.ownName(),
      "sync.state": () => sync.state(),
      "sync.content": ({ keys }) => sync.content(keys),
      "sync.receive": ({ state, contents }) => sync.apply(state, contents),
      "sync.now": async ({ name }) => sync.run(await computers.named(name)),
      "sync.status": async () => sync.status(),
      "secrets.waiting": async () => [...waiting.values()].map(({ id, sessionID, title, command }) => ({ id, sessionID, title, command })),
      "agents": async ({ refresh }) => Promise.all(Object.values(KINDS).map(async (kind) => ({ id: kind.id, name: kind.name, on: isOn(kind.id), ...(isOn(kind.id) ? await offers.get(kind.id)!(refresh === true) : { models: [], commands: [] }) }))),
      "agents.turn": async ({ id, on }) => {
        if (!(id in KINDS)) throw new Error(`No agent is called ${id}`);
        const ids = new Set(off.ids);
        if (on) ids.delete(id); else ids.add(id);
        await ctx.storage.set(OFF, [...ids]);
        off.ids = ids;
        await Promise.all([...off.listeners].map((listener) => listener(id).catch(() => {})));
        return {};
      },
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
      for await (const event of ctx.event.subscribe({ types: ["form.replied", "form.cancelled", "session.deleted", "session.inbox.enqueued", "session.execution.interrupted"] })) {
        if (!live) return;
        if (event.type === "session.execution.interrupted") {
          if (event.data.reason === "user" || event.data.reason === "inactivity") interrupt(event.data.sessionID, new Date(event.created ?? Date.now()).getTime());
          continue;
        }
        if (event.type === "session.inbox.enqueued") {
          if (event.data.item?.type === "user" && event.data.item.delivery === "steer" && !steered.has(event.data.inboxID)) {
            // Every open project folder hears this event; the message interrupts once.
            steered.add(event.data.inboxID);
            steer(event.data.sessionID, event.data.item.payload?.text ?? "");
          }
          continue;
        }
        const id = event.data?.id;
        const answer = event.type === "form.replied" ? event.data.answer?.answer : null;
        if (event.type.startsWith("form.")) {
          answers.get(id)?.(event.type === "form.replied" ? event.data.answer : null);
          answers.delete(id);
          const question = asked.get(id);
          asked.delete(id);
          if (question !== undefined && answer !== null) await question.ctx.session.prompt({ sessionID: event.data.sessionID, text: `> ${question.question}\n\n${answer}`, delivery: "steer" }).catch(() => {});
        } else endChat(event.data?.sessionID);
      }
    })().catch(() => {});
    return () => { stopSync(); live = false; announcers.delete(announce); off.listeners.delete(turned); };
  },
};

const OFF = "agents.off";
// The agents the user turned off, and what each open folder does when that changes.
const off: { ids?: Set<string>; listeners: Set<(id: string) => Promise<void>> } = ((globalThis as Json).__opopencode_off ??= { listeners: new Set() });
const answers: Map<string, (answer: Record<string, Json> | null) => void> = ((globalThis as Json).__opopencode_answers2 ??= new Map());
const steered: Set<string> = ((globalThis as Json).__opopencode_steered ??= new Set());
