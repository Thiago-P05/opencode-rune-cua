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

// cua-driver 0.77+ packed desktop surface: apps selects the app, computer observes/acts through
// single-use views, and results name the window as text.
check("packed computer tool", Targets.tool("computer") === "computer");
check("packed apps tool with a server prefix", Targets.tool("cua-driver_apps") === "apps");
check("packed computer tool with a dash prefix", Targets.tool("cua_computer") === "computer");
check("packed apps select is a pid", target(Targets.fromArgs({ select: 21080 })) === "0|21080||");
check("packed apps select as a string", target(Targets.fromArgs({ select: "77" })) === "0|77||");
check("packed apps launch names the app", target(Targets.fromArgs({ launch: "Notepad" })) === "0|0|Notepad|");
check("packed computer window is an hwnd", target(Targets.fromArgs({ window: 3344852 })) === "3344852|0||");
check("packed computer batch has no target", Targets.fromArgs({ view: 1, actions: [{ click: { row: 2 } }] }) === undefined);

const packedView = 'Current view 1 · window 3344852. Check the outcome before claiming success.\n- Window "OpenCode Dev"\n      - Window "Enable plugin "Bots"?" [id=plugin-trust-card]\n      - [1] Button "Not now"';
check("packed view names the window and title", target(Targets.fromText(packedView)) === "3344852|0||OpenCode Dev");
const authorized = 'Windows in authorized app: {"3344852":{"bounds":{"height":1380,"width":3440,"x":0,"y":0},"title":"OpenCode Dev"}}';
check("packed authorized app window list", target(Targets.fromText(authorized)) === "3344852|0||OpenCode Dev");
check("packed image data is not scanned as a window", Targets.fromText("data:image/png;base64," + "window ".repeat(300000)) === undefined);
const packedContent = { content: [
	{ type: "text", text: authorized },
	{ type: "text", text: 'Current view 2 · window 222. ok\n- Window "Second"' },
	{ type: "image", mimeType: "image/png", data: "AAAA" },
] };
check("packed content prefers the current view", target(Targets.result(packedContent)) === "222|0||Second");
check("packed list alone falls back to its first window", target(Targets.result({ content: [{ type: "text", text: authorized }] })) === "3344852|0||OpenCode Dev");
const packedSelectCode = Targets.fromCode('const r = await tools["cua-driver"].apps({select: 21080}); return r;');
check("code: packed apps select literal", packedSelectCode.tool === "apps" && target(packedSelectCode.target) === "0|21080||");
check("code: packed computer is a window tool", Targets.fromCode('await tools["cua-driver"].computer({view: 1, actions: [{click:{row: 2}}]})').tool === "computer");
check("code: packed computer window literal", target(Targets.fromCode('await tools["cua-driver"].computer({window: 3344852})').target) === "3344852|0||");
check("code: packed computer stop hides", Targets.fromCode('await tools["cua-driver"].computer({stop: true})').hide === true);
check("code: packed apps launch names the app", target(Targets.fromCode('await tools["cua-driver"].apps({launch: "Notepad"})').target) === "0|0|Notepad|");

// Packed names and keys belong to their own tool (and to the cua server), never to another
// MCP server's generic apps/computer/select/launch/stop.
check("other server computer is not a window tool", Targets.tool("foo_computer") === undefined);
check("other server apps is not a window tool", Targets.tool("foo_apps") === undefined);
check("other server click is not a window tool", Targets.tool("foo_click") === undefined);
check("other server computer is not named computer", !Targets.named("foo_computer", "computer"));
check("select counts only for apps", target(Targets.fromArgs({ select: 5 }, "apps")) === "0|5||" && Targets.fromArgs({ select: 5 }, "click") === undefined);
check("launch counts only for apps", target(Targets.fromArgs({ launch: "Notepad" }, "apps")) === "0|0|Notepad|" && Targets.fromArgs({ launch: "Notepad" }, "computer") === undefined);
check("numeric window counts only for computer", target(Targets.fromArgs({ window: 99 }, "computer")) === "99|0||" && Targets.fromArgs({ window: 99 }, "click") === undefined);
check("legacy window_id still counts for legacy tools", target(Targets.fromArgs({ window_id: 99 }, "click")) === "99|0||");

// AUTHORIZED is balanced JSON: text (and braces) after it do not corrupt the parse, and the
// entry matching the current view wins over the first listed.
const authorizedTail = 'Windows in authorized app: {"3344852":{"bounds":{"height":1380,"width":3440,"x":0,"y":0},"title":"OpenCode Dev"}}\nObserve it with computer({}).';
check("authorized list followed by more text", target(Targets.fromText(authorizedTail)) === "3344852|0||OpenCode Dev");
const authorizedMulti = 'Windows in authorized app: {"111":{"title":"First"},"222":{"title":"Second"}} trailing }';
check("authorized list takes its first window", target(Targets.fromText(authorizedMulti)) === "111|0||First");
check("authorized list prefers the viewed window", target(Targets.fromAuthorized(authorizedMulti, 222)) === "222|0||Second");
check("authorized title may contain a brace", target(Targets.fromText('Windows in authorized app: {"111":{"title":"a } b"}} rest }')) === "111|0||a } b");

