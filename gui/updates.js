// Updates for linked computers: versions, whether an update is available, Update per computer and Update all.
// The other computer's OPopencode runs OpenCode's own updater there; this window only asks its own plugin over RPC.

/**
 * @param {any} ctx
 * @param {{ ui: any, callHome: (method: string, input?: any) => Promise<any>, attempt: (work: (event?: any) => Promise<any>) => (event?: any) => Promise<any>, task: any, changed: any, say: (text: string, bad?: boolean) => void, Dialog: any }} deps
 */
function setup(ctx, { ui, callHome, attempt, task, changed, say, Dialog }) {
	const state = { list: null, jobs: {}, loading: false, loadedAt: 0, seen: 0 };

	function busyOf() {
		const all = Object.values(state.jobs || {}).concat((state.list || []).map((item) => item && item.job).filter(Boolean));
		return all.some((job) => job && !job.finishedAt);
	}

	async function refresh(force) {
		state.loading = true;
		changed.Fire();
		try {
			const list = await callHome("updates.list", { refresh: force === true });
			state.list = Array.isArray(list) ? list : [];
			state.loadedAt = Date.now();
			for (const item of state.list) if (item && item.job && item.job.finishedAt) state.jobs[item.name] = item.job;
		} finally {
			// A check that failed isn't tried again by itself: "Check again" does that.
			state.list = state.list || [];
			state.loading = false;
			changed.Fire();
		}
	}

	async function tick() {
		const jobs = await callHome("updates.status").catch(() => null);
		if (!jobs || typeof jobs !== "object") return;
		let ended = false;
		for (const [name, job] of Object.entries(jobs)) {
			const was = state.jobs[name];
			if (job && job.finishedAt && (!was || was.finishedAt !== job.finishedAt || was.startedAt !== job.startedAt)) ended = true;
		}
		state.jobs = jobs;
		changed.Fire();
		if (ended) await refresh(true).catch(() => {});
	}

	function confirmText(list) {
		const names = list.map((each) => {
			const where = `${each.sessions === null ? "Couldn't check whether sessions are working on" : `${each.sessions} session${each.sessions === 1 ? "" : "s"} working on`} ${each.name}`;
			return where;
		});
		return `${names.join("; ")}. Updating restarts OpenCode there and stops working sessions.`;
	}

	async function confirm(list) {
		return Dialog.ConfirmAsync({
			title: list.length === 1 ? `Update ${list[0].name}?` : "Update linked computers?",
			body: confirmText(list),
			confirmLabel: "Update anyway",
			cancelLabel: "Cancel",
			destructive: true,
		});
	}

	async function runOne(name) {
		let answer = await callHome("updates.start", { name, choice: "all", confirmed: false });
		if (answer && answer.needsConfirm && answer.needsConfirm.length > 0) {
			if (!(await confirm(answer.needsConfirm))) return;
			answer = await callHome("updates.start", { name, choice: "all", confirmed: true });
		}
		if (answer && answer.job) {
			state.jobs[name] = answer.job;
			changed.Fire();
		}
		await tick();
	}

	async function runAll() {
		let answer = await callHome("updates.startAll", { choice: "all", confirmed: false });
		if (answer && answer.needsConfirm && answer.needsConfirm.length > 0) {
			if (!(await confirm(answer.needsConfirm))) return;
			answer = await callHome("updates.startAll", { choice: "all", confirmed: true });
		}
		await tick();
	}

	function jobOf(item) {
		return state.jobs[item.name] || item.job || null;
	}

	function describe(item) {
		const lines = [];
		if (item.error && item.opencode.version == null) {
			lines.push(item.error);
		} else if (item.error) {
			if (item.opencode && item.opencode.version) lines.push(`OpenCode ${item.opencode.version}`);
			lines.push(`OPopencode: ${item.error}`);
		} else {
			const opencode = item.opencode || {};
			let text = `OpenCode ${opencode.version || "unknown"}`;
			if (opencode.available === true && opencode.latest) text += ` · update ${opencode.latest} available`;
			else if (opencode.available === false) text += " · up to date";
			else if (opencode.error) text += ` · couldn't check: ${opencode.error}`;
			lines.push(text);
			const plugin = item.plugin;
			if (plugin && plugin.git) {
				const version = plugin.version && plugin.version !== "unknown" ? ` ${plugin.version}` : "";
				lines.push(`OPopencode${version} · ${plugin.git.message}`);
			} else {
				lines.push("OPopencode: version unknown");
			}
		}
		if (typeof item.active === "number" && item.active > 0) lines.push(`${item.active} session${item.active === 1 ? "" : "s"} working there`);
		const job = jobOf(item);
		if (job) {
			const result = String(job.result || "").replace(/\n/g, " · ");
			if (!job.finishedAt) lines.push(job.text || "Updating…");
			else if (result) lines.push(result);
		}
		return lines.join(" · ");
	}

	function rows(view) {
		state.seen = Date.now();
		if (state.list === null && !state.loading) task.spawn(() => attempt(() => refresh(true))());
		const list = state.list || [];
		const busy = busyOf();
		const top = ui.settingsRow(
			{
				id: "updates-all",
				title: "Updates",
				description: "Update OpenCode and OPopencode on every linked computer. The OpenCode desktop app updates itself in its own updater and can't be updated from another computer.",
			},
			ui.row({ gap: 8 }, [
				ui.button({ text: "Check again", size: "compact", loading: state.loading, disabled: state.loading, onPress: view.Handler(attempt(() => refresh(true))) }),
				ui.button({ text: "Update all", size: "compact", loading: busy, disabled: state.loading || busy || list.length === 0, onPress: view.Handler(attempt(() => runAll())) }),
			]),
		);
		const computerRows = list.map((item) => {
			const job = jobOf(item);
			const running = !!(job && !job.finishedAt);
			const unreachable = !!item.error && !(item.plugin && item.plugin.git);
			return ui.settingsRow(
				{ key: item.name, id: `updates-${item.name}`, title: item.name, description: describe(item) },
				ui.button({ text: "Update", size: "compact", loading: running, disabled: running || state.loading || unreachable, onPress: view.Handler(attempt(() => runOne(item.name))) }),
			);
		});
		return [top].concat(computerRows);
	}

	function watch() {
		task.spawn(async () => {
			while (true) {
				await task.wait(0.8);
				if (Date.now() - state.seen > 12_000) continue;
				if (busyOf()) await tick().catch(() => {});
			}
		});
	}

	return { rows, refresh, watch, state };
}

module.exports = { setup };
