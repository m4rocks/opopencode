// Which tabs a window opens and closes so that it shows the same sessions as every other window and linked computer.

/** An address without its scheme or trailing slash. */
const address = (text) => text.replace(/^https?:\/\//, "").replace(/\/+$/, "");

/** Whether a server's key is one of the addresses a linked computer goes by, such as its tunnel's. */
const isAt = (computer, key) => [computer.url].concat(computer.urls || []).some((url) => address(url) === address(key));

/**
 * The keys of the linked computers among the app's servers, each with the computer's name. One the user also added by
 * an address of its own is listed under that address instead of `opopencode:<name>`, since app.js leaves out the duplicate.
 * @param {Array<{ key: string, name?: string, isLocal?: boolean }>} servers
 * @param {Array<{ name: string, url: string, urls?: string[] }>} computers
 * @param {string} id The plugin's.
 * @returns {Map<string, string>}
 */
function linked(servers, computers, id) {
	const found = new Map();
	for (const server of servers) {
		if (server.isLocal) continue;
		const at = computers.filter((each) => isAt(each, server.key));
		// An address two of them claim, such as a tunnel that changed hands, says nothing.
		const known = at.length === 1 ? at[0] : undefined;
		if (server.key.startsWith(`${id}:`)) found.set(server.key, server.name || server.key.slice(id.length + 1));
		else if (known) found.set(server.key, known.name);
	}
	return found;
}

/** How often a newly opened tab is reported before it counts as one that is only there, such as an archived one. */
const TRIES = 5;

/**
 * One window's side of the sharing.
 * @param {string} me This window.
 * @param {{
 *   tabs: () => Array<{ id: string, server: string, sessionId: string, active?: boolean }>,
 *   open: (server: string, sessionId: string) => void,
 *   close: (tabId: string) => void,
 *   claims: { get: () => Record<string, string>, set: (value: Record<string, string>) => void },
 *   away: (sessionId: string) => boolean,
 * }} app `claims` says which window of this app shows a session, so a new one opens once. `away` is true for one that
 * must not be opened though listed: snoozed, or closed here while its computer couldn't be told.
 */
function sharer(me, app) {
	const rooms = new Map();
	function room(server) {
		if (!rooms.has(server)) rooms.set(server, { rev: 0, listed: [], had: new Set(), fresh: new Map() });
		return rooms.get(server);
	}
	const key = (server, sessionId) => `${server}\n${sessionId}`;
	const now = () => new Map(app.tabs().map((tab) => [key(tab.server, tab.sessionId), tab]));
	let known = now();
	/** Tabs this window is opening or closing itself, which the user had no part in. */
	const ours = new Set();
	const quiet = new Set();
	function claim(sessionId, owner) {
		if ((app.claims.get()[sessionId] || "") !== owner) app.claims.set(Object.assign({}, app.claims.get(), { [sessionId]: owner }));
	}
	// A tab is this window's from the start, before any server says it is listed, and when it is dragged here.
	for (const tab of known.values()) if (!app.claims.get()[tab.sessionId]) claim(tab.sessionId, me);
	const mine = (server) => app.tabs().filter((tab) => tab.server === server);
	const unopened = (server) => {
		const { listed, had } = room(server);
		return listed.filter((id) => !had.has(id) && !app.away(id) && [undefined, "", me].includes(app.claims.get()[id]));
	};

	return {
		/** Looks at the tabs after they changed: which came, and which the user took away. */
		changed() {
			const was = known;
			known = now();
			const added = [];
			const removed = [];
			for (const [each, tab] of known) {
				if (was.has(each)) continue;
				added.push(tab);
				claim(tab.sessionId, me);
				// One that is shown was asked for, also a snoozed one. One that only came back was not.
				if (!ours.delete(each) && (tab.active || !app.away(tab.sessionId))) room(tab.server).fresh.set(tab.sessionId, 0);
			}
			for (const [each, tab] of was) {
				if (known.has(each)) continue;
				room(tab.server).fresh.delete(tab.sessionId);
				if (quiet.delete(each)) continue;
				// Still listed until the server hears of it, and it must not open again meanwhile.
				room(tab.server).had.add(tab.sessionId);
				removed.push(tab);
			}
			return { added, removed };
		},
		/** What to tell the server. */
		report(server) {
			const ids = mine(server).map((tab) => tab.sessionId);
			return { ids, opened: ids.filter((id) => room(server).fresh.has(id)) };
		},
		/**
		 * Follows what the server said, as an answer to a report (with `closed`) or as its event.
		 * @param {string} server
		 * @param {{ rev: number, ids: string[], closed?: string[] }} answer
		 */
		apply(server, { rev, ids, closed }) {
			const at = room(server);
			// Answers can be late. An old one would reopen what was closed since.
			if (rev < at.rev) return;
			at.rev = rev;
			for (const [id, tries] of at.fresh) {
				if (ids.includes(id) || tries >= TRIES) at.fresh.delete(id);
				else if (closed) at.fresh.set(id, tries + 1);
			}
			const tabs = mine(server);
			// Only what left the list or was closed: an archived session someone opened to read was never in it.
			const gone = at.listed.filter((id) => !ids.includes(id));
			for (const id of gone) { at.had.delete(id); claim(id, ""); }
			at.listed = ids;
			for (const tab of tabs) {
				const id = tab.sessionId;
				if (ids.includes(id)) { at.had.add(id); if (!app.claims.get()[id]) claim(id, me); }
				else if (!at.fresh.has(id) && (gone.includes(id) || (closed || []).includes(id))) {
					quiet.add(key(server, id));
					app.close(tab.id);
				}
			}
			const has = new Set(tabs.map((tab) => tab.sessionId));
			for (const id of at.had) if (!ids.includes(id) && !has.has(id)) at.had.delete(id);
			for (const id of unopened(server)) {
				if (has.has(id)) continue;
				claim(id, me);
				ours.add(key(server, id));
				app.open(server, id);
			}
		},
		/** True while a tab is still to be confirmed, by the server or by being there. */
		waiting: (server) => room(server).fresh.size > 0 || unopened(server).length > 0,
	};
}

module.exports = { address, isAt, linked, sharer };
