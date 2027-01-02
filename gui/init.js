const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const appearancePage = require("./appearance.js");
const updatesPage = require("./updates.js");
const skillsPage = require("./skills.js");

const ID = "opopencode";

module.exports = plugin.defineWindow((ctx) => {
	const { Server, Servers, Sessions, Dialog, Toast, Composer, Layout, Embeds, Images, Models, System, Tabs, Theme } = ctx.services;
	const dataDir = ctx.GetService("App").PluginDataDir();
	const told = ctx.GetService("Store").Memory("told", {});
	/** Once for all windows of this launch. */
	function tellOnce(key, toast) {
		if (told.Get()[key]) return;
		told.Set(Object.assign({}, told.Get(), { [key]: true }));
		Toast.Show(Object.assign({ duration: 15000 }, toast));
	}
	// In a session of another computer the app takes this from there, unless it has a copy of its own (src/window.ts).
	// Such a borrowed one reaches nothing on this computer, so it leaves everything to the copy.
	if (/(^|[\\/])srv_[^\\/]*$/.test(dataDir)) {
		tellOnce("borrowed", { title: "OPopencode is off in this session", description: "Sessions of other computers need OPopencode on this one too. If it is installed, restart OpenCode." });
		return;
	}
	const changed = ctx.CreateSignal();
	function events(name) {
		try { return Server.OnEvent(name, { server: "*" }); }
		catch { return Server.OnEvent(name); }
	}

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

	const state = { limits: null, away: null, computers: null, linked: null, synced: {}, busy: "" };
	/** What each plan's line in the sidebar shows: nothing, or one model group instead of the tightest of all. */
	const shown = ctx.GetService("Store").Value("usage", {});
	const link = ctx.CreateEditor();
	const updates = updatesPage.setup(ctx, { ui, callHome, attempt, task, changed, say, Dialog });

	async function loadLimits(refresh) {
		const input = { refresh: refresh === true };
		const { server } = here();
		// A session of a linked computer uses the plans that one is signed in to.
		const away = server === home().server ? Promise.resolve(null) : call("limits", input, { server }).then((plans) => ({ server, plans }), () => null);
		state.limits = await callHome("limits", input);
		changed.Fire();
		const found = await away;
		if (here().server !== server) return;
		state.away = found;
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
		state.linked = found;
		const app = appHalf.Get();
		if (app) app.link(found);
	}

	async function keepCopy() {
		const copied = await callHome("window.install", { dir: dataDir });
		if (copied === "new") tellOnce(copied, { title: "Restart OpenCode once", description: "OPopencode then also works in sessions of linked computers." });
		if (copied === "changed") tellOnce(copied, { title: "OPopencode was updated", description: "Restart OpenCode to use the new version." });
	}
	task.spawn(async () => {
		while (true) {
			keepCopy().catch(() => {});
			await loadLimits().catch(() => {});
			await task.wait(300);
		}
	});

	// Turning a provider on or off in Settings changes whose limits there are to show.
	Models.Changed.Connect(() => { loadLimits().catch(() => {}); });

	function left(at) {
		const minutes = Math.max(1, Math.floor((at - Date.now()) / 60000));
		if (minutes < 60) return `${minutes}m`;
		if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
		return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
	}

	// --- Small pieces ------------------------------------------------------------------------------------------------

	const weak = (text, more) => ui.text(text, Object.assign({ size: 12, color: "text-weak" }, more));
	const title = (text) => ui.text(text, { weight: "semibold", color: "text-strong" });
	// --- Parts, each in a file of its own -----------------------------------------------------------------------------

	/** @type {any} */
	const shared = { ID, ui, task, call, callHome, home, here, attempt, say, changed, events, state, shown, loadLimits, loadComputers, loadLinked, left, weak, title, Server, Servers, Sessions, Dialog, Toast, Composer, Layout, Embeds, Images, Models, System, Tabs, Theme };
	const part = (module) => Object.assign(shared, module.setup(ctx, shared));
	part(require("./github.js"));
	part(require("./notices.js"));
	part(require("./permissions.js"));
	part(require("./sessions.js"));
	part(require("./limits.js"));
	part(require("./agents.js"));
	part(require("./settings.js"));
	const { sessionOf } = shared;
	const { appearance, remember, syncAppearance, describe } = appearancePage({ Store: ctx.services.Store, Theme, home, call, changed });

	// --- Settings -----------------------------------------------------------------------------------------------------

	/** One line on the last sync. Keys never travel, so what is missing one is named, and so is what was held back. */
	function syncText(last) {
		if (!last) return "Skills, settings, agents, commands and AGENTS.md sync every minute";
		// A computer on an older OPopencode already says what to do.
		if (last.error) return /runs an older/.test(last.error) ? last.error : `Sync failed: ${last.error}`;
		const moved = last.received.changed.length + last.received.deleted.length + last.sent.changed.length + last.sent.deleted.length;
		const missing = last.received.missing.concat(last.sent.missing);
		const stayed = last.skipped.map((each) => `${each.key.replace(/^(skill|file|config)\//, "")}: ${each.why}`);
		const held = stayed.length ? `. Not synced: ${stayed.slice(0, 3).join("; ")}${stayed.length > 3 ? `; and ${stayed.length - 3} more` : ""}` : "";
		return `Synced ${new Date(last.at).toTimeString().slice(0, 5)}, ${moved} changed${held}${missing.length ? `. Fill in by hand: ${missing.join(", ")}` : ""}`;
	}
	ctx.AddSettingsPage({
		id: "computers", title: "Linked computers", page: "servers",
		entries: [{ id: "link-computer", title: "Link a computer", keywords: "pair remote computer link" }],
		render: (view) => {
			if (!state.computers) { task.spawn(() => attempt(loadComputers)()); }
			const computers = ui.settingsList({ title: "Linked computers" }, [
				ui.settingsRow({ id: "appearance", title: "Sync color scheme", description: describe((state.computers || []).length > 0) }, ui.switch({
					key: "appearance", label: "Sync color scheme", checked: appearance.Get().scheme !== "off",
					onChange: view.Handler((event) => { remember(event.checked ? Theme.Scheme() : "off"); changed.Fire(); task.spawn(() => syncAppearance().catch(() => {})); }),
				})),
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
						try { await syncAppearance(); await callHome("sync.now", { name: each.name }); } finally { state.busy = ""; await loadComputers(); }
					})) }),
					ui.button({ text: "Forget", onPress: view.Handler(attempt(async () => { await callHome("computers.forget", { name: each.name }); await Promise.all([loadComputers(), loadLinked()]); })) }),
				])))));
			return (state.computers || []).length === 0 ? computers : ui.col({ w: "full", gap: 32 }, [computers, ui.settingsList({ title: "Updates on linked computers" }, updates.rows(view))]);
		},
	});
	link.Changed.Connect(() => changed.Fire());
	updates.watch();
	skillsPage.setup(ctx, { ui, home, callHome, attempt, task, changed, events });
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
	events(`rpc.${ID}.secret`).Connect(async (event) => {
		const wait = event.data && event.data.id ? event.data : event.data && event.data.data;
		// Every window hears this; the one showing the session asks.
		if (!wait || asking.has(wait.id) || !event.serverId || !Sessions.Routed() || Sessions.Routed().serverId !== event.serverId || Sessions.Routed().id !== wait.sessionID) return;
		asking.add(wait.id);
		const secret = await Dialog.PromptAsync({ title: wait.title, body: `The agent won't see what you type. It runs:\n${wait.command}`, placeholder: "Password or key", confirmLabel: "Run", secret: true });
		try {
			await call("secrets.answer", { id: wait.id, secret: secret || null }, { server: event.serverId });
		} catch (error) {
			say(String(error.message || error), true);
		}
	});
});
