// The Skills page in Settings: one field, the skills OpenCode has, and what can be installed from skills.sh or GitHub.
// A press on a row reads the skill. Only a failed action shows a toast; a search says in place why it found nothing.

const POPULAR = 8;
const RESULTS = 20;

/**
 * @param {any} ctx
 * @param {{ ui: UiLibrary, home: () => { server: string }, callHome: (method: string, input?: any) => Promise<any>, attempt: (work: (event?: any) => Promise<any>) => (event?: any) => Promise<void>, task: TaskLibrary, changed: any, events: (name: string) => any }} deps
 */
function setup(ctx, { ui, home, callHome, attempt, task, changed, events }) {
	const Dialog = ctx.GetService("Dialog");
	const Toast = ctx.GetService("Toast");
	const Sessions = ctx.GetService("Sessions");
	const Menu = ctx.GetService("Menu");

	const state = { loadedFor: null, installed: null, installedError: "", found: null, asked: null, popular: null, shown: null, updates: [], busy: "" };
	const search = ctx.CreateEditor();

	const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;
	const fail = (text) => Toast.Show({ title: text, variant: "error" });
	const errorText = (error) => String((error && error.message) || error);
	const weak = (text, more) => ui.text(text, Object.assign({ size: 12, color: "text-weak" }, more));

	/** The project of the session that is open, when it is on this computer: "only in this project" means that one. */
	function currentDir() {
		const routed = Sessions.Routed();
		return routed && routed.directory && routed.serverId === home().server ? routed.directory : "";
	}

	// --- Data ---------------------------------------------------------------------------------------

	async function loadInstalledFor(dir) {
		const rows = await callHome("skills.list", { project: dir || null });
		if (state.loadedFor !== dir) return;
		state.installed = rows;
		state.installedError = "";
		changed.Fire();
	}

	function load(dir) {
		if (state.loadedFor === dir) return;
		state.loadedFor = dir;
		state.installed = null;
		task.spawn(async () => {
			try { await loadInstalledFor(dir); } catch (error) { state.installed = []; state.installedError = errorText(error); changed.Fire(); }
			await checkUpdates(dir).catch(() => {});
		});
		if (state.asked === null) task.spawn(() => find(wanted()));
	}

	/** What is searched for: skills.sh takes no fewer than two letters. */
	const wanted = () => (search.Text().trim().length < 2 ? "" : search.Text().trim());

	async function find(query) {
		state.asked = query;
		state.found = null;
		changed.Fire();
		let found;
		try {
			// skills.sh takes seconds to list its popular ones, so they are asked for once.
			found = query === "" && state.popular ? state.popular : await callHome("skills.catalog", { query });
			if (query === "" && found.entries.length > 0) state.popular = found;
		} catch (error) {
			found = { entries: [], empty: { title: errorText(error), hint: "", retry: true } };
		}
		if (state.asked === query) state.found = found;
		changed.Fire();
	}
	search.Changed.Connect(() => {
		changed.Fire();
		const typed = wanted();
		task.spawn(async () => {
			await task.wait(0.35);
			if (wanted() === typed && state.asked !== typed) await find(typed);
		});
	});

	// A skill added or switched elsewhere shows up without reopening the page.
	events("skill.updated").Connect(() => {
		if (state.loadedFor !== null) task.spawn(() => loadInstalledFor(state.loadedFor).catch(() => {}));
	});

	async function busyWith(key, work) {
		if (state.busy) throw new Error("Wait for the current skill operation to finish.");
		state.busy = key;
		changed.Fire();
		try {
			await work();
		} finally {
			state.busy = "";
			changed.Fire();
		}
	}

	const installKey = (scope, entry) => `install:${scope}:${entry.source}/${entry.skillId}`;
	const repoKey = (scope, repo) => `repo:${scope}:${repo}`;

	async function runInstall(entry, scope, dir) {
		await busyWith(installKey(scope, entry), async () => {
			await callHome("skills.install", { entry, scope, project: scope === "project" ? dir : null });
			await loadInstalledFor(dir);
		});
	}

	/** Takes the place of a skill whose source isn't known. From then on it can be updated. */
	async function runReplace(entry, mine, dir) {
		const ok = await Dialog.ConfirmAsync({
			title: `Replace skill “${mine.name}”?`,
			body: `Yours was added without its source, so it can't be updated. This puts the one from ${entry.source} in its place. Changes you made to yours are lost.`,
			confirmLabel: "Replace",
			destructive: true,
		});
		if (!ok) return;
		await busyWith(installKey(mine.scope, entry), async () => {
			await callHome("skills.install", { entry, scope: mine.scope, project: mine.scope === "project" ? dir : null, replace: true });
			state.updates = state.updates.filter((each) => each.scope !== mine.scope || each.name !== mine.name);
			await loadInstalledFor(dir);
		});
	}

	async function runInstallRepo(repo, dir) {
		await busyWith(`repo:${repo}`, async () => {
			await callHome("skills.installRepo", { source: repo, scope: "global" });
			await loadInstalledFor(dir);
		});
	}

	async function runUpdate(names, scope, dir) {
		await busyWith(`update:${names.join(",")}`, async () => {
			const input = { names, scope, project: scope === "project" ? dir : null };
			let result = await callHome("skills.update", input);
			if (result.conflicts && result.conflicts.length > 0) {
				const ok = await Dialog.ConfirmAsync({
					title: "Replace local changes?",
					body: `These differ from what was installed, or it isn't known what was: ${result.conflicts.join(", ")}. Changes you made to them are lost.`,
					confirmLabel: "Replace",
					destructive: true,
				});
				if (ok) {
					const forced = await callHome("skills.update", Object.assign({}, input, { names: result.conflicts, force: true }));
					result = {
						updated: result.updated.concat(forced.updated),
						unchanged: result.unchanged.concat(forced.unchanged),
						conflicts: forced.conflicts,
						failures: result.failures.concat(forced.failures),
					};
				}
			}
			if (result.failures.length > 0) fail(result.failures[0].error);
			state.updates = state.updates.filter((each) => each.scope !== scope || !result.updated.includes(each.name));
			await loadInstalledFor(dir);
		});
	}

	/** Looks by itself when the page opens; only what it finds shows. */
	async function checkUpdates(dir) {
		const result = await callHome("skills.updates", { project: dir || null });
		state.updates = result.updates || [];
		changed.Fire();
		// Looking can find out where a skill is from.
		await loadInstalledFor(dir).catch(() => {});
	}

	async function runRemove(name, scope, dir) {
		const where = scope === "project" ? `from ${baseName(dir)}` : "for all projects";
		const ok = await Dialog.ConfirmAsync({
			title: `Remove skill “${name}”?`,
			body: `This deletes the skill ${where}. This can't be undone.`,
			confirmLabel: "Remove",
			destructive: true,
		});
		if (!ok) return;
		await busyWith(`remove:${name}`, async () => {
			await callHome("skills.remove", { name, scope, project: scope === "project" ? dir : null });
			await loadInstalledFor(dir);
		});
	}

	async function runToggle(skill, dir, on) {
		const was = skill.off;
		// The switch moves at once; the list is read again to confirm it.
		skill.off = !on;
		changed.Fire();
		try {
			await callHome("skills.toggle", { name: skill.name, scope: skill.scope, project: dir || null, on });
			await loadInstalledFor(dir);
		} catch (error) {
			skill.off = was;
			throw error;
		}
	}

	// --- Pieces -------------------------------------------------------------------------------------

	function installs(count) {
		const scaled = (unit) => (count / unit).toFixed(1).replace(/\.0$/, "");
		return `${count >= 1000000 ? `${scaled(1000000)}M` : count >= 1000 ? `${scaled(1000)}k` : count} installs`;
	}
	const updateOf = (skill) => (skill.own ? state.updates.find((each) => each.name === skill.name && each.scope === skill.scope) : undefined);
	/** Where an installed skill is from, when that isn't simply the user's own skills. */
	const originOf = (skill, dir) => (skill.from === "OpenCode" ? "Built into OpenCode" : skill.from ? `From ${skill.from}` : skill.scope === "project" ? `Only in ${baseName(dir)}` : "");

	const mineLike = (entry) => (state.installed || []).find((skill) => skill.own && (skill.name === entry.name || skill.name === entry.skillId));
	/** The folder it is installed in, as the server names it. */
	const folderOf = (entry) => (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.name) ? entry.name : entry.skillId);
	/** The user's skill by that name, when nothing says where it came from. */
	const unsourced = (entry) => { const mine = mineLike(entry); return mine && !mine.source && mine.name === folderOf(entry) ? mine : undefined; };
	/** "Installed", or "Name taken" when one of the user's skills already has the name and came from somewhere else. */
	function standing(entry) {
		const mine = mineLike(entry);
		if (!mine) return "";
		return !mine.source || mine.source.toLowerCase() === entry.source.toLowerCase() ? "Installed" : "Name taken";
	}

	const button = (view, text, key, work, more) => ui.button(Object.assign({ key, text, size: "small", loading: state.busy !== "" && state.busy === key, disabled: state.busy !== "", onPress: view.Handler(attempt(work)) }, more));

	function open(shown) {
		state.shown = Object.assign({ data: null, error: "" }, shown);
		const mine = state.shown;
		Dialog.Open("skill");
		task.spawn(async () => {
			try {
				mine.data = shown.entry ? await callHome("skills.preview", { entry: shown.entry }) : await callHome("skills.read", { name: shown.skill.name, project: currentDir() || null });
			} catch (error) {
				mine.error = errorText(error);
			}
			changed.Fire();
		});
	}

	function skillRow(view, { key, name, text, tag, controls, onPress }) {
		return ui.row({ key, enter: "fade", exit: "fade", layout: true, w: "full", gap: 12, align: "center" }, [
			ui.row({ key: `${key}-open`, grow: 1, shrink: true, minW: 0, px: 10, mx: -10, py: 10, radius: 6, cursor: "pointer", hover: "surface-2", role: "button", label: name, onPress: view.Handler(onPress) }, [
				ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
					ui.row({ gap: 8, align: "center", minW: 0 }, [ui.text(name, { size: 13, color: "text-strong" }), tag ? weak(tag, { size: 11, truncate: true, shrink: true, minW: 0 }) : null]),
					text ? weak(text, { truncate: true }) : null,
				]),
			]),
			ui.row({ gap: 8, align: "center" }, controls),
		]);
	}

	async function menuFor(skill, dir, anchorKey) {
		const picked = await Menu.OpenAsync({
			anchorKey, align: "end", label: skill.name,
			items: [updateOf(skill) ? { id: "update", title: "Update" } : null, { id: "remove", title: "Remove", danger: true }].filter(Boolean),
		});
		if (picked === "update") await runUpdate([skill.name], skill.scope, dir);
		if (picked === "remove") await runRemove(skill.name, skill.scope, dir);
	}

	function installedRow(view, skill, dir) {
		const key = `mine-${skill.name}`;
		return skillRow(view, {
			key, name: skill.name, text: skill.description,
			tag: [originOf(skill, dir), updateOf(skill) ? "Update available" : ""].filter(Boolean).join(" · "),
			controls: [
				// Only what is in OpenCode's own folder can be updated or removed.
				skill.own ? ui.iconButton({ key: `${key}-more`, icon: "outline-dots", label: `More for ${skill.name}`, onPress: view.Handler(attempt(() => menuFor(skill, dir, `${key}-more`))) }) : null,
				ui.switch({ key: `${key}-on`, label: `Use ${skill.name}`, checked: !skill.off, onChange: view.Handler(attempt((event) => runToggle(skill, dir, event.checked))) }),
			],
			onPress: () => open({ skill }),
		});
	}

	function foundRow(view, entry, dir) {
		const has = standing(entry);
		const old = unsourced(entry);
		return skillRow(view, {
			key: `found-${entry.source}/${entry.skillId}`, name: entry.name,
			text: entry.installs > 0 ? `${entry.source} · ${installs(entry.installs)}` : entry.source, tag: entry.isOfficial ? "Official" : "",
			controls: [old ? button(view, "Replace", installKey(old.scope, entry), () => runReplace(entry, old, dir)) : has ? weak(has) : button(view, "Install", installKey("global", entry), () => runInstall(entry, "global", dir))],
			onPress: () => open({ entry }),
		});
	}

	const note = (text, control) => ui.row({ key: text, enter: "fade", w: "full", py: 12, gap: 12, align: "center" }, [weak(text, { grow: 1, wrap: true }), control || null]);

	/** Why there is nothing, and what to try. */
	const nothing = (view, { title, hint, retry }, query) => ui.row({ key: `none-${title}`, enter: "fade", w: "full", py: 16, gap: 12, align: "center" }, [
		ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [ui.text(title, { size: 13, color: "text-strong", wrap: true }), hint ? weak(hint, { wrap: true }) : null]),
		retry ? button(view, "Try again", "find", () => find(query)) : null,
	]);

	function foundRows(view, typed, dir) {
		const found = state.asked === typed ? state.found : null;
		if (!found) return [note(typed === "" ? "Loading from skills.sh…" : "Searching…")];
		if (found.empty) return [nothing(view, found.empty, typed)];
		const entries = typed === "" ? found.entries.filter((entry) => !standing(entry)).slice(0, POPULAR) : found.entries.slice(0, found.repo ? undefined : RESULTS);
		const all = found.repo && entries.length > 1
			? note(`${entries.length} skills`, entries.every((entry) => standing(entry)) ? weak("All installed") : button(view, "Install all", `repo:${typed}`, () => runInstallRepo(typed, dir)))
			: null;
		return [all].concat(entries.map((entry) => foundRow(view, entry, dir)));
	}

	ctx.AddDialog({
		id: "skill", size: "large", title: "Skill",
		render: (view) => {
			const shown = state.shown;
			if (!shown) return null;
			const { entry, skill, data, error } = shown;
			const dir = currentDir();
			const install = (scope) => async () => { await runInstall(entry, scope, dir); Dialog.Close(); };
			const has = entry ? standing(entry) : "";
			const old = entry ? unsourced(entry) : undefined;
			const description = skill ? skill.description : data ? data.description : "";
			const from = entry
				? [`From github.com/${entry.source}`, entry.installs > 0 ? installs(entry.installs) : "", data ? `${data.files.length} file${data.files.length === 1 ? "" : "s"}` : ""]
				: [originOf(skill, dir) || "Your skill", skill.source ? `github.com/${skill.source}` : "", data && !skill.from ? data.folder : ""];
			const markdown = data ? String(entry ? data.skillMd : data.markdown).replace(/^\uFEFF?---[\s\S]*?\n---\s*/, "") : "";
			return ui.col({ enter: "fade slide-up", w: "full", h: "full", pad: 20, gap: 14 }, [
				ui.row({ w: "full", gap: 12, align: "center" }, [
					ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
						ui.text(entry ? entry.name : skill.name, { size: 16, weight: "semibold", color: "text-strong", truncate: true }),
						weak(from.filter(Boolean).join(" · "), { truncate: true }),
					]),
					entry && !has && dir ? button(view, `Only in ${baseName(dir)}`, installKey("project", entry), install("project"), { variant: "ghost" }) : null,
					old ? button(view, "Replace", installKey(old.scope, entry), () => { Dialog.Close(); return runReplace(entry, old, dir); }) : entry ? (has ? weak(has) : button(view, "Install", installKey("global", entry), install("global"), { variant: "primary" })) : null,
				]),
				description ? ui.text(description, { size: 13, color: "text-base", wrap: true, w: "full" }) : null,
				ui.col({ w: "full", grow: 1, shrink: true, minH: 0, scrollY: true, fill: "surface-1", radius: 10, pad: 16 }, [
					error ? weak(error, { wrap: true }) : data ? ui.markdown({ source: markdown, w: "full", lineHeight: 20, selectable: true }) : weak("Loading…"),
				]),
			]);
		},
	});

	// --- Settings page ------------------------------------------------------------------------------

	ctx.AddSettingsPage({
		id: "skills",
		title: "Skills",
		description: "Know-how every agent can use",
		icon: "graduation-cap",
		entries: [{ id: "skills-search", title: "Find and install skills", keywords: "skills.sh github repository url owner repo skill install browse update remove" }],
		renderActions: (view) => (state.updates.length < 2 ? null : button(view, `Update all (${state.updates.length})`, "update:all", async () => {
			const dir = currentDir();
			for (const scope of ["global", "project"]) {
				const names = state.updates.filter((each) => each.scope === scope).map((each) => each.name);
				if (names.length > 0) await runUpdate(names, scope, dir);
			}
		})),
		render: (view) => {
			const dir = currentDir();
			load(dir);
			const typed = wanted();
			const link = /^(https?:\/\/|git@|(www\.)?github\.com\/)|^[\w.-]+\/[\w.-]+$/i.test(typed);
			const words = link ? [] : search.Text().trim().toLowerCase().split(/\s+/).filter(Boolean);
			const mine = (state.installed || []).filter((skill) => words.every((word) => `${skill.name} ${skill.description}`.toLowerCase().includes(word)));
			const installed = state.installedError ? [note(state.installedError, button(view, "Try again", "again", async () => { state.loadedFor = null; state.installedError = ""; }))]
				: state.installed === null ? [note("Loading…")]
					: mine.length > 0 ? mine.map((skill) => installedRow(view, skill, dir))
						: [note("No skills yet. Install one below.")];
			const repo = state.asked === typed && state.found && state.found.repo;
			return ui.col({ key: "skills-page", enter: "fade", w: "full", gap: 24 }, [
				ui.field({ key: "skills-search", editor: search, placeholder: "Search skills or paste a GitHub link", w: "full" }),
				// A pasted link is about what is there; so is a search that matches nothing installed.
				link || (words.length > 0 && mine.length === 0) ? null : ui.settingsList({ key: "mine", title: "Installed" }, installed),
				ui.settingsList({ key: "found", title: typed === "" ? "Popular on skills.sh" : repo ? `Skills in ${repo}` : "Results" }, foundRows(view, typed, dir)),
			]);
		},
	});
}

module.exports = { setup };
