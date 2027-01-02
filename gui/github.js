// GitHub: a React page in an isolated web view.

/**
 * @param {any} ctx
 * @param {any} shared What init.js shares with its parts.
 */
function setup(ctx, shared) {
	const { ui, call, here, attempt, weak, Embeds, Theme, System, Layout } = shared;
	const githubPage = require("./github.page.js");
	const github = { id: null, where: null, error: "", ready: false, turn: 0 };
	function post(payload) {
		if (github.id) Embeds.PostMessage(github.id, payload);
	}
	function colors() {
		const of = (name) => Theme.Resolve(name);
		post({ type: "colors", font: Theme.Font("sans"), colors: { card: of("surface-1"), hover: of("surface-hover"), selected: of("surface-selected"), line: of("border-weak"), base: of("bg-base"), surface: of("surface-2"), text: of("text-base"), strong: of("text-strong"), weak: of("text-weak"), border: of("border-base"), link: of("text-interactive"), success: of("status-success"), danger: of("status-danger"), warning: of("status-warning"), accent: of("accent"), onAccent: of("text-on-accent"), focus: of("border-focus") } });
	}
	Theme.Changed.Connect(colors);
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
		const turn = ++github.turn;
		const made = await Embeds.CreateAsync({ html: githubPage, title: "GitHub", backgroundColor: "bg-base" });
		// Another project was shown meanwhile, and has its own.
		if (turn !== github.turn) return Embeds.Close(made);
		github.id = made;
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
			else if (payload.type === "copy") System.CopyText(String(payload.text));
			else if (payload.type === "choices") reply({ type: "choices", choices: await ask("github.choices", { kind }) });
			// What the page sends along to an agent comes from GitHub. It lands in the message box, for the user to read and send.
			else if (payload.type === "start") Layout.NewDraft(from.directory, payload.prompt || `Work on ${kind === "pr" ? "pull request" : "issue"} #${payload.item.number}: ${payload.item.title}\n${payload.item.url}`);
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
}

module.exports = { setup };
