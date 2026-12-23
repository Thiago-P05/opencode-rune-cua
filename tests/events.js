// Run with node tests/events.js. No host, desktop, or real processes.
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const lines = [];
const exits = [];
const owners = [];
const slots = {};
const settings = {};
const menus = [];
let titlebar;
const commands = {};
const dataFiles = new Map();
let storeState = {};
let emit, running = true;
let spawnThrows = false;
const handlers = {};
const signal = { Connect() {}, Fire() {}, Version: () => 0 };
const services = {
	App: {
		PluginDataDir: () => ".",
		ReadDataFileAsync: async rel => dataFiles.has(rel) ? dataFiles.get(rel) : null,
		WriteDataFileAsync: async (rel, content) => { dataFiles.set(rel, content); return { ok: true }; },
	},
	Store: { Value: () => ({
		Get: () => storeState,
		Set: value => { storeState = value; },
		Changed: signal, Version: () => 0,
	}) },
	I18n: { T: key => key },
	Sessions: { SetOwner: (sessionId, spec) => { owners.push([sessionId, spec]); } },
	Server: { OnEvent: type => ({ Connect: fn => { handlers[type] = fn; } }) },
	Process: { Spawn: () => {
		if (spawnThrows) {
			spawnThrows = false;
			throw new Error("spawn boom");
		}
		running = true;
		return { Running: () => running, Write: s => lines.push(s.trimEnd()),
			Exited: { Connect: fn => exits.push(fn) } };
	} },
};
let page = null;
let controls = {};
// The control of one row of the settings page, from a fresh render.
const control = id => {
	controls = {};
	page.render({});
	return controls[id].props;
};
const context = {
	GetService: name => services[name], CreateSignal: () => signal, Disposing: signal,
	AddSetting: spec => { settings[spec.id] = spec; },
	AddSettingsPage: spec => { page = spec; },
	AddCommand: spec => { commands[spec.id] = spec; },
	AddSlot: spec => { slots[spec.at] = spec; },
	AddMenuItem: spec => { menus.push(spec); },
	AddTitlebarItem: spec => { titlebar = spec; },
};
const ui = {
	row: (props, children) => ({ type: "row", props, children }),
	badge: props => ({ type: "badge", props }),
	button: props => ({ type: "button", props }),
	icon: (name, props) => ({ type: "icon", name, props }),
	iconButton: props => ({ type: "iconButton", props }),
	text: (content, props) => ({ type: "text", content, props }),
	switch: props => ({ type: "switch", props }),
	select: props => ({ type: "select", props }),
	col: (props, children) => ({ type: "col", props, children }),
	settingsList: (props, children) => ({ type: "settingsList", props, children }),
	settingsRow: (props, child) => {
		controls[props.id] = child;
		return { type: "settingsRow", props, child };
	},
};
vm.runInNewContext(fs.readFileSync(require.resolve("../init"), "utf8"), {
	module: {}, require: name => {
		if (name === "./targets") return require("../targets");
		if (name === "./overlay") return require("../overlay");
		if (name === "@opencode/ui") return ui;
		return { defineWindow: fn => fn(context) };
	},
});
emit = (part, sessionID) => handlers["message.part.updated"]({ data: sessionID ? { sessionID, part } : { part } });
function event(id, status, input, output, tool = "cua_click") {
	emit({ type: "tool", id, tool, state: { status, input, output } });
}
event("a", "running", { pid: 1 });
event("b", "running", { pid: 2 });
event("a", "completed", { pid: 1 }, "window_id=11");
event("b", "completed", { pid: 2 }, "window_id=22");
event("b", "completed", { pid: 2 }, "window_id=22");
assert.deepEqual(lines, ["T\t0\t1", "T\t0\t2", "T\t22\t2"]);
running = false;
event("c", "running", { pid: 2, window_id: 22 });
exits[0]({});
event("d", "running", { pid: 2, window_id: 22 });
event("e", "completed", {}, "", "cua_end_session");
event("d", "completed", { pid: 2, window_id: 22 });
assert.deepEqual(lines.slice(3), ["T\t22\t2", "T\t22\t2", "H"]);
// Code mode: the same calls arrive as one `execute` tool whose input is source code.
lines.length = 0;
running = true;
emit({ type: "tool", id: "x1", name: "execute", state: { status: "running",
	input: { code: 'await tools["cua-driver"].click({pid: 9, window_id: 99, x: 1, y: 1})' } } });
