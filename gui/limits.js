// Usage limits at the foot of the sidebar.

/**
 * @param {any} ctx
 * @param {any} shared What init.js shares with its parts.
 */
function setup(ctx, shared) {
	const { ui, attempt, state, changed, shown, loadLimits, left, weak, title, here, home, computerOf, task, Tabs } = shared;
	const SHORT = { antigravity: "Antigravity", vibe: "Mistral", go: "OpenCode" };
	const toneOf = (used) => (used >= 90 ? "status-danger" : used >= 70 ? "status-warning" : "text-weak");

	/** What the setting asks to see of a limit. Colours go by what is used either way. */
	const showsLeft = () => !!state.settings && state.settings.showLeft === true;
	const shareOf = (used) => (showsLeft() ? 100 - used : used);
	const words = (used) => `${shareOf(used)}% ${showsLeft() ? "left" : "used"}`;

	/** Antigravity counts its model groups apart: "Gemini Models, week" is the week of "Gemini Models". */
	const groupOf = (one) => (one.label.includes(", ") ? one.label.slice(0, one.label.lastIndexOf(", ")) : "");

	/** How full a limit is, with a tick where even spending would be by now: more used than that runs out before the reset. */
	function meter(one) {
		const even = one.ahead === null ? null : Math.min(99, Math.max(1, one.used - one.ahead));
		const bar = (x, y, w, h, fill) => ({ kind: /** @type {"rect"} */ ("rect"), rect: [x, y, w, h], fill });
		return ui.canvas({
			w: "full", h: 8, viewBox: [100, 8], label: words(one.used),
			shapes: [bar(0, 2, 100, 4, "surface-3"), bar(0, 2, shareOf(one.used), 4, toneOf(one.used))].concat(even === null ? [] : [bar(shareOf(even) - 0.6, 0, 1.2, 8, "text-strong")]),
		});
	}
	function limitDetails(each) {
		return ui.col({ w: 300, gap: 10, pad: 10 }, [
			ui.row({ gap: 8, align: "center" }, [ui.icon(each.id, { size: 14 }), title(each.name), each.where ? weak(`on ${each.where}`) : null].filter(Boolean)),
		].concat(each.windows.map((one) =>
			ui.col({ key: one.label, w: "full", gap: 4 }, [
				ui.row({ w: "full", gap: 8 }, [ui.text(one.label, { size: 12 }), ui.spacer(), ui.text(words(one.used), { size: 12, tabular: true })]),
				meter(one),
				ui.row({ w: "full", gap: 8 }, [
					one.ahead === null ? null : ui.text(one.ahead > 5 ? `Ahead (+${one.ahead}%)` : one.ahead < -5 ? `Under (${one.ahead}%)` : "On pace", { size: 12, color: one.ahead > 5 ? "status-warning" : one.ahead < -5 ? "status-success" : "text-weak" }),
					ui.spacer(),
					one.resetsAt ? weak(`Resets ${one.clock ? `${one.clock}, ` : ""}in ${left(one.resetsAt)}`) : null,
				].filter(Boolean)),
			]))));
	}
	const ORDER = ["claude", "codex", "go", "antigravity", "vibe"];
	/** This computer's plans, and those of the shown session's computer, which count where both have one. */
	function plans() {
		const away = state.away && state.away.server === here().server ? state.away.plans.filter((each) => each.windows.length > 0).map((each) => Object.assign({ where: computerOf(state.away.server) }, each)) : [];
		const all = away.concat((state.limits || []).filter((each) => !away.some((other) => other.id === each.id)));
		return all.sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
	}
	ctx.AddSlot({
		id: "limits", at: "sidebar.footer",
		render: (view) => {
			const rows = plans().filter((each) => shown.Get()[each.id] !== "off").map((each) => {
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
						label: `${each.name}: ${words(worst.used)}`, onPress: view.Handler(attempt(() => loadLimits(true))),
					}, [
						ui.icon(each.id, { size: 14, color: "icon-base" }),
						ui.text(SHORT[each.id] || each.name, { size: 12, color: "text-weak", w: 72, truncate: true }),
						ui.box({ grow: 1, shrink: true }, [meter(worst)]),
						ui.row({ minW: 30, justify: "end" }, [ui.text(worst.used >= 100 && worst.resetsAt ? `back in ${left(worst.resetsAt)}` : `${shareOf(worst.used)}%`, { size: 12, color: worst.used >= 70 ? "text-strong" : "text-weak", tabular: true })]),
					]),
					limitDetails(each),
				])]);
			}));
		},
	});
	let at = here().server;
	Tabs.Changed.Connect(() => {
		const { server } = here();
		if (server === at) return;
		at = server;
		// Shown at once without the last computer's, and with this one's when it has answered.
		changed.Fire();
		if (server !== home().server) task.spawn(() => loadLimits().catch(() => {}));
	});
	return { groupOf };
}

module.exports = { setup };
