// Cua halo: an animated halo around the window an agent is driving through cua-driver, so the
// person watching knows which window is being touched.
//
// Rune exposes tool calls via message.part.updated. The optional mcp/proxy.mjs only
// optimizes the driver transport. The drawing lives in a small Rust sidecar (native/), because the contract
// cannot express what the halo needs: per-pixel alpha, a z-order slot directly above its target
// instead of above every window, and exclusion from screen capture so the agent never sees it.
//
// Contract 1.22. The optional UI contributions (composer toolbar, titlebar pill, composer "+"
// menu, session badge, Stop control file) are added behind guards so a host that refuses one
// keeps the rest of the halo working.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const Targets = require("./targets");

const OVERLAY = "opencode-rune-cua-overlay.exe";
const CONTROL_FILE = "control.txt";

// What the agent-facing side needs: a local MCP server that runs `cua-driver mcp`. The copy
// button hands over the command so the MCP dialog is one paste away.
const MCP_COMMAND = "cua-driver mcp";

const PALETTES = [
	{ value: "iris", color: "7C5CFF", color2: "22D3EE" },
	{ value: "ember", color: "FF7A45", color2: "FFD166" },
	{ value: "mint", color: "34D399", color2: "22D3EE" },
	{ value: "rose", color: "F472B6", color2: "818CF8" },
];

const IDLE_SECONDS = [5, 10, 20, 45, 90];
const TITLEBAR_MODES = ["always", "active", "never"];
const DEFAULT_IDLE = 20;

function paletteOf(name) {
	for (const entry of PALETTES) {
		if (entry.value === name) {
			return entry;
		}
	}
	return PALETTES[0];
}

function isTable(value) {
	return typeof value === "object" && value !== null;
}

// Luau `tonumber`: a number stays a number, a numeric string converts, anything else is nil.
function tonumber(value) {
	if (typeof value === "number") {
		return value;
	}
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value.trim());
		return Number.isNaN(n) ? undefined : n;
	}
	return undefined;
}

// A member of a host service that may not exist in this build; a missing one reads as undefined.
function member(object, name) {
	try {
		return object[name];
	} catch (e) {
		return undefined;
	}
}