emit({ type: "tool", id: "x2", name: "execute", state: { status: "running",
	input: { code: 'await search({query: "click"})' } } });
emit({ type: "tool", id: "x3", name: "execute", state: { status: "completed",
	input: { code: 'await tools["cua-driver"].end_session({})' } } });
assert.deepEqual(lines, ["T\t99\t9", "H"]);
// v2 events: name, input and result arrive separately, keyed by the call id.
lines.length = 0;
running = true;
const v2 = (type, data) => handlers[type]({ data });
v2("session.tool.input.started", { id: "v1", name: "execute" });
v2("session.tool.called", { id: "v1", input: { code: 'await tools["cua-driver"].click({pid: 4, window_id: 44})' } });
v2("session.tool.success", { id: "v1", content: [{ type: "text", text: "ok" }] });
v2("session.tool.called", { id: "v2", input: { code: 'await tools["cua-driver"].end_session({})' } });
assert.deepEqual(lines, ["T\t44\t4", "H"]);
// Legacy parts: an input sent as a JSON string is read like the table shape.
lines.length = 0;
running = true;
emit({ type: "tool", id: "s1", tool: "cua_click", state: { status: "running", input: JSON.stringify({ pid: 3, window_id: 33 }) } });
assert.deepEqual(lines, ["T\t33\t3"]);
// v2 events: JSON string input and a nested payload are read too.
lines.length = 0;
running = true;
v2("session.tool.input.started", { id: "v3", name: "execute" });
v2("session.tool.called", { id: "v3", input: JSON.stringify({ code: 'await tools["cua-driver"].click({pid: 5, window_id: 55})' }) });
v2("session.tool.success", { id: "v3", content: [{ type: "text", text: "ok" }] });
assert.deepEqual(lines, ["T\t55\t5"]);
// v2 events: the same call id in another session is a different call, not a late event of the first.
lines.length = 0;
running = true;
const nested = (type, fields) => handlers[type]({ serverId: "local", data: { sessionID: "outer", id: "outer", data: { sessionID: "s1", id: "v5", ...fields } } });
nested("session.tool.input.started", { name: "execute" });
nested("session.tool.called", { input: { code: 'await tools["cua-driver"].click({pid: 7, window_id: 77})' } });
assert.deepEqual(lines, ["T\t77\t7"]);
lines.length = 0;
handlers["session.tool.success"]({ serverId: "local", data: { data: { sessionID: "s2", id: "v5", content: [{ type: "text", text: "window_id=88 pid=8" }] } } });
assert.deepEqual(lines, []);
// The first session's result still closes its own call: it already showed that window, so nothing new is drawn.
handlers["session.tool.success"]({ serverId: "local", data: { data: { sessionID: "s1", id: "v5", content: [{ type: "text", text: "window_id=99 pid=9" }] } } });
assert.deepEqual(lines, []);
// cua-driver 0.77 packed surface: apps selects the app, computer observes/acts and its result names the window.
lines.length = 0;
running = true;
emit({ type: "tool", id: "p1", tool: "cua-driver_apps", state: { status: "running", input: { select: 21080 } } });
emit({ type: "tool", id: "p1", tool: "cua-driver_apps", state: { status: "completed", input: { select: 21080 }, output: "Selected opencode-desktop.exe (pid 21080). Observe it with computer({})." } });
assert.deepEqual(lines, ["T\t0\t21080"]);
emit({ type: "tool", id: "p2", tool: "cua-driver_computer", state: { status: "running", input: { view: 1, actions: [{ click: { row: 2 } }] } } });
assert.deepEqual(lines.slice(1), ["A"]);
emit({ type: "tool", id: "p2", tool: "cua-driver_computer", state: { status: "completed", input: { view: 1, actions: [{ click: { row: 2 } }] }, output: [{ type: "text", text: "Current view 2 · window 3344852. ok\n- Window \"OpenCode Dev\"" }, { type: "image", mimeType: "image/png", data: "AAAA" }] } });
assert.deepEqual(lines.slice(2), ["T\t3344852\t0\t\tOpenCode Dev"]);
emit({ type: "tool", id: "p3", tool: "cua-driver_computer", state: { status: "running", input: { stop: true } } });
assert.deepEqual(lines.slice(3), ["H"]);
// Packed surface on the v2 event stream and through one `execute` tool's source code.
lines.length = 0;
running = true;
v2("session.tool.input.started", { id: "pv1", name: "cua-driver_computer" });
v2("session.tool.called", { id: "pv1", input: { view: 1, actions: [] } });
v2("session.tool.success", { id: "pv1", content: [{ type: "text", text: "Current view 1 · window 555. ok\n- Window \"Notepad\"" }] });
assert.deepEqual(lines, ["T\t555\t0\t\tNotepad"]);
lines.length = 0;
running = true;
emit({ type: "tool", id: "px", name: "execute", state: { status: "completed", input: { code: 'return await tools["cua-driver"].computer({view: 1, actions: [{click:{row:2}}]});' }, output: 'Current view 3 · window 777. ok\n- Window "Packed"' } });
assert.deepEqual(lines, ["T\t777\t0\t\tPacked"]);
lines.length = 0;
running = true;
emit({ type: "tool", id: "py", name: "execute", state: { status: "completed", input: { code: 'return await tools["cua-driver"].computer({stop: true});' } } });
assert.deepEqual(lines, ["H"]);
// The same call id in two sessions: session B's stop must hide, not be read as A's call.
lines.length = 0;
running = true;
v2("session.tool.input.started", { id: "v6", sessionID: "sA", name: "cua_click" });
v2("session.tool.called", { id: "v6", sessionID: "sA", input: { pid: 7, window_id: 77 } });
v2("session.tool.input.started", { id: "v6", sessionID: "sB", name: "cua-driver_computer" });
v2("session.tool.called", { id: "v6", sessionID: "sB", input: { stop: true } });
assert.deepEqual(lines, ["T\t77\t7", "H"]);
v2("session.tool.success", { id: "v6", sessionID: "sA", content: [{ type: "text", text: "window_id=99 pid=9" }] });
assert.deepEqual(lines, ["T\t77\t7", "H"]);
// A stop whose input only arrives at completion hides instead of showing the result's window.
lines.length = 0;
running = true;
emit({ type: "tool", id: "late-apps", tool: "cua-driver_apps", state: { status: "running", input: { select: 21080 } } });
emit({ type: "tool", id: "late-pc", tool: "cua-driver_computer", state: { status: "running", input: {} } });
emit({ type: "tool", id: "late-pc", tool: "cua-driver_computer", state: { status: "completed", input: { stop: true }, output: 'Current view 9 · window 999.\n- Window "Nope"' } });
assert.deepEqual(lines, ["T\t0\t21080", "A", "H"]);
// An error on the call the halo follows hides it at once, on both event generations.
lines.length = 0;
running = true;
event("err1", "running", { pid: 4, window_id: 44 });
event("err1", "error", { pid: 4, window_id: 44 });
event("err1", "completed", { pid: 4, window_id: 44 }, "window_id=55");
assert.deepEqual(lines, ["T\t44\t4", "H"]);
lines.length = 0;
running = true;
v2("session.tool.input.started", { id: "errv", sessionID: "sE", name: "cua_click" });
v2("session.tool.called", { id: "errv", sessionID: "sE", input: { pid: 5, window_id: 55 } });
v2("session.tool.failed", { id: "errv", sessionID: "sE" });
assert.deepEqual(lines, ["T\t55\t5", "H"]);
// Session end hides; an idle session hides only when it ended in error.
lines.length = 0;
running = true;
const inSession = (id, input, sessionID) =>
	emit({ type: "tool", id, tool: "cua_click", state: { status: "running", input } }, sessionID);
