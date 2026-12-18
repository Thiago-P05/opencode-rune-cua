// Cua halo: an animated halo around the window an agent is driving through cua-driver, so the
// person watching knows which window is being touched.
//
// Rune exposes tool calls via message.part.updated. The optional mcp/proxy.mjs only
// optimizes the driver transport. The drawing lives in a small Rust sidecar (native/), because the contract
// cannot express what the halo needs: per-pixel alpha, a z-order slot directly above its target
// instead of above every window, and exclusion from screen capture so the agent never sees it.
//
// Contract 1.13 with capability gates: the halo needs App.PluginDataDir (1.15) to find the
// sidecar; reduced motion (1.14) and the screen-reader announcement (1.15) are used when present.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const Targets = require("./targets");

const OVERLAY = "opencode-rune-cua-overlay.exe";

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

	const prefs = store.Value("prefs", { enabled: true, idleSeconds: DEFAULT_IDLE, palette: "iris", label: true });
	let disposed = false;
	let overlay = undefined;
	let current = undefined;
	let lastLine = "";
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
		};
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
		const handle = process.Spawn({
			program: dir + "\\" + OVERLAY,
			args: args,
			cwd: dir,
			keepStdin: true,
		});
		overlay = handle;
		lastLine = "";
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

	function send(line, targetLine = false) {
		if (disposed || !settings().enabled) {
			return;
		}
		const handle = startOverlay();
		if (!handle) {
			return;
		}
		try {
			handle.Write((targetLine && line === lastLine ? "A" : line) + "\n");
			if (targetLine) lastLine = line;
		} catch (e) {
			lastError = String(e);
			stopOverlay();
			changed.Fire();
		}
	}

	function setTarget(target) {
		current = target;
		currentLabel = labelOf(target);
		seen = seen + 1;
		changed.Fire();
		const line = [
			"T",
			String(target.hwnd),
			String(target.pid),
			Targets.clean(target.app),
			Targets.clean(target.window),
		].join("\t");
		announce(target);
		send(line, true);
	}

	// Retain only call identities. A late result cannot take focus from a newer action.
	function onToolPart(part) {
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
		if (!call) {
			const name = part.name || part.tool;
			if (typeof name !== "string" || state.status === "error") return;
			const code = Targets.named(name, "execute") && isTable(input)
				? Targets.fromCode(input.code) : undefined;
			const hide = Targets.named(name, "end_session") || Targets.named(name, "kill_app") || (code ? code.hide : false);
			const tool = Targets.tool(name) ?? (code ? code.tool : undefined);
			if (!hide && !tool && !name.includes("browser")) return;
			call = { done: hide };
			if (id) {
				if (recent.size >= 256) recent.delete(recent.keys().next().value);
				recent.set(id, call);
			}
			if (hide) {
				latest = current = undefined;
				lastLine = announced = currentLabel = "";
				if (overlay && overlay.Running()) send("H");
				changed.Fire();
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
				: tool === "run_steps" ? Targets.fromRunSteps(input) : Targets.fromArgs(input);
			if (state.status !== "completed") {
				if (call.target) setTarget(call.target);
				else if (current) send("A");
				return;
			}
		}
		if (call.done || latest !== call) return;
		if (state.status === "error") call.done = true;
		if (state.status !== "completed") return;
		call.done = true;
		const target = call.target;
		const exact = target && target.hwnd > 0 ? undefined :
			Targets.result(state.metadata) ?? Targets.result(state.content) ?? Targets.result(state.output);
		if (exact) {
			setTarget({ ...target, ...exact, app: target?.app || "", window: target?.window || "",
				pid: exact.pid || target?.pid || 0 });
		} else if (target && current !== target) {
			setTarget(target);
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
				onToolPart(part);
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
			const key = JSON.stringify([isTable(event) && typeof event.serverId === "string" ? event.serverId : "",
				typeof data.sessionID === "string" ? data.sessionID : "", id]);
			let call = calls.get(key);
			if (!call) {
				if (calls.size >= 256) calls.delete(calls.keys().next().value);
				call = { key: key, id: id, name: undefined, input: undefined };
				calls.set(key, call);
			}
			return call;
		};
		const feed = (call, status, extra) => {
			let name = call.name;
			if (typeof name !== "string" && isTable(call.input) && typeof call.input.code === "string") name = "execute";
			if (typeof name !== "string") return;
			onToolPart({ id: call.id, name: name, state: { status: status, input: call.input, ...extra } });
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

	// A colour, timing or motion change restarts the sidecar: its arguments are read at start.
	prefs.Changed.Connect(() => {
		if (!settings().enabled) {
			current = latest = undefined;
			announced = "";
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

	// One line that answers "is it working?", so nobody has to open a log to find out.
	function statusText() {
		changed.Version();
		if (!settings().enabled) {
			return t("status.off");
		}
		if (lastError !== undefined) {
			return t("status.error", { message: lastError });
		}
		if (current && overlay && overlay.Running()) {
			const label = currentLabel !== "" ? currentLabel : t("announce.unknown");
			return t("status.running", { app: label });
		}
		if (seen > 0) {
			return t("status.stopped");
		}
		return t("status.waiting");
	}

	ctx.AddSetting({
		id: "cua-halo-status",
		title: t("setting.status"),
		description: t("setting.status.description"),
		keywords: "cua halo status overlay running working",
		render: (_view) => {
			return ui.text(statusText(), { size: 12, color: "text-weak", truncate: true });
		},
	});

	ctx.AddSetting({
		id: "cua-halo-connect",
		title: t("setting.connect"),
		description: t("setting.connect.description"),
		keywords: "cua driver mcp connect install",
		render: (_view) => {
			return ui.button({
				key: "cua-halo-connect",
				text: t("action.copyCommand"),
				variant: "outline",
				onPress: () => {
					system.CopyText(MCP_COMMAND);
				},
			});
		},
	});

	ctx.AddSetting({
		id: "cua-halo-enabled",
		title: t("setting.enabled"),
		description: t("setting.enabled.description"),
		keywords: "cua halo overlay window agent",
		render: (_view) => {
			return ui.switch({
				key: "cua-halo-enabled",
				checked: settings().enabled,
				label: t("setting.enabled"),
				onChange: (event) => {
					save({ enabled: event.checked === true });
				},
			});
		},
	});

	ctx.AddSetting({
		id: "cua-halo-label",
		title: t("setting.label"),
		description: t("setting.label.description"),
		keywords: "cua halo label text tag caption using this computer",
		render: (_view) => {
			return ui.switch({
				key: "cua-halo-label",
				checked: settings().label,
				label: t("setting.label"),
				onChange: (event) => {
					save({ label: event.checked === true });
				},
			});
		},
	});

	ctx.AddSetting({
		id: "cua-halo-palette",
		title: t("setting.palette"),
		description: t("setting.palette.description"),
		keywords: "cua halo color colour gradient",
		render: (_view) => {
			return ui.select({
				key: "cua-halo-palette",
				value: settings().palette,
				options: paletteOptions(),
				onChange: (event) => {
					save({ palette: event.value });
				},
			});
		},
	});

	ctx.AddSetting({
		id: "cua-halo-idle",
		title: t("setting.idle"),
		description: t("setting.idle.description"),
		keywords: "cua halo fade idle timeout",
		render: (_view) => {
			return ui.select({
				key: "cua-halo-idle",
				value: String(settings().idleSeconds),
				options: idleOptions(),
				onChange: (event) => {
					save({ idleSeconds: tonumber(event.value) ?? DEFAULT_IDLE });
				},
			});
		},
	});

	ctx.AddCommand({
		id: "cua-halo-toggle",
		title: t("command.toggle"),
		description: t("command.toggle.description"),
		keywords: "cua halo overlay window agent",
		run: () => {
			save({ enabled: !settings().enabled });
		},
	});
});