// VIEW tolerates case, hex handles, separators; an unparseable view never falls back to the list.
check("view in lower case", target(Targets.fromText('current view 2 · window 777.\n- Window "Lower"')) === "777|0||Lower");
check("view with capital Window and a hex handle", target(Targets.fromText('Current View 3 · Window 0x1234.\n- Window "Hex"')) === "4660|0||Hex");
check("view with a colon separator", target(Targets.fromText("Current view 1 · window: 888")) === "888|0||");
check("unparseable view does not fall back to authorized", Targets.fromText(authorizedMulti + "\nCurrent view one · window abc") === undefined);
check("zero-handle view does not fall back to authorized", Targets.fromText(authorizedMulti + "\nCurrent view 1 · window 0.") === undefined);
check("root window without a title keeps an empty title", target(Targets.fromText('Current view 1 · window 555.\n- Window ""\n      - Window "Enable plugin"')) === "555|0||");
check("an earlier tree does not lend its title to the view", target(Targets.fromText('- Window "Old"\nCurrent view 1 · window 666.\n- Window "New"')) === "666|0||New");

// fromCode judges stop per call, from that call's own balanced arguments.
check("code: recording stop does not hide a computer view", Targets.fromCode('await tools["cua-driver"].computer({view: 1}); await tools["cua-driver"].recording({stop: true});').hide === false);
check("code: a stop object elsewhere does not hide computer", Targets.fromCode('const o = {stop: true}; await tools["cua-driver"].computer({view: 1});').hide === false);
check("code: stop then a fresh computer view cancels the hide", Targets.fromCode('await tools["cua-driver"].computer({stop: true}); await tools["cua-driver"].computer({view: 1});').hide === false);
const stopLast = Targets.fromCode('await tools["cua-driver"].computer({view: 1}); await tools["cua-driver"].computer({stop: true});');
check("code: a final computer stop hides", stopLast.hide === true && !stopLast.tool);
check("code: stop false does not hide", Targets.fromCode('await tools["cua-driver"].computer({stop: false})').hide === false);
check("code: stop by variable does not hide", Targets.fromCode('await tools["cua-driver"].computer({stop: flag})').hide === false);
check("code: stop inside a string value does not hide", Targets.fromCode('await tools["cua-driver"].computer({view: 1, query: "stop: true"})').hide === false);
check("code: parens inside a string do not end the arguments", Targets.fromCode('await tools["cua-driver"].computer({view: 1, actions: [{type: {row: 1, value: "hi ) ("}}]}); await tools["cua-driver"].recording({stop: true});').hide === false);
check("code: literals on non-window calls are not targets", Targets.fromCode('await tools["cua-driver"].computer({view: 1}); await tools["cua-driver"].recording({window_id: 4242});').target === undefined);
check("code: destructured computer alias stop hides", Targets.fromCode('const c = tools["cua-driver"].computer; await c({stop: true});').hide === true);
check("code: another server's computer stop is ignored", Targets.fromCode('await tools["foo"].computer({stop: true});') === undefined);

// result(): structured ids win, the last view wins, image data is never scanned.
check("structured window_id beats view text", target(Targets.result({ window_id: 111, content: [{ type: "text", text: 'Current view 1 · window 222.\n- Window "View"' }] })) === "111|0||");
check("the last view in a result wins", target(Targets.result({ content: [{ type: "text", text: 'Current view 1 · window 111.\n- Window "One"' }, { type: "text", text: 'Current view 2 · window 222.\n- Window "Two"' }] })) === "222|0||Two");
check("image data is not scanned for a view", Targets.result({ content: [{ type: "image", mimeType: "image/png", data: "Current view 1 · window 999" }] }) === undefined);
check("a bare data field is not scanned for a view", Targets.result({ content: [{ type: "text", data: "Current view 1 · window 999" }] }) === undefined);

// The window's own content comes after the driver's header and must not move the halo.
check("page text cannot name another view", target(Targets.fromText('Current view 1 · window 111.\n- Window "Real"\n  - text "Current view 9 · window 222."\nCurrent view 9 · window 222.')) === "111|0||Real");
check("a window title cannot name another view", target(Targets.fromText('Windows in authorized app: {"111":{"title":"Current view 9 · window 222"}}\nCurrent view 1 · window 111.\n- Window "Real"')) === "111|0||Real");
check("a result sent as JSON text keeps its view", target(Targets.result(JSON.stringify({ content: [{ type: "text", text: 'Current view 1 · window 111.\n- Window "Real"' }] }))) === "111|0||Real");

// The source is the model's: unclosed brackets must not make it quadratic.
const unclosed = 'tools.x.click({pid: 1, "'.repeat(5600);
const parseStart = Date.now();
Targets.fromCode(unclosed);
check("unclosed code is read within its budget", Date.now() - parseStart < 400);
check("the last call still counts after unclosed ones", target(Targets.fromCode(unclosed + '"; tools["cua-driver"].click({pid: 9, window_id: 99})').target).startsWith("99|9|"));

check("control characters are stripped", Targets.clean("Notepad\t-\nUntitled") === "Notepad - Untitled");
check("empty stays empty", Targets.clean("") === "");

console.log(`${checks} checks, ${failures} failed`);
if (failures > 0) {
	throw new Error(`${failures} check(s) failed`);
}
