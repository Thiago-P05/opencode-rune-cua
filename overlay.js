// The one overlay sidecar and what the halo is doing. app.js runs this once per process, so every
// window shares one halo; init.js runs it itself only on a host without an app half.
//
// Every window hears the same tool calls, so each operation names its call and counts once: the
// first window to report it wins and the others change nothing.

const Targets = require("./targets");

const OVERLAY = "opencode-rune-cua-overlay.exe";
const DEFAULT_IDLE = 20;
const CALLS_KEPT = 512;
const PALETTES = [
	{ value: "iris", color: "7C5CFF", color2: "22D3EE" },
	{ value: "ember", color: "FF7A45", color2: "FFD166" },
	{ value: "mint", color: "34D399", color2: "22D3EE" },
	{ value: "rose", color: "F472B6", color2: "818CF8" },
];

function paletteOf(name) {
	for (const entry of PALETTES) {
		if (entry.value === name) {
			return entry;
		}
	}
	return PALETTES[0];
}

// A member of a host service that may not exist in this build; a missing one reads as undefined.
function member(object, name) {
	try {
		return object[name];
	} catch (e) {
		return undefined;
	}
}

function targetLineOf(target) {
	return ["T", String(target.hwnd), String(target.pid), Targets.clean(target.app), Targets.clean(target.window)].join("\t");
}

// `stopped` is when Esc or a Stop button last ended the halo of `stoppedSession` (0 = never).
const EMPTY = {
	active: false, app: "", window: "", pid: 0, session: "", server: "", used: false, error: "",
	stopped: 0, stoppedSession: "", stoppedServer: "",
};

