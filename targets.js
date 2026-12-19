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
	// cua-driver 0.77+ packed desktop surface: `apps` selects the app and `computer` observes and
	// acts on it through single-use views. The legacy tools above stay for older drivers and
	// `cua-driver mcp --legacy-mcp`.
	apps: true,
	computer: true,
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

// MCP tools are named `<server>_<tool>`. The generic packed names (`apps`, `computer`) and the
// generic keys (`select`, `launch`, `stop`) must not let another MCP server move or hide the
// halo, so a prefixed name only counts when its prefix belongs to cua: the exact name, or a
// prefix containing "cua" (case-insensitive).
function named(name, toolName) {
	if (typeof name !== "string") {
		return false;
	}
	if (name === toolName) {
		return true;
	}
	if (name.length <= toolName.length + 1 || !name.endsWith("_" + toolName)) {
		return false;
	}
	const prefix = name.slice(0, name.length - toolName.length - 1);
	return prefix.toLowerCase().includes("cua");
}

function tool(name) {
	// Longest suffix first, so `double_click` is not read as `click`.
	const candidates = Object.keys(WINDOW_TOOLS).sort((a, b) => b.length - a.length);
	for (const candidate of candidates) {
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
function fromArgs(args, toolName) {
	if (!isTable(args)) {
		return undefined;
	}
	// Packed-surface keys only count for the tool that defines them: `select`/`launch` are
	// `apps` keys and a numeric `window` is a `computer` key. When the caller does not say
	// which tool this is (undefined), keep the historical direct-call behaviour.
	const canonical = toolName === undefined ? undefined : (tool(toolName) ?? toolName);
	const appsKeys = canonical === undefined || canonical === "apps";
	const computerKeys = canonical === undefined || canonical === "computer";
	const selected = appsKeys ? M.numberish(args.select) : 0;
	const hwnd = M.numberish(orElse(args.window_id, args.windowId)) ||
		(computerKeys && typeof args.window === "number" ? M.numberish(args.window) : 0);
	const pid = M.numberish(args.pid) || (selected > 0 ? selected : 0);
	let app = typeof args.app === "string" ? args.app : "";
	if (appsKeys && app === "" && typeof args.launch === "string") {
		app = args.launch;
	}
	const target = {
		hwnd: hwnd,
		pid: pid,
		app: app,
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
				let stepTool = typeof step.tool === "string" ? (tool(step.tool) ?? step.tool) : undefined;
				if (stepTool === undefined) {
					for (const key of Object.keys(step)) {
						stepTool = tool(key) ?? (WINDOW_TOOLS[key] === true ? key : undefined);
						if (stepTool) {
							break;
						}
					}
				}
				let target = M.fromArgs(step.args, stepTool) ?? M.fromArgs(step, stepTool);
				if (!target) {
					for (const value of Object.values(step)) {
						if (isTable(value)) {
							target = M.fromArgs(value, stepTool);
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
	return found ?? M.fromArgs(args, "run_steps");
}

// cua-driver 0.77 packed `computer` results name their window in text instead of a window_id
// field: "Current view 1 · window 3344852." and the next lines open with `- Window "Title"`. The
// window list before it is `Windows in authorized app: {"3344852":{"bounds":{...},"title":...}}`.
const VIEW = /Current view\s+(\d+)\s*[^\d\n]{0,8}?\bwindow\s*[:#=]?\s*(0x)?([0-9a-f]+)/gi;
const VIEW_TITLE = /\n[ \t]*- Window "([^"\n]*)"/g;

function hasCurrentView(text) {
	return /current view/i.test(text);
}

function fromView(text) {
	if (typeof text !== "string" || text.length > 2000000 || !hasCurrentView(text)) {
		return undefined;
	}
	VIEW.lastIndex = 0;
	let view = undefined;
	let match;
	while ((match = VIEW.exec(text)) !== null) {
		view = match; // the last view named wins when a result repeats an older tree
		if (match[0].length === 0) {
			VIEW.lastIndex = VIEW.lastIndex + 1;
		}
	}
	if (!view) {
		return undefined;
	}
	const hwnd = view[2] ? Number.parseInt(view[3], 16) : Number.parseInt(view[3], 10);
	if (!Number.isFinite(hwnd) || hwnd <= 0) {
		return undefined;
	}
	// The title belongs to the first Window line after this view, which may itself be empty
	// (a root window with no title); never reach past it into a child window's line.
	VIEW_TITLE.lastIndex = view.index;
	const title = VIEW_TITLE.exec(text);
	return { hwnd: Math.floor(hwnd), pid: 0, app: "", window: title ? title[1] : "" };
}

// The end (exclusive) of the balanced {...} starting at `start`, ignoring braces inside strings.
function balancedObjectEnd(text, start) {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === "\"") {
				inString = false;
			}
			continue;
		}
		if (ch === "\"") {
			inString = true;
		} else if (ch === "{") {
			depth = depth + 1;
		} else if (ch === "}") {
			depth = depth - 1;
			if (depth === 0) {
				return i + 1;
			}
		}
	}
	return -1;
}

function fromAuthorized(text, preferredHwnd) {
	if (typeof text !== "string" || text.length > 2000000 || !text.includes("Windows in authorized app:")) {
		return undefined;
	}
	const at = text.indexOf("Windows in authorized app:");
	const start = text.indexOf("{", at);
	if (start < 0) {
		return undefined;
	}
	const end = balancedObjectEnd(text, start);
	if (end < 0) {
		return undefined;
	}
	try {
		const windows = JSON.parse(text.slice(start, end));
		if (!isTable(windows)) {
			return undefined;
		}
		const preferred = (preferredHwnd ?? 0) > 0 ? String(Math.floor(preferredHwnd)) : "";
		const keys = Object.keys(windows);
		const ordered = preferred && Object.prototype.hasOwnProperty.call(windows, preferred)
			? [preferred].concat(keys.filter((key) => key !== preferred)) : keys;
		for (const key of ordered) {
			const hwnd = tonumber(key) ?? 0;
			const win = windows[key];
			if (hwnd > 0 && isTable(win)) {
				return { hwnd: hwnd, pid: 0, app: "", window: typeof win.title === "string" ? win.title : "" };
			}
		}
	} catch (e) {
		// Not a clean JSON block: the Current view line still names the window.
	}
	return undefined;
}

function fromText(text) {
	if (typeof text !== "string" || text.length > 2000000) {
		return undefined;
	}
	if (!/window/i.test(text)) {
		return undefined;
	}
	if (text.includes("window_id")) {
		const hwnd = /"?window_id"?\s*[:=]\s*(\d+)/.exec(text);
		if (hwnd) {
			const pid = /"?pid"?\s*[:=]\s*(\d+)/.exec(text);
			return {
				hwnd: tonumber(hwnd[1]) ?? 0,
				pid: (pid ? tonumber(pid[1]) : undefined) ?? 0,
				app: "",
				window: "",
			};
		}
	}
	const view = fromView(text);
	if (view) {
		return view;
	}
	// A view the agent named but we could not parse must not silently fall back to some
	// other window from the authorized list.
	if (hasCurrentView(text)) {
		return undefined;
	}
	return fromAuthorized(text);
}

// The last view in a result wins over the window list that precedes it, even when the app has
// more than one top-level window. Image payloads are never scanned for view text.
function findView(node, depth) {
	const level = depth ?? 0;
	if (level > 6) {
		return undefined;
	}
	if (typeof node === "string") {
		return hasCurrentView(node) ? fromView(node) : undefined;
	}
	if (!isTable(node) || node.type === "image") {
		return undefined;
	}
	let found = undefined;
	for (const entry of Object.entries(node)) {
		if (entry[0] === "data") {
			continue;
		}
		const view = findView(entry[1], level + 1);
		if (view) {
			found = view;
		}
	}
	return found;
}

function structuredTarget(node, depth) {
	const level = depth ?? 0;
	if (level > 6 || !isTable(node) || node.type === "image") {
		return undefined;
	}
	const hwnd = M.numberish(orElse(node.window_id, node.windowId));
	if (hwnd > 0) {
		return { hwnd: hwnd, pid: M.numberish(node.pid), app: "", window: "" };
	}
	for (const entry of Object.entries(node)) {
		if (entry[0] === "data" && typeof entry[1] === "string") {
			continue;
		}
		const found = structuredTarget(entry[1], level + 1);
		if (found) {
			return found;
		}
	}
	return undefined;
}

function findTextTarget(node, depth) {
	const level = depth ?? 0;
	if (level > 6) {
		return undefined;
	}
	if (typeof node === "string") {
		return fromText(node);
	}
	if (!isTable(node) || node.type === "image") {
		return undefined;
	}
	for (const entry of Object.entries(node)) {
		if (entry[0] === "data") {
			continue;
		}
		const found = findTextTarget(entry[1], level + 1);
		if (found) {
			return found;
		}
	}
	return undefined;
}

// A tool that named only an app or a pid has its exact window in the result: look for it there.
// Structured window_id fields win, then the (last) Current view text, then any other text form.
function result(node) {
	return structuredTarget(node, 0) ?? findView(node, 0) ?? findTextTarget(node, 0);
}

// Code mode: current Rune runs MCP tools through one `execute` tool whose `code` calls
// `tools["cua-driver"].click({ ... })`. Read the calls out of the source: which window tools it
// runs, whether it ends the session, and the last window named by a literal argument. Arguments
// built from variables are not visible here; the completed result still names the window.
const CALL = /\btools(?:\[\s*["'`]([^"'`]+)["'`]\s*\]|\.([A-Za-z_$][\w$-]*))\s*(?:\[\s*["'`]([A-Za-z_]+)["'`]\s*\]|\.([A-Za-z_]+))\s*\(/g;

// The text between the '(' of a call at `open` and its balanced ')', skipping over string
// literals and template literals so a ')' inside one does not close the call early.
function argsTextOf(code, open) {
	let depth = 0;
	let quote = "";
	let escaped = false;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (quote !== "") {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === quote) {
				quote = "";
			}
			continue;
		}
		if (ch === "\"" || ch === "'" || ch === "`") {
			quote = ch;
		} else if (ch === "(") {
			depth = depth + 1;
		} else if (ch === ")") {
			depth = depth - 1;
			if (depth === 0) {
				return code.slice(open + 1, i);
			}
		}
	}
	return code.slice(open + 1);
}

// The same text with every string literal blanked out, so `stop: true` appearing inside a
// quoted value is not mistaken for the argument.
function withoutStrings(text) {
	let out = "";
	let quote = "";
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote !== "") {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === quote) {
				quote = "";
				out = out + "\"\"";
			}
			continue;
		}
		if (ch === "\"" || ch === "'" || ch === "`") {
			quote = ch;
		} else {
			out = out + ch;
		}
	}
	return out;
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fromCode(code) {
	if (typeof code !== "string" || code.length > 200000) {
		return undefined;
	}
	// Collect every relevant call in source order: the direct tools[...].name(...) calls and
	// calls through a simple destructured alias, `const c = tools[...].computer; c({...})`.
	const events = [];
	CALL.lastIndex = 0;
	let match;
	while ((match = CALL.exec(code)) !== null) {
		const serverName = match[1] ?? match[2] ?? "";
		const name = match[3] ?? match[4];
		events.push({ index: match.index, serverName: serverName, name: name, args: argsTextOf(code, match.index + match[0].length - 1) });
	}
	const ALIAS = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*tools(?:\[\s*["'`]([^"'`]+)["'`]\s*\]|\.([A-Za-z_$][\w$-]*))\s*(?:\[\s*["'`]([A-Za-z_]+)["'`]\s*\]|\.([A-Za-z_]+))/g;
	let alias;
	while ((alias = ALIAS.exec(code)) !== null) {
		if (code[ALIAS.lastIndex] === "(") {
			continue; // that was a call whose result is assigned, not an alias
		}
		const varName = alias[1];
		const serverName = alias[2] ?? alias[3] ?? "";
		const name = alias[4] ?? alias[5];
		const callRe = new RegExp("\\b" + escapeRegExp(varName) + "\\s*\\(", "g");
		let callMatch;
		while ((callMatch = callRe.exec(code)) !== null) {
			if (callMatch.index === alias.index) {
				continue;
			}
			events.push({ index: callMatch.index, serverName: serverName, name: name, args: argsTextOf(code, callMatch.index + callMatch[0].length - 1) });
		}
	}
	events.sort((a, b) => a.index - b.index);

	let found = undefined;
	let hide = false;
	let hwnd = 0;
	let pid = 0;
	let app = "";
	for (const event of events) {
		const name = event.name;
		// The packed generic names only count on the cua server, never on another MCP server.
		if ((name === "apps" || name === "computer") && event.serverName !== "" &&
			!event.serverName.toLowerCase().includes("cua")) {
			continue;
		}
		const stopHere = name === "computer" && /\bstop\s*:\s*true\b/.test(withoutStrings(event.args));
		if (name === "end_session" || name === "kill_app") {
			hide = true;
		} else if (stopHere) {
			// computer({stop:true}) clears the packed surface selection, like end_session.
			hide = true;
			found = undefined;
		} else if (WINDOW_TOOLS[name] === true) {
			found = name;
			hide = false; // a later window tool (a non-stop computer included) cancels the hide
		} else {
			continue;
		}
		// Literal targets come from this call's own arguments, searched in source order.
		for (const m of event.args.matchAll(/["']?window_?[iI]d["']?\s*:\s*(\d+)/g)) {
			hwnd = Number(m[1]);
		}
		// Packed surface literals: computer({window: 3344852}).
		if (name === "computer") {
			for (const m of event.args.matchAll(/["']?window["']?\s*:\s*(\d+)/g)) {
				hwnd = Number(m[1]);
			}
		}
		for (const m of event.args.matchAll(/["']?pid["']?\s*:\s*(\d+)/g)) {
			pid = Number(m[1]);
		}
		if (name === "apps") {
			for (const m of event.args.matchAll(/["']?select["']?\s*:\s*(\d+)/g)) {
				pid = Number(m[1]);
			}
		}
		const appMatch = /["']?app["']?\s*:\s*["']([^"'\n]{1,120})["']/.exec(event.args);
		if (appMatch) {
			app = appMatch[1];
		} else if (name === "apps") {
			const launched = /["']?launch["']?\s*:\s*["']([^"'\n]{1,120})["']/.exec(event.args);
			if (launched) {
				app = launched[1];
			}
		}
	}
	if (!found && !hide) {
		return undefined;
	}
	const target = hwnd > 0 || pid > 0 || app !== ""
		? { hwnd: hwnd, pid: pid, app: app, window: "" }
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
M.fromView = fromView;
M.fromAuthorized = fromAuthorized;
M.result = result;
M.fromCode = fromCode;

module.exports = M;
