// The OPopencode page in Settings: new-session permission defaults, usage limits, and project cleanup/hiding.

/**
 * @param {any} ctx
 * @param {any} shared What init.js shares with its parts.
 */
function setup(ctx, shared) {
	const { ui, callHome, attempt, task, changed, events, state, shown, groupOf, Dialog, Layout, Models } = shared;
	const Menu = ctx.GetService("Menu");
	const errorText = (error) => String((error && error.message) || error);
	const PLANS = { claude: "Claude", codex: "OpenAI", antigravity: "Antigravity", vibe: "Mistral Vibe", go: "OpenCode Go" };

	const page = {
		settings: null,
		settingsError: "",
		perms: null,
		permsError: "",
		projects: null,
		projectsError: "",
		loading: false,
		loadedOnce: false,
		rerun: false,
		busy: "",
		filter: "all",
	};

	const search = ctx.CreateEditor();
	search.Changed.Connect(() => changed.Fire());

	const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;
	const nameOf = (project) => project.name || baseName(project.path);
	const shortPath = (path) => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~").replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
	const sessionsOf = (project) => (project.sessions === 0 ? "No sessions" : `${project.sessions} session${project.sessions === 1 ? "" : "s"}`);
	const emptyOf = () => (page.projects || []).filter((project) => project.sessions === 0 && project.automations === 0);

	const lastUsedOf = (project) => {
		if (!Number.isFinite(project.lastUsed) || project.lastUsed <= 0) return "";
		const date = new Date(project.lastUsed);
		const sameYear = date.getFullYear() === new Date().getFullYear();
		return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
	};

	async function load() {
		if (page.loading) { page.rerun = true; return; }
		page.loading = true;
		page.loadedOnce = true;
		changed.Fire();
		try {
			do {
				page.rerun = false;
				await Promise.all([
					callHome("settings.get").then(
						(value) => { page.settings = value; state.settings = value; page.settingsError = ""; },
						(error) => { page.settingsError = errorText(error); },
					),
					callHome("permissions.get", {}).then(
						(value) => { page.perms = value; page.permsError = ""; },
						(error) => { page.permsError = errorText(error); },
					),
					callHome("projects.list").then(
						(value) => { page.projects = value; page.projectsError = ""; },
						(error) => { page.projectsError = errorText(error); },
					),
				]);
			} while (page.rerun);
		} finally {
			page.loading = false;
			changed.Fire();
		}
	}

	async function work(key, action) {
		if (page.busy) throw new Error("Wait for the current action to finish");
		page.busy = key;
		changed.Fire();
		let failed = null;
		try {
			await action();
		} catch (error) {
			failed = error;
		} finally {
			page.busy = "";
			await load();
			changed.Fire();
		}
		if (failed) throw failed;
	}

	async function saveSettings(key, patch) {
		await work(key, async () => {
			page.settings = await callHome("settings.set", patch);
			state.settings = page.settings;
		});
	}

	async function savePerms(key, patch) {
		await work(key, async () => {
			page.perms = await callHome("permissions.set", patch);
		});
	}

	async function hide(project, archived) {
		await work(`${archived ? "archive" : "show"}:${project.id}`, () => callHome("projects.archive", { id: project.id, archived }));
	}

	async function remove(project) {
		const name = nameOf(project);
		if (project.sessions === 0) {
			const ok = await Dialog.ConfirmAsync({
				title: `Delete “${name}”?`,
				body: "Deletes the project entry, along with any saved permissions and secrets for it. Files on disk aren't touched.",
				confirmLabel: "Delete",
				destructive: true,
			});
			if (!ok) return;
			await work(`delete:${project.id}`, () => callHome("projects.remove", { id: project.id, onlyEmpty: true }));
			return;
		}
		const typed = await Dialog.PromptAsync({
			title: `Delete “${name}”?`,
			body: `Deletes ${sessionsOf(project)} permanently, along with all their messages and any saved permissions and secrets for this project. Files on disk aren't touched.\n\nType ${name} to confirm.`,
			placeholder: name,
			confirmLabel: "Delete",
		});
		if (typed === null || typed === undefined) return;
		if (typed.trim() !== name) throw new Error(`Type “${name}” exactly to delete it`);
		await work(`delete:${project.id}`, () => callHome("projects.remove", { id: project.id }));
	}

	async function removeEmpty(empty) {
		const names = empty.map(nameOf);
		const listed = names.length <= 8 ? names.join(", ") : `${names.slice(0, 8).join(", ")} and ${names.length - 8} more`;
		const noun = empty.length === 1 ? "project" : "projects";
		const ok = await Dialog.ConfirmAsync({
			title: `Remove ${empty.length} empty ${noun}?`,
			body: `Removes ${listed}. Their entries leave OpenCode, along with any saved permissions and secrets for them. Files on disk aren't touched.`,
			confirmLabel: "Remove",
			destructive: true,
		});
		if (!ok) return;
		await work("empty", async () => {
			let removed = 0;
			const failures = [];
			for (const project of empty) {
				try {
					await callHome("projects.remove", { id: project.id, onlyEmpty: true });
					removed++;
				} catch (error) {
					if (/no longer exists/.test(errorText(error))) { removed++; continue; }
					failures.push(`${nameOf(project)}: ${errorText(error)}`);
				}
			}
			if (failures.length > 0) throw new Error(`Removed ${removed} of ${empty.length}. ${failures[0]}${failures.length > 1 ? ` (and ${failures.length - 1} more)` : ""}`);
		});
	}

	Models.Changed.Connect(() => changed.Fire());
	for (const name of ["project.updated", "session.created", "session.deleted", "session.archived"]) {
		events(name).Connect(() => { if (page.loadedOnce) task.spawn(() => load()); });
	}

	// --- Sections ----------------------------------------------------------------------------------------------------

	function defaultsSection(view) {
		if (page.perms === null) {
			return ui.settingsList({ key: "defaults", title: "New sessions" }, [
				ui.settingsRow({
					id: "opopencode-default-auto",
					title: page.permsError ? "Couldn't read default permissions" : "Loading default permissions…",
					description: page.permsError,
				}, page.permsError ? ui.button({ text: "Try again", size: "compact", loading: page.loading, onPress: view.Handler(attempt(() => load())) }) : undefined),
			]);
		}
		const perms = page.perms;
		const autoValue = perms.auto === true ? "on" : perms.auto === false ? "ask" : "follow";
		return ui.settingsList({ key: "defaults", title: "New sessions" }, [
			ui.settingsRow({
				id: "opopencode-default-auto",
				title: "Auto-accept permissions",
				description: "Default for new chats. You can still change it per chat from the shield button.",
			}, ui.select({
				// Without a key of its own each, they all open at the first one.
				key: "default-auto",
				label: "Auto-accept permissions for new sessions",
				value: autoValue,
				options: [
					{ value: "follow", label: "Follow OpenCode" },
					{ value: "on", label: "Always on" },
					{ value: "ask", label: "Always ask" },
				],
				onChange: view.Handler(attempt(async (event) => {
					const auto = event.value === "on" ? true : event.value === "ask" ? false : null;
					await savePerms("perms-auto", { auto });
				})),
			})),
			ui.settingsRow({
				id: "opopencode-default-lock",
				title: "Only write in this project",
				description: perms.problem ? `${perms.problem}.` : "Hold new chats to edits and commands inside their project folder.",
			}, ui.switch({
				key: "default-lock",
				label: "Only write in this project for new sessions",
				checked: perms.lock,
				disabled: page.busy !== "" || !!perms.problem,
				onChange: view.Handler(attempt(async (event) => savePerms("perms-lock", { lock: event.checked === true }))),
			})),
		]);
	}

	const OWN = "own";
	const tokens = (k) => (k >= 1000 && k % 100 === 0 ? `${k / 1000}M tokens` : `${k}k tokens`);
	function compactRow(view) {
		const at = page.settings.compactAt;
		const offered = [...new Set([100, 200, 400, 600].concat(at === null ? [] : [at]))].sort((a, b) => a - b);
		return ui.settingsRow({
			id: "opopencode-compact-at",
			title: "Auto-compact at",
			description: "Summarize a long conversation once it reaches this size. Models that fill up sooner compact sooner.",
		}, ui.select({
			key: "compact-at",
			label: "Auto-compact at",
			value: at === null ? "off" : String(at),
			options: [{ value: "off", label: "Follow OpenCode" }, ...offered.map((k) => ({ value: String(k), label: tokens(k) })), { value: OWN, label: "Other…" }],
			onChange: view.Handler(attempt(async (event) => {
				let compactAt = event.value === "off" ? null : Number(event.value);
				if (event.value === OWN) {
					const typed = await Dialog.PromptAsync({ title: "Auto-compact at", body: "In thousands of tokens, from 20 to 10000.", placeholder: String(at || 400), confirmLabel: "Save" });
					if (typed === null || typed === undefined || typed.trim() === "") { changed.Fire(); return; }
					compactAt = Number(typed.trim().replace(/k$/i, ""));
					// On the way to the server NaN becomes null, which is "Follow OpenCode".
					if (!Number.isInteger(compactAt)) throw new Error("Enter a whole number from 20 to 10000, in thousands of tokens");
				}
				await saveSettings("compact-at", { compactAt });
			})),
		}));
	}

	function creditsRow(view) {
		return ui.settingsRow({
			id: "opopencode-no-credits",
			title: "No agent credits in commits",
			description: "Tell agents not to add co-author lines or “generated with” notes to commits and pull requests.",
		}, ui.switch({
			key: "no-credits",
			label: "No agent credits in commits",
			checked: page.settings.noCredits,
			disabled: page.busy !== "",
			onChange: view.Handler(attempt(async (event) => saveSettings("no-credits", { noCredits: event.checked === true }))),
		}));
	}

	function checkRow(view) {
		return ui.settingsRow({
			id: "opopencode-check-done",
			title: "Check before done",
			description: "An agent that changed code without running a check is asked once to do so before it finishes.",
		}, ui.switch({
			key: "check-done",
			label: "Check before done",
			checked: page.settings.checkDone,
			disabled: page.busy !== "",
			onChange: view.Handler(attempt(async (event) => saveSettings("check-done", { checkDone: event.checked === true }))),
		}));
	}

	function conversationSection(view) {
		return page.settings === null ? null : ui.settingsList({ key: "conversation", title: "Conversation" }, [compactRow(view), checkRow(view), creditsRow(view)]);
	}

	function usageRows(view) {
		return (state.limits || []).filter((plan) => plan.windows.length > 0).map((plan) => {
			const groups = [...new Set(plan.windows.map(groupOf))].filter(Boolean);
			return ui.settingsRow({
				key: plan.id, id: `usage-${plan.id}`, title: plan.name,
				description: groups.length > 1 ? "Model group shown in the sidebar" : "Show in the sidebar",
			}, ui.row({ justify: "end" }, [ui.select({
				key: `usage-${plan.id}`,
				label: `${plan.name} in the sidebar`,
				value: shown.Get()[plan.id] || "all",
				options: [{ value: "all", label: groups.length > 1 ? "Fullest group" : "Shown" }].concat(groups.length > 1 ? groups.map((group) => ({ value: group, label: group })) : [], [{ value: "off", label: "Hidden" }]),
				onChange: view.Handler((event) => { shown.Set(Object.assign({}, shown.Get(), { [plan.id]: event.value === "all" ? "" : event.value })); changed.Fire(); }),
			})]));
		});
	}

	function backupRow(view) {
		const at = page.settings.backup;
		const models = Models.List().map((each) => ({ id: `${each.providerId}/${each.modelId}`, label: `${each.name || each.modelId} · ${each.providerId}` }));
		const known = at === null || models.some((model) => model.id === at);
		return ui.settingsRow({
			id: "opopencode-backup",
			title: "Model to continue on",
			description: at === null ? "Until you choose one, chats wait for the reset." : "The chat stays on it until you switch back. If its own plan is used up too, the chat waits.",
		}, ui.select({
			key: "backup",
			label: "Model to continue on",
			value: at || "",
			options: [{ value: "", label: at === null ? "Choose a model" : "None" }, ...(known ? [] : [{ value: at, label: `${at} (not available)` }]), ...models.map((model) => ({ value: model.id, label: model.label }))],
			onChange: view.Handler(attempt(async (event) => saveSettings("backup", { backup: event.value || null }))),
		}));
	}

	function usageSection(view) {
		if (page.settings === null) {
			return ui.settingsList({ key: "usage", title: "Usage limits" }, [
				ui.settingsRow({
					id: "opopencode-on-limit",
					title: page.settingsError ? "Couldn't read usage settings" : "Loading usage settings…",
					description: page.settingsError,
				}, page.settingsError ? ui.button({ text: "Try again", size: "compact", loading: page.loading, onPress: view.Handler(attempt(() => load())) }) : undefined),
			]);
		}
		return ui.settingsList({ key: "usage", title: "Usage limits" }, [
			ui.settingsRow({
				id: "opopencode-on-limit",
				title: "When a usage limit is reached",
				description: "Wait for the reset and continue, continue at once on another model, or stop and leave the turn to you.",
			}, ui.select({
				key: "on-limit",
				label: "When a usage limit is reached",
				value: page.settings.onLimit,
				options: [{ value: "wait", label: "Wait for the reset" }, { value: "switch", label: "Continue on another model" }, { value: "stop", label: "Stop and tell me" }],
				onChange: view.Handler(attempt(async (event) => saveSettings("on-limit", { onLimit: event.value }))),
			})),
			...(page.settings.onLimit === "switch" ? [backupRow(view)] : []),
			ui.settingsRow({
				id: "opopencode-limit-nudge",
				title: "Nudge agents when usage is high",
				description: "Remind the model to stay concise when you're ahead of pace or near a usage limit.",
			}, ui.switch({
				key: "limit-nudge",
				label: "Nudge agents when usage is high",
				checked: page.settings.limitNudge,
				disabled: page.busy !== "",
				onChange: view.Handler(attempt(async (event) => saveSettings("limit-nudge", { limitNudge: event.checked === true }))),
			})),
			ui.settingsRow({
				id: "opopencode-cache-notice",
				title: "Prompt cache expired notice",
				description: "Show a banner above the composer when the prompt cache has expired.",
			}, ui.switch({
				key: "cache-notice",
				label: "Prompt cache expired notice",
				checked: page.settings.cacheNotice,
				disabled: page.busy !== "",
				onChange: view.Handler(attempt(async (event) => saveSettings("cache-notice", { cacheNotice: event.checked === true }))),
			})),
			ui.settingsRow({
				id: "opopencode-show-left",
				title: "Show usage as",
				description: "What the sidebar and /limits on your phone show of each plan.",
			}, ui.select({
				key: "show-left",
				label: "Show usage as",
				value: page.settings.showLeft ? "left" : "used",
				options: [{ value: "used", label: "Used" }, { value: "left", label: "Left" }],
				onChange: view.Handler(attempt(async (event) => saveSettings("show-left", { showLeft: event.value === "left" }))),
			})),
			...usageRows(view),
		]);
	}

	function projectRow(view, project) {
		const busy = page.busy !== "";
		const hidden = project.archived;
		const menuKey = `opopencode-project-menu-${project.id}`;
		const badges = [
			project.missing ? ui.badge({ text: "Folder missing", variant: "warning" }) : null,
			!project.missing && hidden ? ui.badge({ text: "Hidden", variant: "subtle" }) : null,
			project.active > 0 ? ui.badge({ text: `${project.active} working`, variant: "accent" }) : null,
			project.automations > 0 ? ui.badge({ text: `${project.automations} automation${project.automations === 1 ? "" : "s"}`, variant: "neutral" }) : null,
		].filter(Boolean);
		const subtitle = [shortPath(project.path), sessionsOf(project), lastUsedOf(project)].filter(Boolean).join(" · ");

		return ui.row({ key: project.id, w: "full", py: 10, gap: 12, align: "center" }, [
			ui.col({ grow: 1, shrink: true, minW: 0, gap: 3, help: project.path }, [
				ui.row({ gap: 6, align: "center", minW: 0 }, [
					ui.text(nameOf(project), { size: 13, weight: "medium", color: "text-strong", truncate: true }),
					...badges,
				]),
				ui.text(subtitle, { size: 12, color: "text-weak", truncate: true }),
			]),
			ui.row({ gap: 4, align: "center", shrink: false }, [
				ui.button({
					text: hidden ? "Show" : "Hide",
					size: "compact",
					variant: "ghost",
					disabled: busy || (hidden && project.missing),
					help: hidden && project.missing ? "Folder is gone — returns automatically if recreated" : undefined,
					loading: page.busy === `${hidden ? "show" : "archive"}:${project.id}`,
					onPress: view.Handler(attempt(() => hide(project, !hidden))),
				}),
				ui.iconButton({
					key: menuKey,
					icon: "outline-dots",
					label: `More actions for ${nameOf(project)}`,
					size: "compact",
					variant: "ghost",
					disabled: busy,
					onPress: view.Handler(attempt(async () => {
						const picked = await Menu.OpenAsync({
							anchorKey: menuKey,
							align: "end",
							label: `Actions for ${nameOf(project)}`,
							items: [{
								id: "delete",
								title: "Delete…",
								danger: true,
								enabled: project.automations === 0,
								detail: project.automations > 0 ? `${project.automations} automation${project.automations === 1 ? "" : "s"}` : undefined,
							}],
						});
						if (picked === "delete") await remove(project);
					})),
				}),
			]),
		]);
	}

	function projectsSection(view) {
		const autoHideRow = page.settings ? ui.settingsRow({
			id: "opopencode-auto-hide",
			title: "Hide projects whose folder is gone",
			description: "Deleted folders disappear from the new-session picker and return if recreated. Sessions and files aren't touched.",
		}, ui.switch({
			key: "auto-hide",
			label: "Hide projects whose folder is gone",
			checked: page.settings.autoHideMissing,
			disabled: page.busy !== "",
			onChange: view.Handler(attempt(async (event) => saveSettings("auto-hide", { autoHideMissing: event.checked === true }))),
		})) : null;

		const parts = [];
		if (autoHideRow) parts.push(ui.settingsList({ key: "projects-options", title: "Projects" }, [autoHideRow]));

		if (page.projects === null) {
			parts.push(ui.settingsList({ key: "projects-list", title: autoHideRow ? undefined : "Projects" }, [
				ui.settingsRow({
					id: "opopencode-projects",
					title: page.projectsError ? "Couldn't read the projects" : "Loading projects…",
					description: page.projectsError,
				}, page.projectsError ? ui.button({ text: "Try again", size: "compact", loading: page.loading, onPress: view.Handler(attempt(() => load())) }) : undefined),
			]));
			return ui.col({ key: "projects-block", w: "full", gap: 12 }, parts);
		}

		const list = page.projects;
		const empty = emptyOf();
		const missingCount = list.filter((p) => p.missing).length;
		const shownCount = list.filter((p) => !p.missing && !p.archived).length;
		const hiddenCount = list.filter((p) => !p.missing && p.archived).length;
		const activeFilter = page.filter === "missing" && missingCount === 0 ? "all" : page.filter;

		const filterItems = [
			{ id: "all", label: "All", badge: String(list.length) },
			{ id: "shown", label: "Shown", badge: String(shownCount) },
			{ id: "hidden", label: "Hidden", badge: String(hiddenCount) },
		];
		if (missingCount > 0) filterItems.push({ id: "missing", label: "Missing", badge: String(missingCount) });

		const words = search.Text().trim().toLowerCase().split(/\s+/).filter(Boolean);
		const filtered = list.filter((project) => {
			if (activeFilter === "shown" && (project.missing || project.archived)) return false;
			if (activeFilter === "hidden" && (project.missing || !project.archived)) return false;
			if (activeFilter === "missing" && !project.missing) return false;
			return words.every((word) => `${nameOf(project)} ${project.path}`.toLowerCase().includes(word));
		});

		parts.push(ui.row({ key: "projects-bar", w: "full", gap: 8, align: "center" }, [
			ui.tabs({
				key: "projects-filter",
				value: activeFilter,
				variant: "pill",
				size: "small",
				items: filterItems,
				onChange: view.Handler((event) => { page.filter = event.value; changed.Fire(); }),
			}),
			ui.spacer(),
			empty.length > 0 ? ui.button({
				text: empty.length === 1 ? "Remove 1 empty" : `Remove ${empty.length} empty`,
				size: "compact",
				variant: "ghost",
				disabled: page.busy !== "",
				loading: page.busy === "empty",
				onPress: view.Handler(attempt(() => removeEmpty(empty))),
			}) : null,
		]));

		parts.push(ui.field({ key: "opopencode-projects-search", editor: search, placeholder: "Search projects…", w: "full" }));
		if (page.projectsError) parts.push(ui.text(page.projectsError, { size: 12, color: "status-danger", wrap: true }));

		const rows = filtered.length > 0
			? filtered.map((project) => projectRow(view, project))
			: [ui.row({ key: "projects-empty", w: "full", py: 14, justify: "center" }, [
				ui.text(words.length > 0 || activeFilter !== "all" ? "No projects match." : "No projects.", { size: 12, color: "text-weak" }),
			])];

		parts.push(ui.settingsList({ key: "projects-list", catalog: true }, rows));
		return ui.col({ key: "projects-block", w: "full", gap: 12 }, parts);
	}

	// --- Settings page & command -------------------------------------------------------------------------------------

	ctx.AddSettingsPage({
		id: "opopencode",
		title: "OPopencode",
		description: "New-session defaults, auto-compact, usage limits, and project cleanup",
		icon: "sliders",
		entries: [
			{ id: "opopencode-default-auto", title: "Auto-accept permissions (new sessions)", keywords: "permissions auto accept approve default new sessions shield" },
			{ id: "opopencode-default-lock", title: "Only write in this project (new sessions)", keywords: "permissions lock write project sandbox default new sessions" },
			{ id: "opopencode-compact-at", title: "Auto-compact at", keywords: "compact compaction context limit tokens summarize threshold" },
			{ id: "opopencode-check-done", title: "Check before done", keywords: "verify test lint typecheck finish agent" },
			{ id: "opopencode-no-credits", title: "No agent credits in commits", keywords: "co-author coauthor trailer attribution generated with git commit pull request" },
			{ id: "opopencode-show-left", title: "Show usage as", keywords: "usage limit percent used left remaining sidebar phone" },
			{ id: "opopencode-on-limit", title: "When a usage limit is reached", keywords: "limit wait stop retry reset" },
			{ id: "opopencode-limit-nudge", title: "Nudge agents when usage is high", keywords: "nudge usage limit warning concise pace" },
			{ id: "opopencode-cache-notice", title: "Prompt cache expired notice", keywords: "nudge notice prompt cache expired banner composer" },
			...Object.entries(PLANS).map(([id, name]) => ({ id: `usage-${id}`, title: `${name} usage in the sidebar`, keywords: "usage limits quota plan model group hide opopencode" })),
			{ id: "opopencode-auto-hide", title: "Hide projects whose folder is gone", keywords: "projects missing folder auto hide retire delete cleanup" },
			{ id: "opopencode-projects", title: "Manage and delete projects", keywords: "projects hidden remove delete empty picker" },
		],
		render: (view) => {
			if (!page.loadedOnce && !page.loading) task.spawn(() => load());
			return ui.col({ key: "opopencode-page", w: "full", gap: 28 }, [
				defaultsSection(view),
				conversationSection(view),
				usageSection(view),
				projectsSection(view),
			]);
		},
	});

	ctx.AddCommand({
		id: "projects",
		title: "OPopencode: manage projects",
		description: "Hide or delete projects from the new-session picker",
		keywords: "projects delete remove hide cleanup orphan",
		slash: { name: "projects" },
		run: () => { Layout.OpenSettings("opopencode"); },
	});
}

module.exports = { setup };
