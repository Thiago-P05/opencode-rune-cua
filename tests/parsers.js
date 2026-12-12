// Target parsers, checked with plain Node:  node tests/parsers.js
// They are pure functions, so this needs no host, no window and no cua-driver.

const Targets = require("../targets");

let checks = 0;
let failures = 0;

function check(name, ok) {
	checks = checks + 1;
	if (!ok) {
		failures = failures + 1;
		console.log("not ok: " + name);
	}
}

// hwnd|pid|app|window, so one string compares a whole target.
function target(value) {
	if (typeof value !== "object" || value === null) {
		return "nil";
	}
	return [String(value.hwnd), String(value.pid), value.app, value.window].join("|");
}

check("window_id and pid", target(Targets.fromArgs({ window_id: 42, pid: 7 })) === "42|7||");
check("app and window", target(Targets.fromArgs({ app: "Notepad", window: "Untitled" })) === "0|0|Notepad|Untitled");
check("camelCase windowId", target(Targets.fromArgs({ windowId: 9 })) === "9|0||");
check("numeric strings", target(Targets.fromArgs({ window_id: "12", pid: "3" })) === "12|3||");
check("unrelated call has no target", Targets.fromArgs({ x: 1, y: 2 }) === undefined);
check("no arguments", Targets.fromArgs(undefined) === undefined);
check("arguments that are not a table", Targets.fromArgs("nope") === undefined);
check("floats floor", target(Targets.fromArgs({ window_id: 5.9 })) === "5|0||");

// run_steps: the last step that names a window wins.
const steps = Targets.fromRunSteps({
	steps: [
		{ tool: "click", args: { window_id: 1 } },
		{ tool: "type_text", args: { window_id: 2, pid: 20 } },
		{ tool: "click", args: { x: 5, y: 5 } },
	],
});
check("run_steps keeps the last target", target(steps) === "2|20||");
check("run_steps falls back to the batch args", target(Targets.fromRunSteps({ steps: [], window_id: 8 })) === "8|0||");

check("tool name alone", Targets.tool("click") === "click");
check("tool name with a server prefix", Targets.tool("cua-driver_get_window_state") === "get_window_state");
check("server prefix with a dash", Targets.tool("cua_get_window_state") === "get_window_state");
check("no false suffix", Targets.tool("myclick") === undefined);
check("unrelated tool", Targets.tool("read_file") === undefined);

check("named with suffix", Targets.named("cua-driver_end_session", "end_session"));
check("named without an underscore", !Targets.named("end_session2", "end_session"));

// Code mode: tools run through one `execute` tool whose code calls tools["server"].name({...}).
const code1 = 'const r = await tools["cua-driver"].run_steps({pid:31388, window_id:7736354, steps:[]}); return r;';
check("code: window tool and literal target", Targets.fromCode(code1).tool === "run_steps" && target(Targets.fromCode(code1).target) === "7736354|31388||");
check("code: dot access", Targets.fromCode("await tools.cua.click({window_id: 5, pid: 2, x: 1, y: 1})").tool === "click");
check("code: end_session hides", Targets.fromCode('await tools["cua-driver"].end_session({})').hide === true);
check("code: a later window tool cancels an earlier hide", Targets.fromCode('await tools.c.end_session({}); await tools.c.click({window_id: 3})').hide === false);
check("code: non-window tools are ignored", Targets.fromCode('await search({query:"x"}); await tools["cua-driver"].get_guide({topic:"a"})') === undefined);
check("code: variables give no literal target", Targets.fromCode('await tools.c.click({window_id: id})').target === undefined);
check("code: not a string", Targets.fromCode(undefined) === undefined);

const text = '{"window": {"window_id": 4242, "pid": 77, "title": "Untitled - Notepad"}}';
check("window_id in a JSON result", target(Targets.fromText(text)) === "4242|77||");
check("window_id with an equals sign", target(Targets.fromText("window_id=5 pid=6")) === "5|6||");
check("text without a window", Targets.fromText("all good") === undefined);

const nested = { content: [{ type: "text", text: text }] };
check("window_id nested in the result", target(Targets.result(nested)) === "4242|77||");
check("result that is not there", Targets.result({ content: [] }) === undefined);
check(
	"result depth is bounded",
	Targets.result({ a: { b: { c: { d: { e: { f: { g: { window_id: 1 } } } } } } } }) === undefined
);

check("control characters are stripped", Targets.clean("Notepad\t-\nUntitled") === "Notepad - Untitled");
check("empty stays empty", Targets.clean("") === "");

console.log(`${checks} checks, ${failures} failed`);
if (failures > 0) {
	throw new Error(`${failures} check(s) failed`);
}
