// The app half, which runs once whatever the number of windows: lists the linked computers among OpenCode's servers, so
// their sessions stand in the sidebar beside this computer's. The windows pass the computers in; the access tokens are
// only held in memory.
const plugin = require("@opencode/plugin");

module.exports = plugin.defineApp((ctx) => {
	const Servers = ctx.GetService("Servers");
	const source = ctx.AddServerSource({ id: "linked", title: "Linked computers" });
	const address = (text) => text.replace(/^https?:\/\//, "").replace(/\/+$/, "");
	// Until a window has asked the server, nothing is known, and OpenCode must not forget them.
	let computers = null;
	let last = "";

	function show() {
		if (computers === null) return;
		// One the user also added by its address is there already.
		const added = Servers.List().map((each) => address(each.key));
		const entries = computers.filter((each) => !added.includes(address(each.url))).map((each) => ({
			id: each.name, name: each.name, label: "Linked", state: "ready", http: { url: each.url, password: each.token },
		}));
		if (JSON.stringify(entries) === last) return;
		last = JSON.stringify(entries);
		source.SetEntries(entries, true);
	}
	Servers.Changed.Connect(show);
	ctx.GetService("Contracts").Provide("opopencode", { link: (list) => { computers = list; show(); } });
});
