// The message box's permission button: Auto-accept permissions and Only write in this project, for the session shown. The
// server the session lives on holds both; a draft's choice is what new sessions start with, in every project. Auto-accept is
// OpenCode's own setting until a session is switched, and again once it is switched back to the same.

/**
 * @param {any} ctx
 * @param {any} shared What init.js shares with its parts.
 */
function setup(ctx, shared) {
	const { ui, task, call, callHome, changed, attempt, Sessions } = shared;
	const Popover = ctx.GetService("Popover");
	const KEY = "permissions";
	const TRIGGER = "permissions-trigger";
	// Inside a session the app keeps the message box as drawn until the button itself is refreshed; the signal is for the popover.
	const redraw = () => { button.Refresh(); changed.Fire(); };
	/** What each session or draft was last told. */
	const known = new Map();

	const keyOf = (at) => `${at.server || ""}\n${at.sessionId || "draft"}`;
	const inputOf = (at) => (at.sessionId ? { sessionID: at.sessionId } : { directory: at.directory });
	// A question sent while the server loads the plugin anew is never answered, so none waits long.
	const whereOf = (at) => ({ server: at.server, directory: at.directory, timeout: 4 });

	/** Asks again after a few seconds of being shown, as another window may have switched it. */
	function current(at) {
		const key = keyOf(at);
		let state = known.get(key);
		if (!state) known.set(key, (state = { value: null, asked: 0, turned: 0, folder: at.directory }));
		// Drafts share one choice. Whether the lock can be had depends on the folder, so another one is asked about.
		if (state.folder !== at.directory) { state.folder = at.directory; state.asked = 0; }
		if (Date.now() - state.asked > 5000) {
			state.asked = Date.now();
			task.spawn(async () => {
				// A session just started may not be known there yet, and nothing draws this again by itself.
				for (let tries = 0; tries < 10; tries++) {
					try {
						const { turned } = state;
						const value = await call("permissions.get", inputOf(at), whereOf(at));
						// Switched meanwhile: this answer is from before.
						if (state.turned !== turned || state.folder !== at.directory) return;
						state.value = value;
						redraw();
						return;
					} catch { await task.wait(1); }
				}
			});
		}
		return state;
	}

	async function turn(at, what) {
		const state = current(at);
		state.turned++;
		state.value = await call("permissions.set", Object.assign(inputOf(at), what), whereOf(at));
		state.turned++;
		state.asked = Date.now();
		redraw();
		// Subagents and new drafts read what was just switched.
		for (const [key, other] of known) if (key !== keyOf(at)) other.asked = 0;
	}

	/** OpenCode's own setting, which the app keeps on this computer. Null when it can't be told. */
	let native = null;
	let nativeAsked = 0;
	function nativeOf(at) {
		if (Date.now() - nativeAsked > 5000) {
			nativeAsked = Date.now();
			task.spawn(async () => {
				const found = await callHome("permissions.native", { dir: ctx.GetService("App").PluginDataDir() }).catch(() => null);
				if (JSON.stringify(found) !== JSON.stringify(native)) { native = found; redraw(); }
			});
		}
		if (!native) return null;
		const session = at.sessionId ? Sessions.Get(at.sessionId, at.server) : Sessions.List({ server: at.server || "local" }).find((each) => each.directory === at.directory);
		const project = session && session.projectId;
		// The app's own server has two names here.
		const own = project ? [at.server, "local"].slice(0, !at.server || at.server === "sidecar" ? 2 : 1).map((server) => native.projects[`${server}\0${project}`]).find((on) => on !== undefined) : undefined;
		return own === undefined ? native.on : own;
	}
	const autoOf = (at, value) => (value.auto === null ? nativeOf(at) === true : value.auto);

	const labelOf = (at, value) => [autoOf(at, value) ? "Auto-accept" : "", value.lock ? "This project only" : ""].filter(Boolean).join(" · ");

	const button = ctx.AddSlot({
		id: KEY, at: "composer.toolbar",
		render: (view, props) => {
			const at = { server: props.server, directory: props.directory, sessionId: props.sessionId };
			if (!at.sessionId && !at.directory) return null;
			// Drawn before the answer too: right after the plugin is updated the app may not draw it again by itself.
			const value = current(at).value || { auto: null, lock: false };
			// Known before the popover opens: switching back to the same as OpenCode's goes back to following it.
			nativeOf(at);
			const on = labelOf(at, value);
			return ui.row({ gap: 0, shrink: true }, [ui.iconButton({
				key: TRIGGER, icon: "shield", variant: "ghost-muted", label: on ? `Permissions: ${on}` : "Permissions",
				help: on || "Permissions", helpSide: "top", expanded: Popover.IsOpen(KEY),
				onPress: view.Handler(() => { known.get(keyOf(at)).asked = 0; Popover.Toggle({ id: KEY, anchorKey: TRIGGER, triggerKey: TRIGGER, side: "top", align: "start", gap: 6, data: at }); }),
			})]);
		},
	});

	const row = (view, at, id, title, description, checked, disabled, to = (on) => on) => ui.row({ key: id, w: "full", gap: 12, px: 10, py: 8, align: "center" }, [
		ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
			ui.text(title, { size: 13, weight: "medium", color: "text-strong" }),
			ui.text(description, { size: 12, color: "text-weak", wrap: true }),
		]),
		ui.switch({ key: `${id}-switch`, label: title, checked, disabled, onChange: view.Handler(attempt((event) => turn(at, { [id]: to(event.checked === true) }))) }),
	]);

	ctx.AddPopover({
		id: KEY, title: "Permissions",
		render: (view, props) => {
			const at = props.data;
			const value = at && current(at).value;
			if (!value) return null;
			return ui.col({ key: "permissions-card", w: 320, pad: 4, radius: 10, fill: "surface-1", shadow: "floating" }, [
				row(view, at, "auto", "Auto-accept permissions", `Approve permission requests without asking. ${value.auto === null ? "Set in OpenCode's settings." : at.sessionId ? "Only for this session." : ""}`.trim(),
					autoOf(at, value), false, (on) => (at.sessionId && on === nativeOf(at) ? null : on)),
				row(view, at, "lock", "Only write in this project",
					value.problem ? `${value.problem}.` : "Commands and edits can't change anything outside this folder.",
					value.lock, !!value.problem && !value.lock),
				at.sessionId ? null : ui.text("New sessions start with this, in every project.", { size: 11, color: "text-muted", px: 10, pb: 8, wrap: true }),
			].filter(Boolean));
		},
	});
}

module.exports = { setup };