// host: { app, process, settings(), publish(state) }. `publish` runs only when the state changed.
function create(host) {
	const app = host.app;
	const calls = new Map();
	let state = EMPTY;
	let disposed = false;
	let overlay = undefined;
	let overlayArgs = "";
	let current = undefined;
	// The call `current` was drawn for, and the newest call: only that one can still move the halo.
	let currentCall = "";
	let following = "";
	// True when the overlay was just (re)started and has not been handed `current` again yet.
	let targetPending = false;
	// True once the overlay let go of `current` after the idle time: only naming it again shows it.
	let faded = false;
	let announced = "";
	let warned = false;

	function update(patch) {
		const next = { ...state, ...patch };
		for (const key of Object.keys(next)) {
			if (next[key] !== state[key]) {
				state = next;
				host.publish(state);
				return;
			}
		}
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
		return typeof dir === "string" && dir !== "" ? dir : undefined;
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

	function lookArgs() {
		const settings = host.settings();
		const look = paletteOf(settings.palette);
		const args = ["--idle", String(Math.floor(settings.idleSeconds * 1000)), "--color", look.color, "--color2", look.color2];
		if (reducedMotion()) {
			args.push("--still");
		}
		if (!settings.label) {
			args.push("--no-label");
		}
		return args;
	}

	function stopOverlay() {
		const handle = overlay;
		overlay = undefined;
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

	// The overlay says when it shows the halo, lets it fade or is stopped with Esc. An older one
	// says nothing, and the state then only follows the calls.
	function heard(text) {
		for (const raw of String(text).split("\n")) {
			const line = raw.trim();
			if (line === "shown" && current) {
				update({ active: true });
			} else if (line === "idle" && current) {
				faded = true;
				update({ active: false, session: "", server: "" });
			} else if (line === "stopped") {
				stopped();
			}
		}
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
		const look = lookArgs();
		let handle;
		try {
			handle = host.process.Spawn({
				program: dir + "\\" + OVERLAY,
				args: ["--feed", dir + "\\feed.txt"].concat(look),
				cwd: dir,
				keepStdin: true,
			});
		} catch (e) {
			// Some builds throw instead of emitting Exited.error; neither may escape the handler.
			overlay = undefined;
			update({ active: false, error: String(e) });
			return undefined;
		}
		overlay = handle;
		overlayArgs = look.join("\n");
		targetPending = true;
		update({ error: "" });
		const output = member(handle, "Output");
		if (output) {
			output.Connect((stream, text) => {
				if (overlay === handle && stream === "stdout") {
					heard(text);
				}
			});
		}
		handle.Exited.Connect((exit) => {
			if (overlay !== handle) return;
			// Whatever took it down, the next activity has to hand the new one its target again.
			overlay = undefined;
			const failed = typeof exit === "object" && exit !== null && exit.error !== undefined && exit.error !== null && exit.error !== false;
			if (failed && !warned) {
				warned = true;
				console.warn("[opencode-rune-cua] the overlay did not start: " + String(exit.error) + " (expected " + dir + "\\" + OVERLAY + ")");
			}
			update(failed ? { active: false, error: String(exit.error) } : { active: false });
		});
		return handle;
	}

	function send(line) {
		if (disposed || !host.settings().enabled) {
			return;
		}
		const handle = startOverlay();
		if (!handle) {
			return;
		}
		try {
			// A freshly started overlay knows no target: hand it the current one before anything
			// else, so an "A" is never the first thing a new sidecar hears.
			if ((targetPending || faded) && current) {
				const target = targetLineOf(current);
				if (line !== target) {
					handle.Write(target + "\n");
				}
			}
			handle.Write(line + "\n");
			targetPending = faded = false;
			update({ active: current !== undefined });
		} catch (e) {
			stopOverlay();
			update({ active: false, error: String(e) });
		}
	}

	// Draws around `target`. Returns it when it is a window the user has not been told about yet.
	// The line is sent even when it repeats: the overlay may have faded since, and only it knows.
	function setTarget(id, target, session, server) {
		current = target;
		currentCall = id;
		update({ app: target.app, window: target.window, pid: target.pid, session: session, server: server, used: true });
		send(targetLineOf(target));
		const key = target.hwnd > 0 ? String(target.hwnd) : target.window || target.app || String(target.pid);
		if (key === announced) {
			return null;
		}
		announced = key;
		return { app: target.app, window: target.window, pid: target.pid };
	}

	function forget() {
		current = undefined;
		faded = false;
		currentCall = following = announced = "";
		update({ active: false, app: "", window: "", pid: 0, session: "", server: "" });
	}

	function stopped() {
		const { session, server } = state;
		forget();
		update({ stopped: Date.now(), stoppedSession: session, stoppedServer: server });
	}

	function hideHalo() {
		forget();
		if (overlay && overlay.Running()) {
			send("H");
		}
	}

	// True once per call and phase, however many windows report it.
	function enter(id, phase) {
		const seen = calls.get(id);
		if (seen === "done" || seen === phase) {
			return false;
		}
		if (seen === undefined && calls.size >= CALLS_KEPT) {
			calls.delete(calls.keys().next().value);
		}
		calls.set(id, phase);
		return true;
	}

	return {
		state: () => state,
		// A call started. `quiet` is a call first seen when it was already over: settle draws it.
		begin: (id, call) => {
			if (!enter(id, "running")) return null;
			following = id;
			// Code that builds its window from variables has no literal target; the proxy's feed names
			// it, so the overlay only has to be running.
			if (call.warm) startOverlay();
			if (call.quiet) return null;
			if (call.target) return setTarget(id, call.target, call.session, call.server);
			if (current) {
				// After an idle fade the badge went with the halo; both come back with this call.
				if (state.session === "") update({ session: call.session, server: call.server });
				send("A");
			}
			return null;
		},
		// A call that names no window but is activity all the same.
		touch: (id) => {
			if (enter(id, "done") && current && !faded) send("A");
		},
		// A call finished; `exact` when its result named the window rather than its arguments.
		settle: (id, target, exact, session, server) => {
			if (!enter(id, "done") || following !== id || !target) return null;
			return exact || currentCall !== id ? setTarget(id, target, session, server) : null;
		},
		// The call the halo is following failed or was cancelled: drop the halo now instead of
		// leaving it on the window until the idle fade.
		fail: (id) => {
			if (enter(id, "done") && following === id) hideHalo();
		},
		hide: (id) => {
			if (enter(id, "done")) hideHalo();
		},
		// A session is over: only its own halo goes with it.
		ended: (session, server) => {
			if (session !== "" && session === state.session && server === state.server) hideHalo();
		},
		stop: () => {
			stopped();
			if (overlay && overlay.Running()) send("H");
		},
		// The settings or the motion preference changed. The sidecar reads its look at start, so
		// only a new look restarts it, and the halo it was drawing comes back.
		configure: () => {
			if (!host.settings().enabled) {
				forget();
				stopOverlay();
				return;
			}
			if (!overlay || lookArgs().join("\n") === overlayArgs) return;
			const active = state.active;
			stopOverlay();
			if (active && current) send(targetLineOf(current));
		},
		dispose: () => {
			disposed = true;
			stopOverlay();
		},
	};
}

// Stored preferences as the plugin understands them: a field added later, or a value written by
// an older version, must not break the halo.
function look(value) {
	const idle = Number(value.idleSeconds ?? NaN);
	return {
		enabled: value.enabled !== false,
		idleSeconds: Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_IDLE,
		palette: typeof value.palette === "string" ? value.palette : "iris",
		label: value.label !== false,
	};
}

const DEFAULTS = {
	enabled: true,
	idleSeconds: DEFAULT_IDLE,
	palette: "iris",
	label: true,
	titlebar: "active",
	showComposerChip: true,
};

module.exports = { create, look, member, targetLineOf, PALETTES, DEFAULTS, DEFAULT_IDLE, EMPTY, CONTRACT: "opencode-rune-cua" };