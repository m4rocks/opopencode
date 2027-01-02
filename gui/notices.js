// Lines joined to the message box's top edge: a cold cache and whatever else has something to say.

/**
 * @param {any} ctx
 * @param {any} shared What init.js shares with its parts.
 */
function setup(ctx, shared) {
	const { ui, attempt, changed, task, callHome, state, Sessions } = shared;
	const HOUR = 3600000;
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

	task.spawn(() => callHome("settings.get").then((value) => { state.settings = value; changed.Fire(); }, () => {}));

	addNotice("cold", (props) => {
		if (state.settings && state.settings.cacheNotice === false) return null;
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
	return { addNotice };
}

module.exports = { setup };