module.exports = plugin.defineWindow((ctx) => {
	const app = ctx.GetService("App");
	const i18n = ctx.GetService("I18n");
	const process = ctx.GetService("Process");
	const server = ctx.GetService("Server");
	const store = ctx.GetService("Store");
	let sessions;
	try {
		sessions = ctx.GetService("Sessions");
	} catch (e) {}

	const prefs = store.Value("prefs", {
		enabled: true,
		idleSeconds: DEFAULT_IDLE,
		palette: "iris",
		label: true,
		titlebar: "active",
		showComposerChip: true,
	});
	let disposed = false;
	let overlay = undefined;
	let current = undefined;
	let ownedSession = undefined;
	let controlWrite = Promise.resolve();
	let lastLine = "";
	// True when the overlay was just (re)started and has not been handed `current` again yet.
	let targetPending = false;
	const recent = new Map();
	let latest;
	let announced = "";
	let warned = false;
	const system = ctx.GetService("System");

	// Status shown in Settings, so "is it working?" never needs a log file.
	const changed = ctx.CreateSignal();
	let seen = 0;
	let lastError = undefined;
	let currentLabel = "";

	function t(key, args) {
		return i18n.T(key, args);
	}

	// Stored preferences as the plugin understands them: a field added later, or a value written by
	// an older version, must not break the halo.
	function settings() {
		const value = prefs.Get();
		return {
			enabled: value.enabled !== false,
			idleSeconds: tonumber(value.idleSeconds) ?? DEFAULT_IDLE,
			palette: typeof value.palette === "string" ? value.palette : "iris",
			label: value.label !== false,
			titlebar: titlebarMode(value),
			showComposerChip: value.showComposerChip !== false,
		};
	}

	// When the titlebar pill shows: "always", "active" (only while it drives an app) or "never".
	// Older versions stored a `showTitlebar` switch, where off still meant "while it drives an app".
	function titlebarMode(value) {
		if (TITLEBAR_MODES.includes(value.titlebar)) {
			return value.titlebar;
		}
		return value.showTitlebar === true ? "always" : "active";
	}

	function save(patch) {
		const nextPrefs = settings();
		for (const [key, value] of Object.entries(patch)) {
			nextPrefs[key] = value;
		}
		prefs.Set(nextPrefs);
	}

	// The sidecar sits in this plugin's data directory (native/build.ps1 puts it there). Earlier
	// contracts have no such directory, so the halo stays off there.
	function dataDir() {
		if (typeof member(app, "PluginDataDir") !== "function") {
			return undefined;
		}
		let dir;
		try {
			dir = app.PluginDataDir();
		} catch (e) {
			return undefined;
		}
		if (typeof dir === "string" && dir !== "") {
			return dir;
		}
		return undefined;
	}

	// Reduced motion is the system preference; the halo then stops breathing and pulsing.
	function reducedMotion() {
		if (typeof member(app, "ReducedMotion") !== "function") {
			return false;
		}
		try {
			return app.ReducedMotion() === true;
		} catch (e) {
			return false;
		}
	}

	function labelOf(target) {
		if (target.window !== "") {
			return target.window;
		}
		if (target.app !== "") {
			return target.app;
		}
		if (target.pid > 0) {
			return t("announce.pid", { pid: target.pid });
		}
		return t("announce.unknown");
	}

	// A halo is a visual signal; a screen reader gets the same information as a sentence.
	function announce(target) {
		if (typeof member(app, "Announce") !== "function") {
			return;
		}
		const key = target.hwnd > 0 ? String(target.hwnd) : labelOf(target);
		if (key === announced) {
			return;
		}
		announced = key;
		try {
			app.Announce(t("announce.target", { app: labelOf(target) }));
		} catch (e) {}
	}

	function stopOverlay() {
		const handle = overlay;
		overlay = undefined;
		lastLine = "";
		targetPending = false;
		if (!handle) {
			return;
		}
		try {
			handle.Write("Q\n");
		} catch (e) {}
		// Give the sidecar a beat to close its window itself; the host kills it on dispose anyway.
		task.delay(0.4, () => {
			try {
				if (handle.Running()) {
					handle.Kill();
				}
			} catch (e) {}
		});
	}

	function startOverlay() {
		if (overlay && overlay.Running()) {
			return overlay;
		}
		const dir = dataDir();
		if (!dir) {
			if (!warned) {
				warned = true;
				console.warn("[opencode-rune-cua] the host has no App:PluginDataDir (contract 1.15), so the halo stays off");
			}
			return undefined;
		}
		const look = paletteOf(settings().palette);
		const args = [
			"--feed",
			dir + "\\feed.txt",
			"--idle",
			String(Math.floor(settings().idleSeconds * 1000)),
			"--color",
			look.color,
			"--color2",
			look.color2,
		];
		if (reducedMotion()) {
			args.push("--still");
		}
		if (!settings().label) {
			args.push("--no-label");
		}
		let handle;
		try {
			handle = process.Spawn({
				program: dir + "\\" + OVERLAY,
				args: args,
				cwd: dir,
				keepStdin: true,
			});
		} catch (e) {
			// Some builds throw instead of emitting Exited.error; neither may escape the handler.
			overlay = undefined;
			lastError = String(e);
			changed.Fire();
			return undefined;
		}
		overlay = handle;
		lastLine = "";
		targetPending = true;
		lastError = undefined;
		changed.Fire();
		handle.Exited.Connect((exit) => {
			if (overlay !== handle) return;
			overlay = undefined;
			// Whatever took it down, the next activity has to hand the new one its target again.
			lastLine = "";
			if (isTable(exit) && exit.error !== undefined && exit.error !== null && exit.error !== false) {
				lastError = String(exit.error);
				if (!warned) {
					warned = true;
					console.warn(
						"[opencode-rune-cua] the overlay did not start: " +
							lastError +
							" (expected " +
							dir +
							"\\" +
							OVERLAY +
							")"
					);
				}
			}
			changed.Fire();
		});
		return handle;
	}

	function targetLineOf(target) {
		return ["T", String(target.hwnd), String(target.pid), Targets.clean(target.app), Targets.clean(target.window)].join("\t");
	}

	function send(line, targetLine = false) {
		if (disposed || !settings().enabled) {
			return;
		}
		const fresh = targetPending || !(overlay && overlay.Running());
		const handle = startOverlay();
		if (!handle) {
			return;
		}
		try {
			// A freshly started overlay knows no target: hand it the current one again before
			// anything else, so an "A" is never the first thing a new sidecar hears.
			if (fresh && current && line !== "H" && !(targetLine && line === targetLineOf(current))) {
				const t = targetLineOf(current);
				handle.Write(t + "\n");
				lastLine = t;
			}
			handle.Write((targetLine && line === lastLine ? "A" : line) + "\n");
			if (targetLine) lastLine = line;
			targetPending = false;
		} catch (e) {
			lastError = String(e);
			stopOverlay();
			changed.Fire();
		}
	}

	// Marks the session whose agent is driving the halo with a small badge, and clears it when the
	// halo is hidden or another session takes over. The host method is guarded for older builds.
	function setOwner(sessionId, owned) {
		if (!sessions || typeof sessions.SetOwner !== "function") {
			return;
		}
		try {
			sessions.SetOwner(sessionId, owned ? { badge: "cua" } : null);
		} catch (e) {}
	}

	function claimOwner(sessionId) {
		const id = typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined;
		if (ownedSession === id) {
			return;
		}
		if (ownedSession !== undefined) {
			setOwner(ownedSession, false);
		}
		ownedSession = id;
		if (id !== undefined) {
			setOwner(id, true);
		}
	}

	// The overlay and the proxy both append to control.txt next to feed.txt. The plugin API only
	// replaces whole files, so read the current lines and append ours without dropping them.
	async function writeControl(line) {
		try {
			if (typeof app.ReadDataFileAsync !== "function" || typeof app.WriteDataFileAsync !== "function") {
				return;
			}
			let previous = "";
			try {
				const text = await app.ReadDataFileAsync(CONTROL_FILE);
				if (typeof text === "string") {
					previous = text;
				}
			} catch (e) {}
			const prefix = previous !== "" && !previous.endsWith("\n") ? previous + "\n" : previous;
			await app.WriteDataFileAsync(CONTROL_FILE, prefix + line + "\n");
		} catch (e) {}
	}

	function appendControl(line) {
		controlWrite = controlWrite.then(() => writeControl(line), () => writeControl(line));
		return controlWrite;
	}

	function stopHalo() {
		hideHalo();
		// Same line the overlay's Esc-twice hook writes; the proxy stops the next tool call on it.
		return appendControl("STOP\t" + String(Date.now()));
	}

	function setTarget(target, sessionId) {
		current = target;
		currentLabel = labelOf(target);
		claimOwner(sessionId);
		seen = seen + 1;
		changed.Fire();
		announce(target);
		send(targetLineOf(target), true);
	}

	// One way to drop the halo: forget the target and tell a running overlay to hide.
	function hideHalo() {
		latest = current = undefined;
		lastLine = announced = currentLabel = "";
		claimOwner(undefined);
		if (overlay && overlay.Running()) {
			send("H");
		}
		changed.Fire();
	}

	// Retain only call identities. A late result cannot take focus from a newer action.
	function onToolPart(part, sessionId) {
		const sid = typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined;
		const state = isTable(part.state) ? part.state : {};
		if (state.status === "pending") return;
		// A few hosts send the input as a JSON string; read it like the table the rest of the code expects.
		let input = state.input;
		if (typeof input === "string") {
			try {
				input = JSON.parse(input);
			} catch {
				input = undefined;
			}
		}
		const id = part.id || part.callID;
		let call = id && recent.get(id);
		const name = part.name || part.tool || (call ? call.name : undefined);
		if (call && typeof name === "string") {
			call.name = name;
		}
		if (call && sid !== undefined) {
			call.sessionId = sid;
		}
		// computer({stop:true}) is judged on the input of every event, not only the first: the
		// running event may carry no input yet, and the name may only be known from an earlier one.
		if (typeof name === "string" && Targets.named(name, "computer") && isTable(input) && input.stop === true) {
			if (!call) {
				call = { done: true, name: name, sessionId: sid };
				if (id) {
					if (recent.size >= 256) recent.delete(recent.keys().next().value);
					recent.set(id, call);
				}
			}
			call.done = true;
			hideHalo();
			return;
		}
		if (!call) {
			if (typeof name !== "string" || state.status === "error") return;
			const code = Targets.named(name, "execute") && isTable(input)
				? Targets.fromCode(input.code) : undefined;
			const hide = Targets.named(name, "end_session") || Targets.named(name, "kill_app") || (code ? code.hide : false);
			const tool = Targets.tool(name) ?? (code ? code.tool : undefined);
			if (!hide && !tool && !name.includes("browser")) return;
			call = { done: hide, name: name, sessionId: sid };
			if (id) {
				if (recent.size >= 256) recent.delete(recent.keys().next().value);
				recent.set(id, call);
			}
			if (hide) {
				hideHalo();
				return;
			}
			if (!tool) {
				call.done = true;
				if (current) send("A");
				return;
			}
			latest = call;
			// Code that builds its window from variables has no literal target; the proxy's feed names it, so
			// the overlay only has to be running.
			if (code && code.tool && !code.target) startOverlay();
			call.target = code ? code.target
				: tool === "run_steps" ? Targets.fromRunSteps(input) : Targets.fromArgs(input, tool);
			if (state.status !== "completed") {
				if (call.target) setTarget(call.target, call.sessionId);
				else if (current) send("A");
				return;
			}
		}
		if (call.done || latest !== call) return;
		if (state.status === "error") {
			// The call the halo is following failed or was cancelled: drop the halo now instead
			// of leaving it on the window until the idle fade.
			call.done = true;
			hideHalo();
			return;
		}
		if (state.status !== "completed") return;
		call.done = true;
		const target = call.target;
		const exact = target && target.hwnd > 0 ? undefined :
			Targets.result(state.metadata) ?? Targets.result(state.content) ?? Targets.result(state.output);
		if (exact) {
			setTarget({ ...target, ...exact, app: target?.app || exact.app || "", window: exact.window || target?.window || "",
				pid: exact.pid || target?.pid || 0 }, call.sessionId);
		} else if (target && current !== target) {
			setTarget(target, call.sessionId);
		}
	}

	if (typeof member(server, "OnEvent") === "function") {
		const events = server.OnEvent("message.part.updated", { server: "*" });
		events.Connect((event) => {
			if (disposed || !settings().enabled) {
				return;
			}
			const data = isTable(event) ? event.data : undefined;
			const part = isTable(data) ? data.part : undefined;
			if (isTable(part) && part.type === "tool") {
				const sid = isTable(data) && typeof data.sessionID === "string" ? data.sessionID
					: isTable(part) && typeof part.sessionID === "string" ? part.sessionID : undefined;
				onToolPart(part, sid);
			}
		});
	}

	// Current Rune runs sessions on v2 events: the tool name arrives in session.tool.input.started, the input in
	// session.tool.called and the result in session.tool.success, all keyed by the same call id. Fold them back
	// into the part shape that onToolPart reads, so both generations of event feed the same code.
	if (typeof member(server, "OnEvent") === "function") {
		const calls = new Map();
		// Call ids only mean something inside one session on one server, so the key carries both.
		const payload = (event) => {
			const raw = isTable(event) ? event.data : undefined;
			return isTable(raw) && isTable(raw.data) ? raw.data : raw;
		};
		const entry = (event, data) => {
			const id = isTable(data) && typeof data.id === "string" ? data.id : undefined;
			if (!id) return undefined;
			const sessionId = isTable(data) && typeof data.sessionID === "string" ? data.sessionID : "";
			const key = JSON.stringify([isTable(event) && typeof event.serverId === "string" ? event.serverId : "",
				sessionId, id]);
			let call = calls.get(key);
			if (!call) {
				if (calls.size >= 256) calls.delete(calls.keys().next().value);
				call = { key: key, id: id, sessionId: sessionId, name: undefined, input: undefined };
				calls.set(key, call);
			} else if (sessionId !== "") {
				call.sessionId = sessionId;
			}
			return call;
		};
		const feed = (call, status, extra) => {
			let name = call.name;
			if (typeof name !== "string" && isTable(call.input) && typeof call.input.code === "string") name = "execute";
			// A stop whose input.started was never seen still counts; onToolPart finds any
			// earlier call by its composite key even while the name is still unknown.
			if (typeof name !== "string" && isTable(call.input) && call.input.stop === true) name = "computer";
			onToolPart({ id: call.key, name: name, state: { status: status, input: call.input, ...extra } }, call.sessionId);
		};
		const listen = (type, handler) => {
			server.OnEvent(type, { server: "*" }).Connect((event) => {
				if (disposed || !settings().enabled) return;
				const data = payload(event);
				const call = entry(event, data);
				if (call) handler(call, data);
			});
		};
		listen("session.tool.input.started", (call, data) => {
			if (typeof data.name === "string") call.name = data.name;
		});
		listen("session.tool.called", (call, data) => {
			call.input = data.input;
			feed(call, "running", {});
		});
		listen("session.tool.success", (call, data) => {
			feed(call, "completed", { output: data.content, metadata: data.metadata });
			calls.delete(call.key);
		});
		listen("session.tool.failed", (call) => {
			feed(call, "error", {});
			calls.delete(call.key);
		});
	}

	// A deleted session (or an idle session that ended in error) must not leave the halo drawn
	// on its window. These events may not exist on every host build, so each subscription is
	// guarded and a missing one simply never fires.
	function listenSessionEnd(type, onlyOnError) {
		try {
			if (typeof member(server, "OnEvent") !== "function") {
				return;
			}
			const events = server.OnEvent(type, { server: "*" });
			if (!events || typeof member(events, "Connect") !== "function") {
				return;
			}
			events.Connect((event) => {
				if (disposed || !settings().enabled) {
					return;
				}
				if (onlyOnError) {
					let data = isTable(event) ? event.data : undefined;
					if (isTable(data) && isTable(data.data)) {
						data = data.data;
					}
					if (!isTable(data)) {
						data = isTable(event) ? event : undefined;
					}
					const failed = isTable(data) && (data.error !== undefined && data.error !== null && data.error !== false ||
						data.status === "error" || data.state === "error" ||
						(isTable(data.state) && data.state.status === "error"));
					if (!failed) {
						return;
					}
				}
				hideHalo();
			});
		} catch (e) {}
	}
	listenSessionEnd("session.deleted", false);
	listenSessionEnd("session.idle", true);

	// A colour, timing or motion change restarts the sidecar: its arguments are read at start.
	prefs.Changed.Connect(() => {
		if (!settings().enabled) {
			current = latest = undefined;
			announced = "";
			claimOwner(undefined);
		}
		stopOverlay();
	});
	const motionChanged = member(app, "ReducedMotionChanged");
	if (isTable(motionChanged) && typeof motionChanged.Connect === "function") {
		motionChanged.Connect(() => {
			stopOverlay();
		});
	}

	ctx.Disposing.Connect(() => {
		disposed = true;
		stopOverlay();
	});

	// -----------------------------------------------------------------------------------------------
	// Settings

	function idleOptions() {
		const options = [];
		for (const seconds of IDLE_SECONDS) {
			options.push({ value: String(seconds), label: t("idle.seconds", { count: seconds }) });
		}
		return options;
	}

	function paletteOptions() {
		const options = [];
		for (const entry of PALETTES) {
			options.push({ value: entry.value, label: t("palette." + entry.value) });
		}
		return options;
	}

	function haloActive() {
		return current !== undefined && overlay !== undefined && overlay.Running();
	}

	// One line that answers "is it working?", so nobody has to open a log to find out.
	function statusText() {
		changed.Version();
		if (!settings().enabled) {
			return t("status.off");
		}
		if (lastError !== undefined) {
			return t("status.error", { message: lastError });
		}
		if (haloActive()) {
			const label = currentLabel !== "" ? currentLabel : t("announce.unknown");
			return t("status.running", { app: label });
		}
		if (seen > 0) {
			return t("status.stopped");
		}
		return t("status.waiting");
	}

	function toggleHalo() {
		save({ enabled: !settings().enabled });
	}

	// Composer toolbar chip while the halo is active: the target app/window and a Stop button that
	// does what two Esc presses do, hiding the halo and writing the proxy's STOP line.
	function renderToolbar(p) {
		changed.Version();
		if (!settings().enabled || !settings().showComposerChip || !haloActive()) {
			return null;
		}
		const compact = isTable(p) && p.compact === true;
		const full = t("composer.using", { app: currentLabel !== "" ? currentLabel : t("announce.unknown") });
		const chip = compact
			? ui.badge({ key: "cua-halo-chip", text: "", icon: "window-cursor", label: full, variant: "accent" })
			: ui.badge({ key: "cua-halo-chip", text: full, icon: "window-cursor", variant: "accent" });
		const stop = ui.button({
			key: "cua-halo-stop",
			text: t("composer.stop"),
			icon: "stop",
			variant: "danger",
			size: "small",
			onPress: () => stopHalo(),
		});
		return ui.row({ key: "cua-halo-toolbar", gap: 4 }, [chip, stop]);
	}

	// Titlebar pill showing the global state in every layout; pressing it toggles the halo.
	// "active" (the default) shows it only while the halo drives an app, so the user can see it is
	// in use and stop it; "always" keeps it; "never" hides it, leaving the composer Stop and Esc.
	function titlebarView() {
		changed.Version();
		const mode = settings().titlebar;
		const active = haloActive();
		if (mode === "never" || (mode === "active" && !active)) {
			return null;
		}
		if (!settings().enabled) {
			return { label: t("titlebar.off"), title: t("menu.show"), icon: "window-cursor", pressed: false };
		}
		if (active) {
			return {
				label: t("titlebar.using", { app: currentLabel !== "" ? currentLabel : t("announce.unknown") }),
				title: t("titlebar.stopTitle"),
				icon: "window-cursor",
				pressed: true,
			};
		}
		return { label: t("titlebar.idle"), title: t("menu.hide"), icon: "window-cursor", pressed: false };
	}

	// Settings → Computer use: its own page in the app's Settings, not the Extensions list.
	function settingsRows() {
		const s = settings();
		const status = [
			ui.settingsRow(
				{ id: "status", title: t("setting.status"), description: t("setting.status.description") },
				ui.text(statusText(), { size: 12, color: "text-weak", truncate: true }),
			),
			ui.settingsRow(
				{ id: "connect", title: t("setting.connect"), description: t("setting.connect.description") },
				ui.button({
					key: "cua-halo-connect",
					text: t("action.copyCommand"),
					variant: "outline",
					onPress: () => {
						system.CopyText(MCP_COMMAND);
					},
				}),
			),
		];
		const halo = [
			ui.settingsRow(
				{ id: "enabled", title: t("setting.enabled"), description: t("setting.enabled.description") },
				ui.switch({
					key: "cua-halo-enabled",
					checked: s.enabled,
					label: t("setting.enabled"),
					onChange: (event) => {
						save({ enabled: event.checked === true });
					},
				}),
			),
			ui.settingsRow(
				{ id: "label", title: t("setting.label"), description: t("setting.label.description") },
				ui.switch({
					key: "cua-halo-label",
					checked: s.label,
					label: t("setting.label"),
					onChange: (event) => {
						save({ label: event.checked === true });
					},
				}),
			),
			ui.settingsRow(
				{ id: "palette", title: t("setting.palette"), description: t("setting.palette.description") },
				ui.select({
					key: "cua-halo-palette",
					value: s.palette,
					options: paletteOptions(),
					onChange: (event) => {
						save({ palette: event.value });
					},
				}),
			),
			ui.settingsRow(
				{ id: "idle", title: t("setting.idle"), description: t("setting.idle.description") },
				ui.select({
					key: "cua-halo-idle",
					value: String(s.idleSeconds),
					options: idleOptions(),
					onChange: (event) => {
						save({ idleSeconds: tonumber(event.value) ?? DEFAULT_IDLE });
					},
				}),
			),
		];
		const controls = [
			ui.settingsRow(
				{ id: "titlebar", title: t("setting.titlebar"), description: t("setting.titlebar.description") },
				ui.select({
					key: "cua-halo-titlebar",
					value: s.titlebar,
					options: TITLEBAR_MODES.map((mode) => ({ value: mode, label: t("titlebar.mode." + mode) })),
					onChange: (event) => {
						if (TITLEBAR_MODES.includes(event.value)) {
							save({ titlebar: event.value });
						}
					},
				}),
			),
			ui.settingsRow(
				{ id: "composer", title: t("setting.showComposerChip"), description: t("setting.showComposerChip.description") },
				ui.switch({
					key: "cua-halo-composer-chip",
					checked: s.showComposerChip,
					label: t("setting.showComposerChip"),
					onChange: (event) => {
						save({ showComposerChip: event.checked !== false });
					},
				}),
			),
		];
		return ui.col({ w: "full", gap: 16 }, [
			ui.settingsList({ title: t("section.status") }, status),
			ui.settingsList({ title: t("section.halo") }, halo),
			ui.settingsList({ title: t("section.controls") }, controls),
		]);
	}

	ctx.AddSettingsPage({
		id: "computer-use",
		title: t("page.title"),
		description: t("page.description"),
		icon: "window-cursor",
		entries: [
			{ id: "status", title: t("setting.status") },
			{ id: "connect", title: t("setting.connect") },
			{ id: "enabled", title: t("setting.enabled") },
			{ id: "label", title: t("setting.label") },
			{ id: "palette", title: t("setting.palette") },
			{ id: "idle", title: t("setting.idle") },
			{ id: "titlebar", title: t("setting.titlebar") },
			{ id: "composer", title: t("setting.showComposerChip") },
		],
		render: (_view) => {
			// Status reads `changed`, the rest reads the stored prefs.
			prefs.Version();
			return settingsRows();
		},
	});

	try {
		if (typeof ctx.AddSlot === "function") {
			ctx.AddSlot({
				id: "cua-halo-toolbar",
				at: "composer.toolbar",
				order: 50,
				render: (_view, p) => renderToolbar(p),
			});
		}
	} catch (e) {}

	try {
		if (typeof ctx.AddTitlebarItem === "function") {
			ctx.AddTitlebarItem({
				id: "cua-halo-titlebar",
				alwaysInTitlebar: true,
				show: () => titlebarView(),
				// While it drives an app a click stops it, like the composer's Stop; otherwise it shows or hides the halo.
				run: () => (haloActive() ? stopHalo() : toggleHalo()),
			});
		}
	} catch (e) {}

	try {
		if (typeof ctx.AddMenuItem === "function") {
			// One entry for each state, so the menu says what a click will do.
			ctx.AddMenuItem({
				menu: "composer.add",
				id: "cua-halo-composer-stop",
				title: t("menu.stop"),
				order: 99,
				icon: "stop",
				when: () => haloActive(),
				run: () => stopHalo(),
			});
			ctx.AddMenuItem({
				menu: "composer.add",
				id: "cua-halo-composer-toggle",
				title: t("menu.hide"),
				order: 100,
				icon: "outline-eye-slash",
				when: () => settings().enabled === true,
				run: () => toggleHalo(),
			});
			ctx.AddMenuItem({
				menu: "composer.add",
				id: "cua-halo-composer-show",
				title: t("menu.show"),
				order: 100,
				icon: "window-cursor",
				when: () => settings().enabled !== true,
				run: () => toggleHalo(),
			});
		}
	} catch (e) {}

	ctx.AddCommand({
		id: "cua-halo-toggle",
		title: t("command.toggle"),
		description: t("command.toggle.description"),
		keywords: "cua halo overlay window agent",
		run: () => toggleHalo(),
	});
});
