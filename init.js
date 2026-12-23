// Cua halo: an animated halo around the window an agent is driving through cua-driver, so the
// person watching knows which window is being touched.
//
// This is the window half: it reads tool calls from the server's events (session.tool.*, and
// message.part.updated on older servers) and draws the settings, the titlebar pill and the
// composer's Stop. The app half (app.js) owns the overlay sidecar through overlay.js, so every
// window shares one halo. The optional mcp/proxy.mjs only optimizes the driver transport. The
// drawing lives in a small Rust sidecar (native/), because the contract cannot express what the
// halo needs: per-pixel alpha, a z-order slot directly above its target instead of above every
// window, and exclusion from screen capture so the agent never sees it.
//
// Contract 1.22. The optional UI contributions (composer toolbar, titlebar pill, composer "+"
// menu, session badge, Stop control file) are added behind guards so a host that refuses one
// keeps the rest of the halo working.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const Targets = require("./targets");
const Overlay = require("./overlay");

const member = Overlay.member;
const CONTROL_FILE = "control.txt";
// The proxy only honours a STOP for seconds, so older lines are dead weight in the file.
const CONTROL_LINES = 32;
const STOP_LASTS_MS = 15000;

// What the agent-facing side needs: a local MCP server that runs `cua-driver mcp`. The copy
// button hands over the command so the MCP dialog is one paste away.
const MCP_COMMAND = "cua-driver mcp";

const PALETTES = Overlay.PALETTES;
const IDLE_SECONDS = [5, 10, 20, 45, 90];
const TITLEBAR_MODES = ["always", "active", "never"];
const DEFAULT_IDLE = Overlay.DEFAULT_IDLE;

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

