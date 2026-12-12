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
console.log("Halo event checks passed");
