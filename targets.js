// Target detection for opencode-rune-cua: everything that turns a tool call into "which window
// is this about". Pure functions, no host, so they can be tested on their own
// (tests/parsers.js runs them with plain Node).

/** @typedef {{ hwnd: number, pid: number, app: string, window: string }} Target */

// cua-driver's tools that act on (or read) one window. Their target is the window to highlight.
const WINDOW_TOOLS = {
	click: true,
	double_click: true,
	right_click: true,
	type_text: true,
	press_key: true,
	hotkey: true,
	scroll: true,
	drag: true,
	set_value: true,
	invoke_menu: true,
	launch_app: true,
	bring_to_front: true,
	set_window_frame: true,
	verify_state: true,
	zoom: true,
	run_steps: true,
	get_window_state: true,
	run_script: true,
};

const M = {};

function isTable(value) {
	return typeof value === "object" && value !== null;
}

// Luau `a or b`: only nil and false fall through.
function orElse(value, fallback) {
	return value === undefined || value === null || value === false ? fallback : value;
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

// The values of a Luau table, whether it is an array or a dictionary.
function values(t) {
	return Array.isArray(t) ? t : Object.values(t);
}

// MCP tools are named `<server>_<tool>`, and the server name is the user's to choose, so match
// the suffix instead of assuming cua-driver is called cua-driver.
function named(name, tool) {
	return name === tool || (name.length > tool.length + 1 && name.endsWith("_" + tool));
}

function tool(name) {
	for (const candidate of Object.keys(WINDOW_TOOLS)) {
		if (M.named(name, candidate)) {
			return candidate;
		}
	}
	return undefined;
}

function numberish(value) {
	const n = tonumber(value);
	if (n === undefined || n !== n) {
		return 0;
	}
	return Math.floor(n);
}

function clean(text) {
	if (text === "") {
		return "";
	}
	// Lua `%c`: the control characters.
	return text.replace(/[\x00-\x1f\x7f]+/g, " ");
}

/** @returns {Target | undefined} */
function fromArgs(args) {
	if (!isTable(args)) {
		return undefined;
	}
	const target = {
		hwnd: M.numberish(orElse(args.window_id, args.windowId)),
		pid: M.numberish(args.pid),
		app: typeof args.app === "string" ? args.app : "",
		window: typeof args.window === "string" ? args.window : "",
	};
	if (target.hwnd <= 0 && target.pid <= 0 && target.app === "" && target.window === "") {
		return undefined;
	}
	return target;
}

// run_steps: steps are { tool, args }, { tool, ...fields } or { <tool>: args }. The last step that
// names a window wins, which is where the batch ends up.
function fromRunSteps(args) {
	if (!isTable(args)) {
		return undefined;
	}
	let found = undefined;
	if (isTable(args.steps)) {
		for (const step of values(args.steps)) {
			if (isTable(step)) {
				let target = M.fromArgs(step.args) ?? M.fromArgs(step);
				if (!target) {
					for (const value of Object.values(step)) {
						if (isTable(value)) {
							target = M.fromArgs(value);
							if (target) {
								break;
							}
						}
					}
				}
				if (target) {
					found = target;
				}
			}
		}
	}
	return found ?? M.fromArgs(args);
}

function fromText(text) {
	if (text.length > 2000000 || !text.includes("window_id")) {
		return undefined;
	}
	const hwnd = /"?window_id"?\s*[:=]\s*(\d+)/.exec(text);
	if (!hwnd) {
		return undefined;
	}
	const pid = /"?pid"?\s*[:=]\s*(\d+)/.exec(text);
	return {
		hwnd: tonumber(hwnd[1]) ?? 0,
		pid: (pid ? tonumber(pid[1]) : undefined) ?? 0,
		app: "",
		window: "",
	};
}

// A tool that named only an app or a pid has its exact window in the result: look for it there.
function result(node, depth) {
	const level = depth ?? 0;
	if (level > 6) {
		return undefined;
	}
	if (typeof node === "string") {
		return M.fromText(node);
	}
	if (!isTable(node)) {
		return undefined;
	}
	const hwnd = M.numberish(orElse(node.window_id, node.windowId));
	if (hwnd > 0) {
		return { hwnd: hwnd, pid: M.numberish(node.pid), app: "", window: "" };
	}
	for (const value of Object.values(node)) {
		const found = M.result(value, level + 1);
		if (found) {
			return found;
		}
	}
	return undefined;
}

// Code mode: current Rune runs MCP tools through one `execute` tool whose `code` calls
// `tools["cua-driver"].click({ ... })`. Read the calls out of the source: which window tools it
// runs, whether it ends the session, and the last window named by a literal argument. Arguments
// built from variables are not visible here; the completed result still names the window.
const CALL = /\btools(?:\[\s*["'`]([^"'`]+)["'`]\s*\]|\.([A-Za-z_$][\w$-]*))\s*(?:\[\s*["'`]([A-Za-z_]+)["'`]\s*\]|\.([A-Za-z_]+))\s*\(/g;

function fromCode(code) {
	if (typeof code !== "string" || code.length > 200000) {
		return undefined;
	}
	let found = undefined;
	let hide = false;
	CALL.lastIndex = 0;
	let match;
	while ((match = CALL.exec(code)) !== null) {
		const name = match[3] ?? match[4];
		if (name === "end_session" || name === "kill_app") {
			hide = true;
		} else if (WINDOW_TOOLS[name] === true) {
			found = name;
			hide = false;
		}
	}
	if (!found && !hide) {
		return undefined;
	}
	let hwnd = 0;
	let pid = 0;
	for (const m of code.matchAll(/["']?window_?[iI]d["']?\s*:\s*(\d+)/g)) {
		hwnd = Number(m[1]);
	}
	for (const m of code.matchAll(/["']?pid["']?\s*:\s*(\d+)/g)) {
		pid = Number(m[1]);
	}
	const app = /["']?app["']?\s*:\s*["']([^"'\n]{1,120})["']/.exec(code);
	const target = hwnd > 0 || pid > 0 || app
		? { hwnd: hwnd, pid: pid, app: app ? app[1] : "", window: "" }
		: undefined;
	return { tool: found, hide: hide, target: target };
}

// The stdio server receives exact names. Rune events may carry a server prefix.
M.isWindowTool = (name) => typeof name === "string" && WINDOW_TOOLS[name] === true;
M.named = named;
M.tool = tool;
M.numberish = numberish;
M.clean = clean;
M.fromArgs = fromArgs;
M.fromRunSteps = fromRunSteps;
M.fromText = fromText;
M.result = result;
M.fromCode = fromCode;

module.exports = M;
