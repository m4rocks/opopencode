/** The window's side of the color scheme sync: it says what is chosen here and applies what the server answers. */
module.exports = ({ Store, Theme, home, call, changed }) => {
	const appearance = Store.Value("appearance", { scheme: "", time: 0 });
	/** What the linked computers said last, for the settings row. */
	const status = { peers: [], error: "" };
	// A change counts past the clock and past what it replaces; `edited` until the server has it.
	function remember(scheme) {
		const old = appearance.Get();
		if (scheme !== old.scheme) appearance.Set({ scheme, time: Math.max(Date.now(), old.time + 1), edited: true });
	}
	Theme.Changed.Connect(() => {
		if (appearance.Get().scheme !== "off") remember(Theme.Scheme());
	});
	if (!appearance.Get().scheme) appearance.Set({ scheme: Theme.Scheme(), time: 0 });
	else if (appearance.Get().scheme !== "off") remember(Theme.Scheme());

	const look = () => ({ theme: Theme.Current().name, font: Theme.Font("sans"), code: Theme.Font("mono") });

	async function syncAppearance() {
		const before = appearance.Get();
		const version = appearance.Version();
		let answer;
		try {
			answer = await call("scheme.sync", Object.assign({ look: look() }, before), home());
		} catch (error) {
			report([], String((error && error.message) || error));
			throw error;
		}
		report(answer.peers, "");
		// Something was chosen while this was out; the next round sends it.
		if (appearance.Version() !== version || (before.scheme !== "off" && Theme.Scheme() !== before.scheme)) return;
		if (answer.scheme === before.scheme && answer.time === before.time) {
			if (before.edited) appearance.Set({ scheme: before.scheme, time: before.time });
			return;
		}
		apply(answer);
	}
	function report(peers, error) {
		if (JSON.stringify([peers, error]) === JSON.stringify([status.peers, status.error])) return;
		status.peers = peers;
		status.error = error;
		changed.Fire();
	}
	function apply(next) {
		const old = appearance.Get();
		appearance.Set({ scheme: next.scheme, time: next.time });
		try {
			if (next.scheme !== "off" && Theme.Scheme() !== next.scheme) Theme.SetScheme(next.scheme);
		} catch (error) {
			appearance.Set(old);
			throw error;
		}
	}

	/** The settings row's one line: how it stands, and what differs that only the user can change. */
	function describe(linked) {
		if (appearance.Get().scheme === "off") return "Off. This computer keeps its own Light, Dark or System.";
		if (status.error) return `Not synced: ${status.error}`;
		if (!linked) return "Light, Dark or System follows your linked computers. Theme and font can't be synced.";
		const problems = status.peers.filter((each) => each.problem).map((each) => each.problem);
		const fine = status.peers.filter((each) => !each.problem);
		const own = look();
		const differs = fine.flatMap((each) => {
			const other = [
				each.theme && each.theme !== own.theme ? `theme ${each.theme}` : "",
				each.font && each.font !== own.font ? `font ${each.font}` : "",
				each.code && each.code !== own.code ? `code font ${each.code}` : "",
			].filter(Boolean);
			return other.length ? [`${each.name} uses ${other.join(", ")}.`] : [];
		});
		const state = problems.length ? problems.map((each) => each.replace(/([^.?!])$/, "$1.")).join(" ") : fine.length ? `In sync with ${fine.map((each) => each.name).join(" and ")}.` : "Checking…";
		return [state, ...differs, "Theme and font can't be synced: pick them in Appearance."].join(" ");
	}

	task.spawn(async () => {
		while (true) {
			await syncAppearance().catch(() => {});
			await task.wait(3);
		}
	});
	return { appearance, remember, syncAppearance, describe, status };
};
