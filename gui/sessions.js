// Open sessions, the same in every window and on every linked computer.

/**
 * @param {any} ctx
 * @param {any} parts What init.js shares with its parts.
 */
function setup(ctx, parts) {
	const { ui, call, callHome, home, state, attempt, task, ID, events, Server, Servers, Sessions, Tabs, System, Toast, Dialog } = parts;
	const { linked, sharer } = require("./tabs.js");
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
	ctx.AddMenuItem({
		menu: "session.row", id: "move", title: "Move to another computer…",
		run: attempt(async (id) => {
			const session = sessionOf(id);
			if (!session) throw new Error("Open the session first");
			const from = computerOf(session.serverId);
			const own = await callHome("name");
			const others = [...new Set([own].concat((state.linked || []).map((each) => each.name)))].filter((name) => name !== (from || own));
			if (others.length === 0) throw new Error("No computer is linked yet: Settings, Server, Linked computers");
			const title = session.title || "this session";
			const body = "Its conversation and uncommitted changes go along. Once it has arrived, the session is deleted here. The files stay.";
			const to = others.length > 1
				? await Dialog.SelectAsync({ title: `Move “${title}” to`, options: others.map((name) => ({ value: name, label: name })) })
				: (await Dialog.ConfirmAsync({ title: `Move “${title}” to ${others[0]}?`, body, confirmLabel: "Move" })) && others[0];
			if (!to) return;
			const shown = Tabs.List().some((tab) => tab.sessionId === id && tab.active);
			Toast.Show({ title: `Moving to ${to}…` });
			const moved = await call("move.send", { session: id, computer: to }, { server: session.serverId });
			Toast.Show({ title: `Moved to ${to}`, description: [moved.directory, moved.note].filter(Boolean).join(". "), variant: "success" });
			const server = to === own ? home().server : ([...computers()].find(([, name]) => name === to) || [])[0];
			if (shown && server) Tabs.Open({ server, sessionId: moved.sessionID, focus: true });
		}),
	});
	// Every window shows the same open sessions: this computer's and the linked ones', each with its own close button.
	// Closing a session's tab closes it everywhere and archives it, so it leaves the `@` menu and the recent list too.
	const Store = ctx.GetService("Store");
	// A tab also leaves a window by moving to another one, so the other windows are asked first.
	const closing = Store.Memory("closing", {});
	const kept = Store.Memory("kept", {});
	/** Which window shows a listed session, so a new one opens once and not in every window. */
	const claims = Store.Memory("claims", {});
	// Saved: one archived here comes back when its tab does, also after a restart.
	const closed = Store.Value("closed", {});
	/** Snoozed tabs, as the app last saved them. They stay open everywhere else. */
	const snoozed = Store.Value("snoozed", {});
	/** Closed here, until their computer has been told. */
	const unsent = Store.Value("unsent", {});

	const computers = () => linked(Servers.List(), state.linked || [], ID);
	const isReady = (server) => Servers.List().some((each) => each.key === server && each.state === "ready");
	const shared = () => [home().server].concat([...computers().keys()].filter(isReady));
	const parentOf = (id, server) => (Sessions.Get(id, server) || {}).parentId;
	const sessionTabs = () => Tabs.List().filter((tab) => tab.sessionId && !parentOf(tab.sessionId, tab.server));
	const me = System.RandomId();
	/** When each window last said it is there. One that was closed or reloaded holds no sessions from the others. */
	const seen = Store.Memory("seen", {});
	const sayHere = () => seen.Set(Object.assign(Object.fromEntries(Object.entries(seen.Get()).filter(([, at]) => Date.now() - at < 60000)), { [me]: Date.now() }));
	// After the computer slept every window looks long gone, so each gets the time to say it is there again.
	let lastTurn = Date.now();
	let wokeAt = 0;
	const justWoke = () => { if (Date.now() - lastTurn > 10000) wokeAt = Date.now(); return Date.now() - wokeAt < 30000; };
	const isThere = (owner) => owner === me || Date.now() - (seen.Get()[owner] || 0) < 30000 || (justWoke() && !!seen.Get()[owner]);
	sayHere();
	const sharing = sharer(me, {
		tabs: sessionTabs,
		open: (server, sessionId) => { Tabs.Open({ server, sessionId, focus: false }); },
		close: (tabId) => Tabs.Close(tabId),
		claims: { get: () => Object.fromEntries(Object.entries(claims.Get()).filter(([, owner]) => isThere(owner))), set: (value) => claims.Set(value) },
		away: (id) => !!(snoozed.Get()[id] || unsent.Get()[id]),
	});
	const openTabs = () => new Set(sessionTabs().map((tab) => tab.sessionId));
	const without = (value, id) => { const rest = Object.assign({}, value.Get()); delete rest[id]; value.Set(rest); };
	function archive(id, server, archived) {
		return Server.RequestAsync("PATCH", `/api/session/${id}`, { archived }, { server });
	}
	/** What the app has saved about its tabs; nothing when its own server can't see it. */
	async function savedTabs() {
		const saved = await callHome("sessions.snoozed", { dir: ctx.GetService("App").PluginDataDir() }).catch(() => null);
		if (saved) snoozed.Set(Object.fromEntries(saved.snoozed.map((id) => [id, true])));
		return saved;
	}
	/**
	 * Why a tab that is gone went: "snoozed", "closed", or "unknown" when the app's record doesn't tell. The app saves a
	 * moment after the tab goes, so with snoozing on the record is read until it has caught up.
	 */
	async function whyGone(id) {
		let seen = false;
		let missing = 0;
		for (let tries = 0; tries < 16; tries++) {
			const saved = await savedTabs();
			if (saved) {
				if (saved.snoozed.includes(id)) return "snoozed";
				if (!saved.on) return "closed";
				const there = saved.tabs.includes(id);
				seen = seen || there;
				missing = there ? 0 : missing + 1;
				// Saved without it twice over. One never saved with it, being new, is waited for longer.
				if (missing >= 2 && (seen || tries >= 10)) return "closed";
			}
			await task.wait(0.5);
		}
		return "unknown";
	}
	let warned = false;
	function keepMine() {
		const mine = openTabs();
		const asked = Object.entries(closing.Get()).filter(([id, at]) => mine.has(id) && kept.Get()[id] !== at);
		if (asked.length > 0) kept.Set(Object.assign({}, kept.Get(), Object.fromEntries(asked)));
	}
	/** Closes a session for every computer: off the open list, and archived, one at work once it is done. Throws when it couldn't. */
	async function finish(id, server) {
		const session = Sessions.Get(id, server);
		let busy = session && session.busy;
		if (!session) {
			// Not one this app has loaded, so its computer says whether it is at work.
			const active = await Server.RequestAsync("GET", "/api/session/active", undefined, { server });
			if (!active.ok) throw new Error(active.error || "Could not tell whether it is at work");
			busy = id in (active.json.data || active.json);
		}
		if (busy) await call("sessions.close", { id }, { server });
		else {
			const done = await archive(id, server, true);
			if (done.status === 404) return;
			if (!done.ok) throw new Error(done.error || "Could not archive it");
		}
		closed.Set(Object.assign({}, closed.Get(), { [id]: true }));
	}
	async function onClosed(id, server) {
		const at = Date.now();
		closing.Set(Object.assign({}, closing.Get(), { [id]: at }));
		// Long enough for a window that got the tab to say so, and no longer: the other computers wait for this.
		await task.wait(0.3);
		const stayed = () => closing.Get()[id] !== at || kept.Get()[id] === at || openTabs().has(id);
		if (stayed()) return;
		let why = await whyGone(id);
		// Not knowing, it is left alone: archiving a snoozed session would close it everywhere.
		while (why === "unknown" && !stayed()) {
			if (!warned) Toast.Show({ title: "Tab closed on this computer only", description: "OPopencode couldn't check whether it was snoozed, so the session wasn't archived. Stop and archive closes it everywhere.", duration: 15000 });
			warned = true;
			await task.wait(30);
			why = await whyGone(id);
		}
		if (why === "snoozed" || stayed()) return;
		// Its server was removed: nobody closed the session.
		if (!Servers.List().some((each) => each.key === server)) return;
		// Kept until the server has it: it may be off, restarting, or refuse just now.
		unsent.Set(Object.assign({}, unsent.Get(), { [id]: server }));
		if (isReady(server)) await tellUnsent(server);
	}
	async function tellUnsent(server) {
		for (const [id, where] of Object.entries(unsent.Get())) {
			if (where !== server) continue;
			try {
				const found = await Server.RequestAsync("GET", `/api/session/${id}`, undefined, { server });
				if (!found.ok && found.status !== 404) continue;
				const session = found.ok && (found.json.data || found.json);
				// Opened again meanwhile, it is no longer to be closed.
				if (!unsent.Get()[id]) continue;
				if (session && !session.parentID) await finish(id, server);
				without(unsent, id);
			} catch { /* Tried again at the next exchange. */ }
		}
	}

	// One exchange with a server at a time, and one more after it when something changed meanwhile.
	const running = new Set();
	const again = new Set();
	// Nothing opens before the snoozed tabs are known: opening one would wake it.
	let started = false;
	async function share(server) {
		if (!started) return;
		if (running.has(server)) { again.add(server); return; }
		running.add(server);
		try {
			do {
				again.delete(server);
				await tellUnsent(server);
				const answer = await call("sessions.open", sharing.report(server), { server });
				// A computer not yet updated answers with the ids alone.
				sharing.apply(server, Array.isArray(answer) ? { rev: 0, ids: answer } : answer);
			} while (again.has(server));
		} catch { /* It is off, or has no plugin yet. */ }
		running.delete(server);
	}
	const shareAll = () => { for (const server of shared()) task.spawn(() => share(server)); };

	/** The linked computer a server key stands for; nothing for this one. */
	const computerOf = (server) => computers().get(server) || (server && server.startsWith(`${ID}:`) ? server.slice(ID.length + 1) : null);
	ctx.AddSlot({
		id: "computer", at: "session.header",
		render: (view, { sessionId, compact }) => {
			// The header isn't told which server its session is on.
			const tab = Tabs.List().find((each) => each.sessionId === sessionId);
			const name = computerOf(tab && tab.server);
			if (!name) return null;
			const health = Servers.Health(tab.server);
			const off = health && !health.healthy && !health.checking;
			// Without a box around it: in a filled one it looked like a button that is off.
			return ui.row({ enter: "fade", exit: "fade", gap: 6, align: "center", px: 6, h: 24, shrink: true, minW: 0, maxW: 200, label: `Runs on ${name}`, help: off ? `This session runs on ${name}, which doesn't answer now` : `This session runs on ${name}` }, [
				ui.serverIndicator(health ? { health } : {}),
				compact ? null : ui.text(name, { size: 12, weight: "medium", color: "text-chrome", truncate: true }),
			]);
		},
	});
	events(`rpc.${ID}.open`).Connect((event) => {
		const data = event.data && (event.data.ids ? event.data : event.data.data);
		if (started && data && data.ids && shared().includes(event.serverId)) sharing.apply(event.serverId, { rev: data.rev || 0, ids: data.ids });
	});
	// A computer that comes back catches up at once, not at the next turn.
	let reachable = "";
	Servers.Changed.Connect(() => {
		const now = shared().join(" ");
		if (now === reachable) return;
		reachable = now;
		shareAll();
	});
	Server.Connected.Connect((up) => { if (up) shareAll(); });
	// The event and the tab signal are the fast way. This catches whatever they miss, such as a computer that was asleep.
	task.spawn(async () => {
		await savedTabs();
		started = true;
		for (let turn = 0; ; turn++) {
			justWoke();
			lastTurn = Date.now();
			if (turn % 10 === 0) { sayHere(); shareAll(); }
			else for (const server of shared()) if (sharing.waiting(server)) task.spawn(() => share(server));
			await task.wait(1);
		}
	});
	closing.Changed.Connect(keepMine);
	keepMine();
	Tabs.Changed.Connect(() => {
		// A tab that arrived from another window is said at once, before that window takes it for closed.
		keepMine();
		const { added, removed } = sharing.changed();
		for (const server of new Set(added.map((tab) => tab.server))) task.spawn(() => share(server));
		// A tab that is here is neither snoozed nor waiting to be closed, and it may open again by itself later.
		for (const tab of added) for (const value of [snoozed, unsent]) if (value.Get()[tab.sessionId]) without(value, tab.sessionId);
		for (const tab of removed) task.spawn(() => onClosed(tab.sessionId, tab.server));
		reopen();
	});
	// A tab shown again brings its session back, also one that took its time to reach a new window.
	function reopen() {
		for (const tab of sessionTabs()) {
			if (!closed.Get()[tab.sessionId]) continue;
			without(closed, tab.sessionId);
			task.spawn(async () => { await archive(tab.sessionId, tab.server, false); await share(tab.server); });
		}
	}
	closed.Changed.Connect(reopen);
	reopen();
	return { sessionOf, computerOf };
}

module.exports = { setup };
