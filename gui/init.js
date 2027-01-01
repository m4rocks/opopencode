const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const githubPage = require("./github.page.js");
const logos = require("./logos.js");

const ID = "opopencode";
const HOUR = 3600000;

module.exports = plugin.defineWindow((ctx) => {
	const { Server, Servers, Sessions, Dialog, Toast, Composer, Layout, Embeds, Images, Models, System, Tabs, Theme } = ctx.services;
	const changed = ctx.CreateSignal();

	// --- The server half -------------------------------------------------------------------------------------------

	/** Where the shown session lives: its server and its folder. */
	function here() {
		const session = Sessions.Routed();
		return session ? { server: session.serverId, directory: session.directory } : { server: Servers.Current() || "local" };
	}

	/** The app's own server: what Settings and the sidebar show belongs to it, whichever computer's session is open. */
	const home = () => ({ server: (Servers.List().find((each) => each.isLocal) || Servers.List().find((each) => !each.key.startsWith(`${ID}:`)) || { key: "local" }).key });
	const callHome = (method, input) => call(method, input, home());

	async function call(method, input, where) {
		const options = where || here();
		for (let tries = 0; ; tries++) {
			const answer = await Server.RpcAsync(ID, method, input || {}, Object.assign({ timeout: 300 }, options));
			// A folder's plugins load on its first use, so the first call can come too early.
			if (!answer.ok && answer.json && answer.json.type === "rpc.unavailable" && tries < 20) {
				await task.wait(0.5);
				continue;
			}
			if (!answer.ok) throw new Error((answer.json && answer.json.message) || answer.error || "OPopencode isn't running on this server");
			const output = answer.json.output;
			if (output.error) throw new Error(output.error);
			return output.value;
		}
	}

	function say(text, bad) {
		Toast.Show({ title: text, variant: bad ? "error" : "success" });
	}

	/** Runs something the user pressed, and says so when it fails. */
	function attempt(work) {
		return async (event) => {
			try {
				await work(event);
			} catch (error) {
				say(String((error && error.message) || error), true);
			}
			changed.Fire();
		};
	}

	// --- Data the panel shows ----------------------------------------------------------------------------------------

	const state = { limits: null, computers: null, synced: {}, agents: null, agent: "", revealed: "", busy: "" };
	/** What each plan's line in the sidebar shows: nothing, or one model group instead of the tightest of all. */
	const shown = ctx.GetService("Store").Value("usage", {});
	const link = ctx.CreateEditor();

	async function loadLimits(refresh) {
		state.limits = await callHome("limits", { refresh: refresh === true });
		changed.Fire();
	}
	async function loadComputers() {
		[state.computers, state.synced] = await Promise.all([callHome("computers.list"), callHome("sync.status")]);
		changed.Fire();
	}
	/** Hands the linked computers to `app.js`, which puts their sessions in the sidebar. */
	const appHalf = ctx.GetService("Contracts").Use(ID);
	async function loadLinked() {
		const found = await callHome("computers.servers");
		const app = appHalf.Get();
		if (app) app.link(found);
	}
	async function loadAgents(refresh) {
		state.agents = await callHome("agents", { refresh: refresh === true });
		changed.Fire();
	}

	task.spawn(async () => {
		while (true) {
			await loadLimits().catch(() => {});
			await task.wait(300);
		}
	});

	// Turning a provider on or off in Settings changes whose limits there are to show.
	Models.Changed.Connect(() => { loadLimits().catch(() => {}); });

	function left(at) {
		const minutes = Math.max(1, Math.floor((at - Date.now()) / 60000));
		if (minutes < 60) return `${minutes}m`;
		if (minutes < 2880) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
		return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
	}

	// --- Small pieces ------------------------------------------------------------------------------------------------

	const weak = (text, more) => ui.text(text, Object.assign({ size: 12, color: "text-weak" }, more));
	const title = (text) => ui.text(text, { weight: "semibold", color: "text-strong" });

	// --- GitHub: a React page in an isolated web view ------------------------------------------------------------------

	const github = { id: null, where: null, error: "", ready: false };
	function post(payload) {
		if (github.id) Embeds.PostMessage(github.id, payload);
	}
	function colors() {
		const of = (name) => Theme.Resolve(name);
		post({ type: "colors", colors: { base: of("bg-base"), surface: of("surface-2"), text: of("text-base"), strong: of("text-strong"), weak: of("text-weak"), border: of("surface-4"), link: of("text-interactive"), success: of("status-success"), danger: of("status-danger"), warning: of("status-warning"), accent: of("accent"), onAccent: of("text-on-accent"), focus: of("border-focus") } });
	}
	Theme.Changed.Connect(() => colors());
	async function openGithub() {
		const where = here();
		if (github.id && github.where && github.where.directory === where.directory && github.where.server === where.server) return;
		if (github.id) Embeds.Close(github.id);
		github.id = null;
		github.where = where;
		if (!Embeds.Available()) {
			github.error = "This build of OpenCode can't show web pages in panels.";
			return;
		}
		github.ready = false;
		github.id = await Embeds.CreateAsync({ html: githubPage, title: "GitHub", backgroundColor: "bg-base" });
		// The app downloads its web engine on first use, and a view made before that stays blank.
		const id = github.id;
		task.delay(20, () => {
			if (github.ready || github.id !== id) return;
			Embeds.Close(id);
			github.id = null;
			attempt(openGithub)();
		});
	}
	Embeds.Message.Connect(async (id, payload) => {
		if (id !== github.id) return;
		const from = github.where;
		const ask = (method, input) => call(method, input, from);
		// The page tells answers apart by the id it sent.
		const reply = (answer) => { if (id === github.id) post(Object.assign({ id: payload.id }, answer)); };
		const { kind, number } = payload;
		try {
			if (payload.type === "ready") {
				if (github.ready) return;
				github.ready = true;
				colors();
				reply({ type: "rows", rows: await ask("github.list", { kind: "pr" }) });
			} else if (payload.type === "list") reply({ type: "rows", rows: await ask("github.list", { kind, search: payload.search, state: payload.state, limit: payload.limit }) });
			else if (payload.type === "open") reply({ type: "item", item: await ask("github.item", { kind, number }) });
			else if (payload.type === "diff") reply({ type: "diff", diff: await ask("github.diff", { number }) });
			else if (payload.type === "comment") {
				await ask("github.comment", { kind, number, body: payload.body });
				reply({ type: "done" });
			} else if (payload.type === "act") reply({ type: "done", text: (await ask("github.act", { kind, number, act: payload.act })).text });
			else if (payload.type === "link") { if (/^https?:\/\//i.test(payload.url)) System.OpenExternal(payload.url); }
			else if (payload.type === "start") Layout.NewDraft(from.directory, `Work on ${kind === "pr" ? "pull request" : "issue"} #${payload.item.number}: ${payload.item.title}\n${payload.item.url}`);
		} catch (error) {
			reply({ type: "error", text: String((error && error.message) || error) });
		}
	});

	ctx.AddPanel({
		id: "github", title: "GitHub", icon: "github", description: "Pull requests and issues", width: 420,
		onFocus: () => attempt(openGithub)(),
		render: () => github.id
			? ui.col({ w: "full", h: "full", fill: "bg-base", pt: 8 }, [ui.embed({ key: github.id, embed: github.id, grow: 1, w: "full", label: "GitHub" })])
			: ui.col({ w: "full", h: "full", fill: "bg-base", pad: 16 }, [weak(github.error || "Opening GitHub…")]),
	});
	ctx.AddCommand({ id: "github", title: "GitHub: pull requests and issues", slash: { name: "github" }, run: () => Layout.TogglePanel("github") });

	// --- Around the message box: Auto and a cold cache ---------------------------------------------------------------

	// Auto is Antigravity's alone. OpenCode remembers a model for each mode, so going to or from Auto would change the
	// model; it is put back. Choosing another provider's model while in Auto goes back to Build.
	const AGY = "google-antigravity";
	let before = { agent: "", model: null, session: "" };
	ctx.AddSlot({
		id: "auto", at: "composer.toolbar",
		render: (view, props) => {
			const now = { agent: Composer.Agent() || "", model: Composer.Model(), session: props.sessionId || "" };
			const was = before;
			before = now;
			if (was.session !== now.session || !was.model || !now.model) return null;
			const same = was.model.providerId === now.model.providerId && was.model.modelId === now.model.modelId;
			if (was.agent !== now.agent && (was.agent === "auto" || now.agent === "auto") && !same && was.model.providerId === AGY) {
				task.spawn(async () => { Composer.SetModel(AGY, was.model.modelId, was.model.variant); });
			} else if (was.agent === "auto" && now.agent === "auto" && !same && now.model.providerId !== AGY) {
				task.spawn(async () => { Composer.SetAgent("build"); Composer.SetModel(now.model.providerId, now.model.modelId, now.model.variant); });
			}
			return null;
		},
	});
	const CACHE = { anthropic: 5 * 60000, "claude-agent": HOUR };
	/**
	 * Lines joined to the message box's top edge, as in m4code. Add one with `addNotice`; those that show at once stack.
	 * `show` gets the slot's props and returns nothing, or `{ text, icon, tone?, action?: { text, run }, dismiss? }`. `dismiss`
	 * names this occurrence: the X hides the line until `show` gives another name.
	 */
	const notices = [];
	const dismissed = new Map();
	function addNotice(id, show) {
		notices.push({ id, show });
	}
	function noticeRow(view, { key, text, icon, tone, action, dismiss }) {
		return ui.row({ key, w: "full", gap: 10, pl: 16, pr: 10, py: 8, minH: 40, align: "center", role: "status" }, [
			ui.icon(icon, { size: 14, color: tone || "text-weak" }),
			ui.text(text, { size: 13, color: "text-base", grow: 1, shrink: true, truncate: true, help: text }),
			action ? ui.button({ text: action.text, size: "small", onPress: view.Handler(attempt(action.run)) }) : null,
			dismiss === undefined ? null : ui.iconButton({ icon: "close-small", label: "Dismiss", size: "small", onPress: view.Handler(() => { dismissed.set(key, dismiss); changed.Fire(); }) }),
		].filter(Boolean));
	}
	// The block reaches under the message box, which is drawn over its lower end.
	const UNDER = 16;
	ctx.AddSlot({
		id: "notices", at: "composer.before",
		render: (view, props) => {
			const rows = [];
			for (const { id, show } of notices) {
				const notice = show(props);
				const key = `${id}:${props.sessionId || ""}`;
				if (!notice || (notice.dismiss !== undefined && dismissed.get(key) === notice.dismiss)) continue;
				if (rows.length > 0) rows.push(ui.box({ key: `${key}-line`, w: "full", h: 1, fill: "surface-3" }));
				rows.push(noticeRow(view, Object.assign({ key }, notice)));
			}
			return rows.length === 0 ? null : ui.col({ w: "full", pb: UNDER, mb: -(8 + UNDER), radius: 12, fill: "surface-1" }, rows);
		},
	});

	addNotice("cold", (props) => {
		const session = props.sessionId && Sessions.Get(props.sessionId);
		const life = session && CACHE[session.providerId];
		const usage = session && session.usage;
		const tokens = usage ? (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0) : 0;
		if (!life || session.busy || tokens < 20000 || !session.updated || Date.now() - session.updated < life) return null;
		return { icon: "clock", tone: "status-warning", text: `Prompt cache expired (~${Math.round(tokens / 1000)}k tokens). Your next message re-reads the whole chat.`, dismiss: session.usageMessageId || "" };
	});
	task.spawn(async () => {
		while (true) {
			await task.wait(30);
			changed.Fire();
		}
	});

	// --- Close ---------------------------------------------------------------------------------------------------------

	function sessionOf(id) {
		return Sessions.List({ server: "*" }).find((each) => each.id === id) || Sessions.Get(id);
	}
	ctx.AddMenuItem({
		menu: "session.row", id: "close", title: "Stop and archive",
		run: attempt(async (id) => {
			const session = sessionOf(id);
			const options = { server: session && session.serverId };
			await Server.RequestAsync("POST", `/api/session/${id}/interrupt`, {}, options);
			const done = await Server.RequestAsync("PATCH", `/api/session/${id}`, { archived: true }, options);
			if (!done.ok) throw new Error(done.error || "Could not archive it");
		}),
	});
	// Closing a session's tab archives it, so it leaves the `@` menu and the recent list too. Opening it again brings it
	// back. A tab also leaves a window by moving to another one, so the other windows are asked first.
	const closing = ctx.GetService("Store").Memory("closing", {});
	const kept = ctx.GetService("Store").Memory("kept", {});
	const closed = ctx.GetService("Store").Memory("closed", {});
	const openTabs = () => new Map(Tabs.List().filter((tab) => tab.sessionId).map((tab) => [tab.sessionId, tab.server]));
	let tabs = openTabs();
	function archive(id, server, archived) {
		return Server.RequestAsync("PATCH", `/api/session/${id}`, { archived }, { server });
	}
	function keepMine() {
		const mine = openTabs();
		const asked = Object.entries(closing.Get()).filter(([id, at]) => mine.has(id) && kept.Get()[id] !== at);
		if (asked.length > 0) kept.Set(Object.assign({}, kept.Get(), Object.fromEntries(asked)));
	}
	async function onClosed(id, server) {
		const at = Date.now();
		closing.Set(Object.assign({}, closing.Get(), { [id]: at }));
		await task.wait(3);
		if (closing.Get()[id] !== at || kept.Get()[id] === at || openTabs().has(id)) return;
		// Its server was removed or went away: nobody closed the session.
		if (!Servers.List().some((each) => each.key === server && each.state === "ready")) return;
		const session = Sessions.Get(id, server);
		if (!session || session.busy || session.parentId) return;
		const done = await archive(id, server, true);
		if (done.ok) closed.Set(Object.assign({}, closed.Get(), { [id]: true }));
	}
	closing.Changed.Connect(keepMine);
	keepMine();
	Tabs.Changed.Connect(() => {
		const was = tabs;
		tabs = openTabs();
		for (const [id, server] of was) if (!tabs.has(id)) task.spawn(() => onClosed(id, server));
		for (const [id, server] of tabs) {
			if (was.has(id) || !closed.Get()[id]) continue;
			closed.Set(Object.assign({}, closed.Get(), { [id]: false }));
			task.spawn(() => archive(id, server, false));
		}
	});

	// --- Usage limits at the foot of the sidebar ------------------------------------------------------------------------

	const marks = {};
	for (const id of Object.keys(logos)) marks[id] = Images.FromSvg(logos[id]);
	const SHORT = { codex: "Codex", antigravity: "Antigravity", vibe: "Mistral" };
	const toneOf = (used) => (used >= 90 ? "status-danger" : used >= 70 ? "status-warning" : "text-weak");

	/** Antigravity counts its model groups apart: "Gemini Models, week" is the week of "Gemini Models". */
	const groupOf = (one) => (one.label.includes(", ") ? one.label.slice(0, one.label.lastIndexOf(", ")) : "");

	/** How full a limit is, with a tick where even spending would be by now: a fill past it runs out before the reset. */
	function meter(one) {
		const even = one.ahead === null ? null : Math.min(99, Math.max(1, one.used - one.ahead));
		const bar = (x, y, w, h, fill) => ({ kind: /** @type {"rect"} */ ("rect"), rect: [x, y, w, h], fill });
		return ui.canvas({
			w: "full", h: 8, viewBox: [100, 8], label: `${one.used}% used`,
			shapes: [bar(0, 2, 100, 4, "surface-3"), bar(0, 2, one.used, 4, toneOf(one.used))].concat(even === null ? [] : [bar(even - 0.6, 0, 1.2, 8, "text-strong")]),
		});
	}
	function limitDetails(each) {
		return ui.col({ w: 280, gap: 10, pad: 10 }, [
			ui.row({ gap: 8, align: "center" }, [ui.image({ image: marks[each.id], w: 14, h: 14 }), title(each.name)]),
		].concat(each.windows.map((one) =>
			ui.col({ key: one.label, w: "full", gap: 4 }, [
				ui.row({ w: "full", gap: 8 }, [ui.text(one.label, { size: 12 }), ui.spacer(), ui.text(`${one.used}% used`, { size: 12, tabular: true })]),
				meter(one),
				ui.row({ w: "full", gap: 8 }, [
					one.ahead === null ? null : ui.text(one.ahead > 5 ? `Ahead (+${one.ahead}%)` : one.ahead < -5 ? `Under (${one.ahead}%)` : "On pace", { size: 12, color: one.ahead > 5 ? "status-warning" : one.ahead < -5 ? "status-success" : "text-weak" }),
					ui.spacer(),
					one.resetsAt ? weak(`Resets in ${left(one.resetsAt)}`) : null,
				].filter(Boolean)),
			]))));
	}
	ctx.AddSlot({
		id: "limits", at: "sidebar.footer",
		render: (view) => {
			const rows = (state.limits || []).filter((each) => shown.Get()[each.id] !== "off").map((each) => {
				const group = shown.Get()[each.id];
				const own = group ? each.windows.filter((one) => groupOf(one) === group) : [];
				return own.length > 0 ? Object.assign({}, each, { windows: own }) : each;
			}).filter((each) => each.windows.length > 0);
			if (rows.length === 0) return null;
			return ui.col({ w: "full", gap: 2, label: "Usage limits" }, rows.map((each) => {
				// The limit that stops the agent first.
				const worst = each.windows.reduce((a, b) => (b.used > a.used ? b : a));
				return ui.row({ key: each.id, w: "full" }, [ui.tooltip({ side: "right", align: "end", gap: 10, grow: 1, shrink: true }, [
					ui.row({
						w: "full", grow: 1, h: 26, gap: 8, px: 8, radius: 6, align: "center", hover: "surface-hover", role: "button",
						label: `${each.name}: ${worst.used}% used`, onPress: view.Handler(attempt(() => loadLimits(true))),
					}, [
						ui.image({ image: marks[each.id], w: 14, h: 14 }),
						ui.text(SHORT[each.id], { size: 12, color: "text-weak", w: 72, truncate: true }),
						ui.box({ grow: 1, shrink: true }, [meter(worst)]),
						ui.row({ minW: 30, justify: "end" }, [ui.text(worst.used >= 100 && worst.resetsAt ? `back in ${left(worst.resetsAt)}` : `${worst.used}%`, { size: 12, color: worst.used >= 70 ? "text-strong" : "text-weak", tabular: true })]),
					]),
					limitDetails(each),
				])]);
			}));
		},
	});

	// --- Settings -----------------------------------------------------------------------------------------------------

	/** One line on the last sync. Keys never travel, so what is missing one is named. */
	function syncText(last) {
		if (!last) return "Skills, settings, agents, commands and AGENTS.md sync every minute";
		if (last.error) return `Sync failed: ${last.error}`;
		const moved = last.received.changed.length + last.received.deleted.length + last.sent.changed.length + last.sent.deleted.length;
		const missing = last.received.missing.concat(last.sent.missing);
		const stayed = last.skipped.length;
		return `Synced ${new Date(last.at).toTimeString().slice(0, 5)}, ${moved} changed${stayed ? `, ${stayed} can't be shared` : ""}${missing.length ? `. Fill in by hand: ${missing.join(", ")}` : ""}`;
	}
	ctx.AddSettingsPage({
		id: "computers", title: "Linked computers", page: "servers",
		entries: [{ id: "link-computer", title: "Link a computer", keywords: "pair remote computer link" }],
		render: (view) => {
			if (!state.computers) { task.spawn(() => attempt(loadComputers)()); }
			return ui.settingsList({ title: "Linked computers" }, [
				ui.settingsRow({ id: "link-computer", title: "Link a computer", description: "On the other computer, open Settings, Pairing and paste its link here. Each then shows the other's sessions, and agents on each can work on the other. Both get full access." }, ui.row({ gap: 8, align: "center" }, [
					ui.field({ editor: link, placeholder: "https://…/auth/connect/…", w: 230 }),
					ui.button({ text: "Link", disabled: link.Text().trim() === "", onPress: view.Handler(attempt(async () => {
						const server = home();
						const [pairing, info] = await Promise.all([Server.PairAsync(server), Server.RequestAsync("GET", "/api/info", undefined, server)]);
						const invite = pairing && info.ok ? { code: pairing.code, urls: info.json.urls } : undefined;
						const { name, problem } = await call("computers.link", { link: link.Text(), invite }, server);
						if (problem) say(`Linked ${name}, but it can't work here yet: ${problem}`, true);
						else say(`Linked ${name} both ways`);
						link.SetText("");
						await Promise.all([loadComputers(), loadLinked()]);
					})) }),
				])),
			].concat((state.computers || []).map((each) =>
				ui.settingsRow({ key: each.name, id: `linked-computer-${each.name}`, title: each.name, description: syncText(state.synced[each.name]) }, ui.row({ gap: 8 }, [
					ui.button({ text: "Sync now", loading: state.busy === each.name, onPress: view.Handler(attempt(async () => {
						state.busy = each.name;
						changed.Fire();
						try { await callHome("sync.now", { name: each.name }); } finally { state.busy = ""; await loadComputers(); }
					})) }),
					ui.button({ text: "Forget", onPress: view.Handler(attempt(async () => { await callHome("computers.forget", { name: each.name }); await Promise.all([loadComputers(), loadLinked()]); })) }),
				])))));
		},
	});
	link.Changed.Connect(() => changed.Fire());
	ctx.AddServerSource({
		id: "linked", title: "Linked computers",
		row: (view, { id, health }) => ui.row({ grow: 1, shrink: true, minW: 0, gap: 10 }, [
			ui.serverIndicator(health ? { health } : {}),
			ui.col({ grow: 1, shrink: true, minW: 0, gap: 6 }, [
				ui.text(id, { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", truncate: true }),
				ui.text("Linked below", { size: 11, lineHeight: 11, color: "text-muted" }),
			]),
		]),
		remove: (name) => { task.spawn(attempt(async () => { await callHome("computers.forget", { name }); await Promise.all([loadComputers(), loadLinked()]); })); },
	});
	// A computer that links back from its own side shows up here within a minute.
	appHalf.Changed.Connect(() => { task.spawn(() => loadLinked().catch(() => {})); });
	task.spawn(async () => { while (true) { await loadLinked().catch(() => {}); await task.wait(60); } });

	const LIMITS = { "google-antigravity": "antigravity", "mistral-vibe": "vibe" };
	const planOf = (agent) => (state.limits || []).find((each) => each.id === LIMITS[agent.id]);
	const turn = (view, agent) => ui.switch({
		key: `${agent.id}-switch`, label: `Use ${agent.name}`, checked: agent.on, disabled: state.busy !== "",
		onChange: view.Handler(attempt(async (event) => {
			const on = event.checked === true;
			state.busy = agent.id;
			state.agents = state.agents.map((each) => (each.id === agent.id ? Object.assign({}, each, { on }) : each));
			changed.Fire();
			try { await callHome("agents.turn", { id: agent.id, on }); } finally {
				await Promise.all([loadAgents(), loadLimits()]).finally(() => { state.busy = ""; });
			}
		})),
	});
	function statusOf(agent) {
		if (state.busy === agent.id) return agent.on ? "Starting…" : "Turning off…";
		if (!agent.on) return "Off";
		if (agent.models.length === 0) return "Not available";
		return `${agent.models.length} ${agent.models.length === 1 ? "model" : "models"}${agent.version ? `, version ${agent.version}` : ""}`;
	}
	function agentList(view) {
		return ui.settingsList({}, state.agents.map((agent) =>
			ui.row({ key: agent.id, w: "full", gap: 12, py: 12, align: "center" }, [
				ui.row({
					grow: 1, shrink: true, gap: 12, align: "center", role: "button", label: `${agent.name} settings`, cursor: "pointer",
					onPress: view.Handler(() => { state.agent = agent.id; changed.Fire(); }),
				}, [
					ui.image({ image: marks[LIMITS[agent.id]], w: 20, h: 20 }),
					ui.col({ grow: 1, shrink: true, gap: 2 }, [title(agent.name), weak(statusOf(agent))]),
					ui.icon("chevron-right", { size: 16, color: "text-weak" }),
				]),
				turn(view, agent),
			])));
	}
	function agentDetails(view, agent) {
		const plan = planOf(agent);
		const windows = (plan && plan.windows) || [];
		const groups = [...new Set(windows.map(groupOf))].filter(Boolean);
		const broken = agent.on && agent.models.length === 0 && state.busy !== agent.id;
		return ui.col({ key: agent.id, w: "full", gap: 24 }, [
			ui.row({ w: "full", gap: 10, align: "center" }, [
				ui.iconButton({ icon: "arrow-left", label: "Back to Agent Providers", onPress: view.Handler(() => { state.agent = ""; changed.Fire(); }) }),
				ui.image({ image: marks[LIMITS[agent.id]], w: 20, h: 20 }),
				title(agent.name),
			]),
			ui.settingsList({ key: `${agent.id}-general` }, [
				ui.settingsRow({
					id: `${agent.id}-account`, title: `Use ${agent.name}`,
					description: broken ? `${agent.error || "It offered no models"}. Install it and sign in there, then press Check again.` : agent.on ? `${statusOf(agent)}. Signed in through its own app.` : "Off: its models, commands and limits are hidden",
				}, turn(view, agent)),
				agent.on ? ui.settingsRow({ id: `${agent.id}-usage`, title: "Usage in the sidebar", description: groups.length > 1 ? "Which model group its line follows" : "Its line under the session list" }, ui.row({ justify: "end" }, [ui.select({
					value: shown.Get()[LIMITS[agent.id]] || "all",
					options: [{ value: "all", label: groups.length > 1 ? "The fullest group" : "Shown" }].concat(groups.length > 1 ? groups.map((group) => ({ value: group, label: group })) : [], [{ value: "off", label: "Hidden" }]),
					onChange: view.Handler((event) => { shown.Set(Object.assign({}, shown.Get(), { [LIMITS[agent.id]]: event.value === "all" ? "" : event.value })); changed.Fire(); }),
				})])) : null,
			].filter(Boolean)),
			agent.on && windows.length > 0 ? ui.settingsList({ title: "Usage limits" }, windows.map((one) =>
				ui.settingsRow({ key: one.label, id: `${agent.id}-${one.label}`, title: one.label, description: one.resetsAt ? `Resets in ${left(one.resetsAt)}` : undefined }, ui.row({ w: 210, gap: 10, align: "center" }, [
					ui.box({ grow: 1, shrink: true }, [meter(one)]), ui.row({ minW: 34, justify: "end" }, [weak(`${one.used}%`, { tabular: true })]),
				])))) : null,
		].filter(Boolean));
	}
	ctx.AddSettingsPage({
		id: "agents", title: "Agent Providers", description: "Agents that run through their own apps, with their own tools and sign-in", icon: "providers",
		entries: [
			{ id: "google-antigravity-account", title: "Antigravity", keywords: "agent provider enable disable account" }, { id: "google-antigravity-usage", title: "Antigravity usage in the sidebar", keywords: "model group limits quota" },
			{ id: "mistral-vibe-account", title: "Mistral Vibe", keywords: "agent provider enable disable account" }, { id: "mistral-vibe-usage", title: "Mistral Vibe usage in the sidebar", keywords: "limits quota" },
		],
		renderActions: (view) => ui.button({ text: "Check again", loading: state.busy === "agents", disabled: state.busy !== "", onPress: view.Handler(attempt(async () => {
			state.busy = "agents";
			changed.Fire();
			try { await Promise.all([loadAgents(true), loadLimits(true)]); } finally { state.busy = ""; }
		})) }),
		render: (view, props) => {
			if (!state.agents) { task.spawn(() => attempt(loadAgents)()); return weak("Asking the agents…"); }
			// A search result is a row on one agent's page.
			const found = props.target && props.target !== state.revealed && state.agents.find((each) => String(props.target).startsWith(each.id));
			const agent = found || state.agents.find((each) => each.id === state.agent);
			state.revealed = props.target || "";
			if (found) state.agent = found.id;
			return agent ? agentDetails(view, agent) : agentList(view);
		},
	});

	// --- Referencing another session ------------------------------------------------------------------------------------

	// The pill is the one OpenCode's own `@` menu makes.
	function refer(id) {
		const session = sessionOf(id);
		if (!session) return;
		if (!Composer.Active()) throw new Error("Open a chat first, then reference a session in it");
		const at = here();
		if (session.serverId !== at.server) throw new Error("That session is on another computer. Ask the agent to read it with its computers tool");
		if (Sessions.Routed() && Sessions.Routed().id === id) throw new Error("That is the chat you are in");
		Composer.InsertPill(`session:${id}`, `@${session.title || "Untitled"}`);
		Composer.Focus();
	}
	ctx.AddMenuItem({ menu: "session.row", id: "reference", title: "Reference in chat", when: (id) => !(Sessions.Routed() && Sessions.Routed().id === id), run: attempt(async (id) => refer(id)) });
	// --- In the conversation --------------------------------------------------------------------------------------------

	ctx.AddMenuItem({
		menu: "session.message", id: "retry-model", title: "Retry with another model…",
		when: (id, context) => !!context && context.role === "user",
		run: (id, context) => attempt(async () => {
			const picked = await Dialog.SelectAsync({ title: "Retry with", placeholder: "Search models", options: Models.List().map((each) => ({ value: `${each.providerId}/${each.modelId}`, label: each.name || each.modelId, description: each.providerId })) });
			if (!picked) return;
			const at = picked.indexOf("/");
			const session = Sessions.Get(context.sessionId);
			const options = { server: session && session.serverId };
			const base = `/api/session/${context.sessionId}`;
			for (const [path, body] of [
				[`${base}/revert/stage`, { messageID: id, files: false }],
				[`${base}/revert/commit`, {}],
				[`${base}/model`, { model: { providerID: picked.slice(0, at), id: picked.slice(at + 1) } }],
				[`${base}/prompt`, { text: context.text }],
			]) {
				const done = await Server.RequestAsync("POST", String(path), body, options);
				if (!done.ok) throw new Error((done.json && done.json.message) || done.error || `${path} failed`);
			}
		})(),
	});

	// --- Passwords the agent never sees -----------------------------------------------------------------------------------

	const asking = new Set();
	Server.OnEvent(`rpc.${ID}.secret`, { server: "*" }).Connect(async (event) => {
		const wait = event.data && event.data.id ? event.data : event.data && event.data.data;
		// Every window hears this; the one showing the session asks.
		if (!wait || asking.has(wait.id) || !Sessions.Routed() || Sessions.Routed().id !== wait.sessionID) return;
		asking.add(wait.id);
		const secret = await Dialog.PromptAsync({ title: wait.title, body: `The agent won't see what you type. It runs:\n${wait.command}`, placeholder: "Password or key", confirmLabel: "Run", secret: true });
		try {
			await call("secrets.answer", { id: wait.id, secret: secret || null });
		} catch (error) {
			say(String(error.message || error), true);
		}
	});
});
