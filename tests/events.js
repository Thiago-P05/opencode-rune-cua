// Run with node tests/events.js. No host, desktop, or real processes.
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const lines = [];
const exits = [];
let emit, running = true;
const handlers = {};
const signal = { Connect() {}, Fire() {} };
const services = {
	App: { PluginDataDir: () => "." },
	Store: { Value: () => ({ Get: () => ({}), Changed: signal }) },
	I18n: { T: key => key },
	Server: { OnEvent: type => ({ Connect: fn => { handlers[type] = fn; } }) },
	Process: { Spawn: () => {
		running = true;
		return { Running: () => running, Write: s => lines.push(s.trimEnd()),
			Exited: { Connect: fn => exits.push(fn) } };
	} },
};
const context = {
	GetService: name => services[name], CreateSignal: () => signal, Disposing: signal,
	AddSetting() {}, AddCommand() {},
};
vm.runInNewContext(fs.readFileSync(require.resolve("../init"), "utf8"), {
	module: {}, require: name => name === "./targets" ? require("../targets") : { defineWindow: fn => fn(context) },
});
emit = part => handlers["message.part.updated"]({ data: { part } });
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
assert.deepEqual(lines.slice(3), ["T\t22\t2", "A", "H"]);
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
console.log("Halo event checks passed");
