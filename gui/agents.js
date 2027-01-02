// What the agent providers add in the window: their own slash commands. And which usage lines the sidebar shows.

/**
 * @param {any} ctx
 * @param {any} shared What init.js shares with its parts.
 */
function setup(ctx, shared) {
	const { ui, attempt, task, changed, state, shown, call, callHome, here, home, events, groupOf, Server, Sessions, Composer, Models, Tabs } = shared;

	// --- Slash commands --------------------------------------------------------------------------------------------

	const post = async (path, body, server) => {
		const done = await Server.RequestAsync("POST", path, body, { server });
		if (!done.ok) throw new Error((done.json && done.json.message) || done.error || `${path} failed`);
		return done.json;
	};
	/** Sends `/command words` to the agent, in the shown session or in a new one made from the draft. */
	async function send(command, words) {
		const text = `/${command} ${words || ""}`.trim();
		const picked = Composer.Model();
		const model = Object.assign({ providerID: picked.providerId, id: picked.modelId }, picked.variant ? { variant: picked.variant } : {});
		const agent = Composer.Agent();
		const delivery = Composer.Delivery() === "queue" ? "queue" : "steer";
		const session = Sessions.Routed();
		const draft = session ? null : Tabs.List().find((tab) => tab.active);
		const server = session ? session.serverId : (draft && draft.server) || here().server;
		let id = session && session.id;
		if (id) {
			// What is picked in the composer counts, as it does for any message.
			await post(`/api/session/${id}/model`, { model }, server);
			if (agent) await post(`/api/session/${id}/agent`, { agent }, server);
		} else {
			const made = await post("/api/session", Object.assign({ model, location: { directory: Composer.Directory() } }, agent ? { agent } : {}), server);
			id = made.data.id;
		}
		await post(`/api/session/${id}/prompt`, { text, delivery }, server);
		if (!session) {
			Tabs.Open({ server, sessionId: id });
			if (draft) Tabs.Close(draft.id);
		}
	}

	const added = new Map();
	async function loadCommands() {
		const { commands: list, pending } = await call("agents.commands", {}, home());
		const wanted = new Map(list.map((each) => [JSON.stringify(each), each]));
		for (const [key, contribution] of added) if (!wanted.has(key)) { contribution.Withdraw(); added.delete(key); }
		for (const [key, { provider, command, name, description }] of wanted) {
			if (added.has(key)) continue;
			added.set(key, ctx.AddCommand({
				id: `${provider}-${command}`, title: `/${name}`, description,
				slash: { name, arguments: true }, hidden: true,
				// Only while one of this provider's models is picked.
				enabled: () => { const model = Composer.Model(); return !!model && model.providerId === provider; },
				// The box is cleared by now, so what was typed goes back into it when sending fails.
				run: (words) => { task.spawn(() => attempt(() => send(command, words).catch((error) => { Composer.SetText(`/${name} ${words || ""}`); throw error; }))()); },
			}));
		}
		// A CLI that is still starting has no commands to offer yet.
		if (pending) task.delay(5, refresh);
	}
	const refresh = () => { task.spawn(() => loadCommands().catch(() => {})); };
	// Connecting or disconnecting changes the model list.
	Models.Changed.Connect(refresh);
	refresh();

	// --- One account each --------------------------------------------------------------------------------------------

	// The sign-in is the CLI's own, so a second account is the same one again. The first listed is the one in use.
	const OURS = ["google-antigravity", "mistral-vibe"];
	async function tidy() {
		const { server } = home();
		const found = await Server.RequestAsync("GET", "/api/integration", undefined, { server });
		if (!found.ok) return;
		for (const { id, connections } of found.json.data) {
			if (!OURS.includes(id)) continue;
			for (const extra of connections.filter((each) => each.type === "credential").slice(1)) await Server.RequestAsync("DELETE", `/api/credential/${extra.id}`, undefined, { server });
		}
	}
	let tidying = Promise.resolve();
	const keepOne = () => { task.spawn(() => (tidying = tidying.then(tidy).catch(() => {}))); };
	events("credential.").Connect(keepOne);
	keepOne();

	// --- Settings › Preferences ----------------------------------------------------------------------------------

	const PLANS = { claude: "Claude", codex: "OpenAI", antigravity: "Antigravity", vibe: "Mistral Vibe", go: "OpenCode Go" };
	ctx.AddSettingsPage({
		id: "usage", title: "Usage limits", page: "general",
		entries: Object.entries(PLANS).map(([id, name]) => ({ id: `usage-${id}`, title: `${name} usage in the sidebar`, keywords: "usage limits quota plan model group hide" })),
		render: (view) => {
			const plans = (state.limits || []).filter((plan) => plan.windows.length > 0);
			if (plans.length === 0) return null;
			return ui.settingsList({ title: "Usage limits" }, plans.map((plan) => {
				const groups = [...new Set(plan.windows.map(groupOf))].filter(Boolean);
				return ui.settingsRow({
					key: plan.id, id: `usage-${plan.id}`, title: plan.name,
					description: groups.length > 1 ? "Which model group its line in the sidebar follows" : "Its line in the sidebar",
				}, ui.row({ justify: "end" }, [ui.select({
					label: `${plan.name} in the sidebar`,
					value: shown.Get()[plan.id] || "all",
					options: [{ value: "all", label: groups.length > 1 ? "Fullest group" : "Shown" }].concat(groups.length > 1 ? groups.map((group) => ({ value: group, label: group })) : [], [{ value: "off", label: "Hidden" }]),
					onChange: view.Handler((event) => { shown.Set(Object.assign({}, shown.Get(), { [plan.id]: event.value === "all" ? "" : event.value })); changed.Fire(); }),
				})]));
			}));
		},
	});
}

module.exports = { setup };