inSession("sd1", { pid: 6, window_id: 66 }, "sD");
// Someone else's session changes nothing.
handlers["session.deleted"]({ data: {} });
handlers["session.deleted"]({ data: { sessionID: "other" } });
handlers["session.deleted"]({ serverId: "elsewhere", data: { sessionID: "sD" } });
assert.deepEqual(lines, ["T\t66\t6"]);
handlers["session.deleted"]({ data: { sessionID: "sD" } });
assert.deepEqual(lines, ["T\t66\t6", "H"]);
lines.length = 0;
running = true;
inSession("sd2", { pid: 6, window_id: 66 }, "sD");
handlers["session.idle"]({ data: { sessionID: "sD" } });
handlers["session.idle"]({ data: { sessionID: "other", error: "boom" } });
assert.deepEqual(lines, ["T\t66\t6"]);
handlers["session.idle"]({ data: { sessionID: "sD", error: "boom" } });
assert.deepEqual(lines, ["T\t66\t6", "H"]);
// Another MCP server's packed tools move nothing; a nameless v2 stop still counts.
lines.length = 0;
running = true;
event("srv1", "running", { pid: 8, window_id: 88 });
lines.length = 0;
emit({ type: "tool", id: "srv2", tool: "foo_computer", state: { status: "running", input: { stop: true } } });
emit({ type: "tool", id: "srv3", tool: "foo_apps", state: { status: "running", input: { select: 1 } } });
assert.deepEqual(lines, []);
emit({ type: "tool", id: "srv4", tool: "cua-driver_computer", state: { status: "running", input: { view: 1 } } });
assert.deepEqual(lines, ["A"]);
lines.length = 0;
v2("session.tool.called", { id: "late-stop", sessionID: "sLate", input: { stop: true } });
assert.deepEqual(lines, ["H"]);
// A restarted overlay is handed the current target again before the "A"; a throwing Spawn is
// caught and the next activity retries.
lines.length = 0;
running = true;
emit({ type: "tool", id: "rs1", tool: "cua-driver_apps", state: { status: "running", input: { select: 21080 } } });
lines.length = 0;
running = false;
exits[exits.length - 1]({});
emit({ type: "tool", id: "rs2", tool: "cua-driver_computer", state: { status: "running", input: { view: 1, actions: [] } } });
assert.deepEqual(lines, ["T\t0\t21080", "A"]);
lines.length = 0;
running = false;
exits[exits.length - 1]({});
spawnThrows = true;
emit({ type: "tool", id: "rs3", tool: "cua-driver_computer", state: { status: "running", input: { view: 1 } } });
assert.deepEqual(lines, []);
emit({ type: "tool", id: "rs4", tool: "cua-driver_computer", state: { status: "running", input: { view: 1 } } });
assert.deepEqual(lines, ["T\t0\t21080", "A"]);
// Contract 1.22 UI: composer toolbar chip/Stop, titlebar state, composer "+" menu, owner badge.
(async () => {
	// The titlebar pill is hidden by default when idle, shown while the halo drives an app,
	// and shown in every state once "Status in the title bar" is set to Always.
	assert.equal(control("titlebar").value, "active");
	assert.ok(control("composer"));
	emit({ type: "tool", id: "tb-hide", tool: "cua_end_session", state: { status: "running", input: {} } });
	assert.equal(titlebar.show(), null);
	control("titlebar").onChange({ value: "always" });
	assert.equal(storeState.titlebar, "always");
	assert.equal(titlebar.show().label, "titlebar.idle");
	control("titlebar").onChange({ value: "active" });
	assert.equal(storeState.titlebar, "active");
	assert.equal(titlebar.show(), null);
	owners.length = 0;
	lines.length = 0;
	running = true;
	emit({ type: "tool", id: "ui1", tool: "cua_click", state: { status: "running", input: { pid: 6, window_id: 66 } } }, "sess-ui");
	assert.equal(JSON.stringify(owners), JSON.stringify([["sess-ui", { badge: "cua" }]]));
	assert.ok(slots["composer.toolbar"]);
	assert.equal(slots["composer.toolbar"].at, "composer.toolbar");
	const node = slots["composer.toolbar"].render({}, { compact: false });
	assert.equal(node.type, "row");
	assert.equal(node.children[0].type, "badge");
	assert.equal(node.children[0].props.text, "composer.using");
	assert.equal(node.children[1].type, "button");
	assert.equal(node.children[1].props.text, "composer.stop");
	assert.equal(node.children[1].props.variant, "danger");
	const compactNode = slots["composer.toolbar"].render({}, { compact: true });
	assert.equal(compactNode.children[0].props.text, "");
	assert.equal(compactNode.children[0].props.label, "composer.using");
	dataFiles.set("control.txt", "PAUSE\t111\n");
	lines.length = 0;
	await node.children[1].props.onPress();
	assert.deepEqual(lines, ["H"]);
	assert.match(dataFiles.get("control.txt"), /^PAUSE\t111\nSTOP\t\d+\n$/);
	assert.equal(JSON.stringify(owners), JSON.stringify([["sess-ui", { badge: "cua" }], ["sess-ui", null]]));
	assert.equal(slots["composer.toolbar"].render({}, { compact: false }), null);
	// The owner badge follows the active session and is cleared when that session ends.
	owners.length = 0;
	lines.length = 0;
	running = true;
	v2("session.tool.input.started", { id: "own1", sessionID: "sA2", name: "cua_click" });
	v2("session.tool.called", { id: "own1", sessionID: "sA2", input: { pid: 7, window_id: 77 } });
	assert.equal(JSON.stringify(owners), JSON.stringify([["sA2", { badge: "cua" }]]));
	v2("session.tool.input.started", { id: "own2", sessionID: "sB2", name: "cua_click" });
	v2("session.tool.called", { id: "own2", sessionID: "sB2", input: { pid: 8, window_id: 88 } });
	assert.equal(JSON.stringify(owners), JSON.stringify([["sA2", { badge: "cua" }], ["sA2", null], ["sB2", { badge: "cua" }]]));
	handlers["session.deleted"]({ data: { info: { id: "sB2" } } });
	assert.deepEqual(owners.slice(3), [["sB2", null]]);
	owners.length = 0;
	lines.length = 0;
	running = true;
	emit({ type: "tool", id: "lo1", tool: "cua_click", state: { status: "running", input: { pid: 9, window_id: 99 } } }, "legacyS");
	assert.equal(JSON.stringify(owners), JSON.stringify([["legacyS", { badge: "cua" }]]));
	// Titlebar pill shows the global state and toggles; the composer.add menu reuses the toggle.
	// While the halo is active it stays visible even with the setting off.
	assert.ok(titlebar);
	assert.equal(titlebar.id, "cua-halo-titlebar");
	assert.equal(titlebar.alwaysInTitlebar, true);
	assert.equal(storeState.titlebar, "active");
	assert.equal(titlebar.show().pressed, true);
	assert.equal(titlebar.show().label, "titlebar.using");
	// A click while it drives an app stops it (like the composer's Stop) instead of turning the halo off.
	const menuById = id => menus.find(spec => spec.menu === "composer.add" && spec.id === id);
	assert.equal(menuById("cua-halo-composer-stop").when(), true);
	await titlebar.run();
	assert.equal(storeState.enabled, true);
	assert.equal(titlebar.show(), null, "hidden again once idle with the setting off");
	assert.equal(menuById("cua-halo-composer-stop").when(), false);
	// The composer "+" menu offers Hide while the halo is on and Show while it is off.
	assert.equal(menuById("cua-halo-composer-toggle").when(), true);
	assert.equal(menuById("cua-halo-composer-show").when(), false);
	menuById("cua-halo-composer-toggle").run();
	assert.equal(storeState.enabled, false);
	assert.equal(menuById("cua-halo-composer-show").when(), true);
	menuById("cua-halo-composer-show").run();
	assert.equal(storeState.enabled, true);
	emit({ type: "tool", id: "lo2", tool: "cua_click", state: { status: "running", input: { pid: 9, window_id: 99 } } }, "legacyS");
	assert.equal(titlebar.show().pressed, true);
	assert.equal(typeof commands["cua-halo-toggle"].run, "function");
	// The composer chip setting hides the slot while active and restores it when turned on.
	const chip = () => control("composer");
	assert.equal(chip().checked, true);
	chip().onChange({ checked: false });
	assert.equal(slots["composer.toolbar"].render({}, { compact: false }), null);
	chip().onChange({ checked: true });
	assert.ok(slots["composer.toolbar"].render({}, { compact: false }));
	emit({ type: "tool", id: "tb-end", tool: "cua_end_session", state: { status: "running", input: {} } });
	assert.equal(titlebar.show(), null);
	control("titlebar").onChange({ value: "always" });
	assert.equal(titlebar.show().label, "titlebar.idle");
	console.log("Halo event checks passed");
})().catch(err => {
	console.error(err);
	process.exitCode = 1;
});