module.exports = plugin.defineWindow((ctx) => {
	const app = ctx.GetService("App");
	const i18n = ctx.GetService("I18n");
	const server = ctx.GetService("Server");
	const store = ctx.GetService("Store");
	const system = ctx.GetService("System");
	let sessions;
	try {
		sessions = ctx.GetService("Sessions");
	} catch (e) {}

	const prefs = store.Value("prefs", Overlay.DEFAULTS);
	let disposed = false;
	let badged = undefined;
	let controlWrite = Promise.resolve();
	const recent = new Map();
	let anonymous = 0;

	// The app half runs before any window half, so its contract is either here by now or never.
	const changed = ctx.CreateSignal();
	const shared = sharedHalo();
	const own = shared ? undefined : ownHalo();

	function sharedHalo() {
		try {
			const live = ctx.GetService("Contracts").Use(Overlay.CONTRACT);
			return live.State() === "active" ? live : undefined;
		} catch (e) {
			return undefined;
		}
	}

	function ownHalo() {
		return Overlay.create({
			app: app,
			process: ctx.GetService("Process"),
			settings: settings,
			publish: (state) => {
				syncBadge(state);
				changed.Fire();
			},
		});
	}

	// What the halo is doing. Reading it in a render redraws that render when it changes.
	function halo() {
		if (own) {
			changed.Version();
			return own.state();
		}
		const provided = shared.Get();
		return isTable(provided) && isTable(provided.data) ? provided.data : Overlay.EMPTY;
	}

	function haloVersion() {
		return own ? changed.Version() : shared.Generation();
	}

	// Asks the halo's owner for one operation. Nothing happens while the app half reloads.
	function ask(operation, ...args) {
		const target = own ?? shared.Get();
		if (!target) {
			return undefined;
		}
		try {
			return target[operation](...args);
		} catch (e) {
			console.warn("[opencode-rune-cua] " + operation + " failed: " + String(e));
			return undefined;
		}
	}

	function t(key, args) {
		return i18n.T(key, args);
	}

	// Stored preferences as the plugin understands them: a field added later, or a value written by
	// an older version, must not break the halo.
	function settings() {
		const value = prefs.Get();
		return {
			...Overlay.look(value),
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

	// A halo is a visual signal; a screen reader gets the same information as a sentence. The owner
	// hands each new target to one window only, so two windows do not say it twice.
	function announce(target) {
		if (!isTable(target) || typeof member(app, "Announce") !== "function") {
			return;
		}
		try {
			app.Announce(t("announce.target", { app: labelOf(target) }));
		} catch (e) {}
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

	function syncBadge(state) {
		const id = state.session !== "" ? state.session : undefined;
		if (badged === id) {
			return;
		}
		if (badged !== undefined) {
			setOwner(badged, false);
		}
		badged = id;
		if (id !== undefined) {
			setOwner(id, true);
		}
	}

	if (shared) {
		syncBadge(halo());
		shared.Changed.Connect(() => {
			syncBadge(halo());
		});
	}

	// The overlay and the proxy both append to control.txt next to feed.txt. The plugin API only
	// replaces whole files, so read the current lines and append ours without dropping recent ones.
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
			const lines = previous.split("\n").filter((entry) => entry !== "").slice(1 - CONTROL_LINES);
			lines.push(line);
			await app.WriteDataFileAsync(CONTROL_FILE, lines.join("\n") + "\n");
		} catch (e) {}
	}

	function appendControl(line) {
		controlWrite = controlWrite.then(() => writeControl(line), () => writeControl(line));
		return controlWrite;
	}

	// The user wrote to the session they had just stopped: the proxy must not refuse the calls of that
	// new turn for the rest of the STOP's life.
	function resumeAfterStop(session, serverId) {
		const state = halo();
		if (state.stopped > 0 && Date.now() - state.stopped < STOP_LASTS_MS &&
			state.stoppedSession === session && state.stoppedServer === serverId) {
			appendControl("RESUME\t" + String(Date.now()));
		}
	}

	function stopHalo() {
		ask("stop");
		// Same line the overlay's Esc-twice hook writes; the proxy stops the next tool call on it.
		return appendControl("STOP\t" + String(Date.now()));
	}

	function remember(id, call) {
		if (recent.size >= 256) recent.delete(recent.keys().next().value);
		recent.set(id, call);
		return call;
	}

	// Retain only call identities. A late result cannot take focus from a newer action.
	function onToolPart(part, sessionId, serverId) {
		const sid = typeof sessionId === "string" ? sessionId : "";
		const srv = typeof serverId === "string" ? serverId : "";
		const state = isTable(part.state) ? part.state : {};
		if (state.status === "pending") return;
		const known = part.id || part.callID;
		let call = known && recent.get(known);
		// Over already: whatever its input or result says, it can no longer move the halo.
		if (call && call.done) return;
		// A few hosts send the input as a JSON string; read it like the table the rest of the code expects.
		let input = state.input;
		if (typeof input === "string") {
			try {
				input = JSON.parse(input);
			} catch {
				input = undefined;
			}
		}
		const name = part.name || part.tool || (call ? call.name : undefined);
		const id = known || "anonymous:" + String((anonymous = anonymous + 1));
		if (call && typeof name === "string") {
			call.name = name;
		}
		if (call && sid !== "") {
			call.session = sid;
		}
		// computer({stop:true}) is judged on the input of every event, not only the first: the
		// running event may carry no input yet, and the name may only be known from an earlier one.
		if (typeof name === "string" && Targets.named(name, "computer") && isTable(input) && input.stop === true) {
			call = call || remember(id, { name: name, session: sid });
			call.done = true;
			ask("hide", id);
			return;
		}
		if (!call) {
			if (typeof name !== "string" || state.status === "error") return;
			const code = Targets.named(name, "execute") && isTable(input)
				? Targets.fromCode(input.code) : undefined;
			const hide = Targets.named(name, "end_session") || Targets.named(name, "kill_app") || (code ? code.hide : false);
			const tool = Targets.tool(name) ?? (code ? code.tool : undefined);
			if (!hide && !tool && !name.includes("browser")) return;
			call = remember(id, { done: hide || !tool, name: name, session: sid });
			if (hide) {
				ask("hide", id);
				return;
			}
			if (!tool) {
				ask("touch", id);
				return;
			}
			call.target = code ? code.target
				: tool === "run_steps" ? Targets.fromRunSteps(input) : Targets.fromArgs(input, tool);
			const over = state.status === "completed";
			announce(ask("begin", id, {
				target: call.target,
				session: call.session,
				server: srv,
				warm: Boolean(code && code.tool && !code.target),
				quiet: over,
			}));
			if (!over) return;
		}
		if (state.status === "error") {
			call.done = true;
			ask("fail", id);
			return;
		}
		if (state.status !== "completed") return;
		call.done = true;
		const target = call.target;
		const exact = target && target.hwnd > 0 ? undefined :
			Targets.result(state.metadata) ?? Targets.result(state.content) ?? Targets.result(state.output);
		const found = exact ? { ...target, ...exact, app: target?.app || exact.app || "", window: exact.window || target?.window || "",
			pid: exact.pid || target?.pid || 0 } : target;
		announce(ask("settle", id, found, exact !== undefined, call.session, srv));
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
				onToolPart(part, sid, event.serverId);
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
				call = { key: key, sessionId: sessionId, serverId: isTable(event) ? event.serverId : undefined, name: undefined, input: undefined };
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
			onToolPart({ id: call.key, name: name, state: { status: status, input: call.input, ...extra } }, call.sessionId, call.serverId);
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

	// A deleted session (or an idle session that ended in error) must not leave its halo drawn on
	// the window. Only the session that drives the halo counts: these events come from every
	// session of every server. They may not exist on every host build, so each subscription is
	// guarded and a missing one simply never fires.
	function listenSession(type, handler) {
		try {
			if (typeof member(server, "OnEvent") !== "function") {
				return;
			}
			const events = server.OnEvent(type, { server: "*" });
			if (!events || typeof member(events, "Connect") !== "function") {
				return;
			}
			events.Connect((event) => {
				if (disposed || !settings().enabled || !isTable(event)) {
					return;
				}
				const outer = isTable(event.data) ? event.data : event;
				const data = isTable(outer.data) ? outer.data : outer;
				const session = data.sessionID ?? (isTable(data.info) ? data.info.id : undefined) ?? outer.sessionID;
				if (typeof session === "string" && session !== "") {
					handler(session, typeof event.serverId === "string" ? event.serverId : "", data);
				}
			});
		} catch (e) {}
	}
	listenSession("session.deleted", (session, serverId) => {
		ask("ended", session, serverId);
	});
	listenSession("session.idle", (session, serverId, data) => {
		const failed = data.error !== undefined && data.error !== null && data.error !== false ||
			data.status === "error" || data.state === "error" ||
			(isTable(data.state) && data.state.status === "error");
		if (failed) {
			ask("ended", session, serverId);
		}
	});
	// Rune reports the user's new message as session.prompted and/or session.user.message; a
	// message written while the agent is busy arrives as session.inbox.enqueued with a user item.
	listenSession("session.prompted", resumeAfterStop);
	listenSession("session.user.message", resumeAfterStop);
	listenSession("session.inbox.enqueued", (session, serverId, data) => {
		if (isTable(data.item) && data.item.type === "user") {
			resumeAfterStop(session, serverId);
		}
	});

	prefs.Changed.Connect(() => {
		ask("configure");
	});
	const motionChanged = member(app, "ReducedMotionChanged");
	if (isTable(motionChanged) && typeof motionChanged.Connect === "function") {
		motionChanged.Connect(() => {
			ask("configure");
		});
	}

	ctx.Disposing.Connect(() => {
		disposed = true;
		if (own) {
			own.dispose();
		}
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
		return halo().active;
	}

	// One line that answers "is it working?", so nobody has to open a log to find out.
	function statusText() {
		const state = halo();
		if (!settings().enabled) {
			return t("status.off");
		}
		if (state.error !== "") {
			return t("status.error", { message: state.error });
		}
		if (state.active) {
			return t("status.running", { app: labelOf(state) });
		}
		return state.used ? t("status.stopped") : t("status.waiting");
	}

	// Everything a memoized build may read besides its own arguments.
	function drawVersion(view) {
		const locale = typeof member(i18n, "Locale") === "function" ? i18n.Locale().id : "";
		return [haloVersion(), prefs.Version(), locale, view.dark].join("|");
	}

	// Hosts always pass `Memo`; a bare view (an old build) just draws.
	function memo(view, key, version, build) {
		return typeof member(view, "Memo") === "function" ? view.Memo(key, version, build) : build();
	}

	function toggleHalo() {
		save({ enabled: !settings().enabled });
	}

	// Composer toolbar chip while the halo is active: the target app/window and a Stop button that
	// does what two Esc presses do, hiding the halo and writing the proxy's STOP line.
	function renderToolbar(compact) {
		const state = halo();
		const prefsNow = settings();
		if (!prefsNow.enabled || !prefsNow.showComposerChip || !state.active) {
			return null;
		}
		const full = t("composer.using", { app: labelOf(state) });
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
		return ui.row({ key: "cua-halo-toolbar", gap: 4, align: "center" }, [chip, stop]);
	}

	// Titlebar pill showing the global state in every layout; pressing it toggles the halo.
	// "active" (the default) shows it only while the halo drives an app, so the user can see it is
	// in use and stop it; "always" keeps it; "never" hides it, leaving the composer Stop and Esc.
	function titlebarView() {
		const state = halo();
		const prefsNow = settings();
		const mode = prefsNow.titlebar;
		const active = state.active;
		if (mode === "never" || (mode === "active" && !active)) {
			return null;
		}
		if (!prefsNow.enabled) {
			return { label: t("titlebar.off"), title: t("menu.show"), icon: "window-cursor", pressed: false };
		}
		if (active) {
			return {
				label: t("titlebar.using", { app: labelOf(state) }),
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
		// Status reads the halo's state, the rest reads the stored prefs.
		render: (view) => memo(view, "computer-use", drawVersion(view), settingsRows),
	});

	try {
		if (typeof ctx.AddSlot === "function") {
			ctx.AddSlot({
				id: "cua-halo-toolbar",
				at: "composer.toolbar",
				order: 50,
				render: (view, p) => {
					const compact = isTable(p) && p.compact === true;
					return memo(view, "cua-halo-toolbar", drawVersion(view) + "|" + String(compact), () => renderToolbar(compact));
				},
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
