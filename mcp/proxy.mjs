#!/usr/bin/env node
// Optional MCP transport for the Rune plugin. init.js owns the native halo; this proxy only tells it which window
// the agent is driving, from the real tools/call arguments (see "halo feed"), including calls built in code.
import targets from '../targets.js';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, createWriteStream, existsSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const driverPath = process.env.CUA_DRIVER_PATH
  || join(process.env.LOCALAPPDATA || '', 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
const driverArgs = process.argv.slice(2).length ? process.argv.slice(2) : ['mcp'];
const logPath = process.env.CUA_PROXY_LOG;

const output = logPath ? createWriteStream(logPath, { flags: 'a' }) : null;
output?.on('error', () => {});
function log(msg) {
  if (output?.writable && !output.writableNeedDrain) output.write(new Date().toISOString() + ' [proxy] ' + msg + '\n');
}

// ---------------------------------------------------------------- driver
const driver = spawn(driverPath, driverArgs, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
driver.on('error', (err) => {
  process.stderr.write(`cua-halo: cannot start cua-driver at ${driverPath}: ${err.message}\n`);
  process.exit(1);
});
driver.on('close', (code) => {
  process.stdin.destroy();
  process.exitCode = code ?? 1;
  output?.end();
});

// Decode UTF-8 across chunks, scan each fragment once and propagate backpressure both ways.
function frames(transform) {
  return async function* (source) {
    const fragments = [];
    for await (const chunk of source) {
      let start = 0;
      for (let i; (i = chunk.indexOf('\n', start)) !== -1; start = i + 1) {
        const tail = chunk.slice(start, i);
        const line = fragments.length ? fragments.join('') + tail : tail;
        fragments.length = 0;
        let out = line;
        // Awaited so a request transform may wait (PAUSE) without blocking the event loop:
        // requests queue here in order while responses keep flowing on their own pipeline.
        try { out = await transform(line); } catch { log('forwarded unrecognized frame'); }
        if (out !== null) yield out + '\n';
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
    }
    if (fragments.length) yield fragments.join('');
  };
}
function closed(error) {
  if (error && driver.exitCode === null) driver.kill();
}
pipeline(process.stdin.setEncoding('utf8'), frames(request), driver.stdin, closed);
pipeline(driver.stdout.setEncoding('utf8'), frames(response), process.stdout, closed);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { driver.kill(); process.exit(0); });
}
// The client is gone when stdin closes (Rune reloaded the MCP entry or quit). cua-driver does not always exit on its
// own stdin ending, so give the last reply a moment to flush, then stop it and leave. Without this every restart
// left a proxy and a driver behind.
process.stdin.once('close', () => {
  setTimeout(() => {
    if (driver.exitCode === null) driver.kill();
    process.exit(process.exitCode ?? 0);
  }, 1500);
});

// ---------------------------------------------------------------- halo feed
// The plugin reads tool calls from Rune's events, but an agent that runs code can build pid and window_id from
// variables, and only the MCP traffic carries the real values. The proxy appends the target to a file that the
// overlay tails (`--feed`); the plugin starts the overlay and passes the same path.
//   CUA_HALO=0            no feed
//   CUA_HALO_FEED=<file>  feed file (default: the plugin's data folder)
const haloFeed = process.env.CUA_HALO !== '0' && process.platform === 'win32';
const feedPath = process.env.CUA_HALO_FEED
  || join(process.env.APPDATA || '', 'rune-opencode', 'plugin-data', 'opencode-rune-cua', 'feed.txt');
// The overlay owns control.txt next to the feed: STOP/PAUSE lines with unix-ms timestamps.
const controlPath = join(dirname(feedPath), 'control.txt');
let pendingId; // only the most recent unresolved target can still change the halo
let lastFeed = '';
// A long run_steps is one call: no new command reaches the overlay while it runs, so its idle fade would hide the
// halo halfway through. Keep it awake with an activity line every second until the reply arrives.
// A call may never get an answer (the client cancelled it, the driver lost it), so each one also expires.
const CALL_TTL_MS = 5 * 60 * 1000;
const inflight = new Map(); // request id -> when it was forwarded
let watching; // the timer below, which only runs while a call is out
let lastBeat = 0;
function trackCall(id) {
  if (inflight.size >= 64) inflight.delete(inflight.keys().next().value);
  inflight.set(id, Date.now());
  if (watching) return;
  lastBeat = Date.now();
  watching = setInterval(watchCalls, 100);
  watching.unref();
}
function watchCalls() {
  const now = Date.now();
  for (const [id, since] of inflight) {
    if (now - since < CALL_TTL_MS) break; // oldest first
    forgetCall(id);
  }
  if (!inflight.size) {
    clearInterval(watching);
    watching = undefined;
    return;
  }
  if (now - lastBeat >= 1000) {
    lastBeat = now;
    if (lastFeed) feed('A');
  }
  watchStop();
}
function forgetCall(id) {
  inflight.delete(id);
  requestTools.delete(id);
  if (pendingId === id) pendingId = undefined;
}
function feed(line) {
  try {
    if (!existsSync(dirname(feedPath))) return;
    // Bound the feed: the overlay already tolerates a shorter file (len < offset resets it).
    try { if (statSync(feedPath).size > 512 * 1024) writeFileSync(feedPath, ''); } catch { /* not there yet */ }
    appendFileSync(feedPath, line + '\n');
  } catch { /* the halo is optional */ }
}
// Start from an empty feed so a previous run's targets are not replayed as fresh ones.
if (haloFeed) {
  try { if (existsSync(dirname(feedPath))) writeFileSync(feedPath, ''); } catch { /* the halo is optional */ }
}
function setTarget(target) {
  lastFeed = ['T', target.hwnd || 0, target.pid || 0, targets.clean(target.app), targets.clean(target.window)].join('\t');
  repeatTarget();
}
// Every call names its target again, also when it did not change: the overlay may have let go of it after its idle
// time, and only the overlay knows. `A` is just the heartbeat of a call that is still out.
function repeatTarget() {
  feed(yieldOff ? lastFeed : 'Y\n' + lastFeed);
}

// ------------------------------------------------------------ Skydive controls
// control.txt, written by the overlay hooks, holds `STOP\t<unix_ms>` (Esc twice) and
// `PAUSE\t<unix_ms>` (the user moved the real mouse) lines. Read only its tail: the newest
// lines are the only ones that can still be inside their 15 s / 1.2 s windows. The plugin adds
// `RESUME\t<unix_ms>` when the user writes to the stopped session: that STOP is over.
let controlStamp = '';
let control = { stop: 0, pause: 0 };
function readControl() {
  let stamp;
  try {
    const { size, mtimeMs } = statSync(controlPath);
    stamp = size + ' ' + mtimeMs;
  } catch { stamp = ''; }
  if (stamp !== controlStamp || !stamp) {
    controlStamp = stamp;
    control = parseControl();
  }
  return control;
}
function parseControl() {
  const out = { stop: 0, pause: 0 };
  let fd;
  try {
    const size = statSync(controlPath).size;
    if (!size) return out;
    fd = openSync(controlPath, 'r');
    const count = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(count);
    readSync(fd, buffer, 0, count, size - count);
    let text = buffer.toString('utf8');
    if (size > count) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    for (const line of text.split('\n')) {
      const at = line.indexOf('\t');
      if (at < 0) continue;
      const ts = Number(line.slice(at + 1).trim());
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (line.startsWith('STOP')) out.stop = ts;
      else if (line.startsWith('PAUSE')) out.pause = ts;
      else if (line.startsWith('RESUME') && ts >= out.stop) out.stop = 0;
    }
  } catch { /* no control file: nobody asked to stop or pause */ } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already gone */ } }
  }
  return out;
}
const escStopOff = process.env.CUA_HALO_ESC_STOP === '0';
// The packed surface delivers input in the background (UIA invoke, posted messages), so the user's own mouse never
// fights the agent's. Holding every call while the user moves the mouse only made the agent wait: in a live demo
// it added 3-4.5 s to each batch while the user watched. The yield is now opt-in for foreground-only setups.
const yieldOff = process.env.CUA_HALO_YIELD !== '1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Decide a tools/call's fate before it is forwarded: 'stop' when a fresh STOP is waiting, or
// 'go' once no PAUSE is younger than 1200 ms (waiting at most 20 s for the user to settle).
async function gateToolsCall(msg) {
  if (!haloFeed || !msg || msg.method !== 'tools/call' || msg.id === undefined) return 'go';
  const stopped = () => {
    if (escStopOff) return false;
    const stop = readControl().stop;
    return stop > 0 && Date.now() - stop <= 15000;
  };
  if (stopped()) return 'stop';
  if (yieldOff) return 'go';
  const started = Date.now();
  while (Date.now() - started < 20000) {
    if (stopped()) return 'stop';
    const pause = readControl().pause;
    if (!pause || Date.now() - pause >= 1200) return 'go';
    await sleep(50);
  }
  return 'go';
}
// MCP revision 2026-07-28 (Rune's "auto" negotiation probes for it, and cua-driver 0.78 accepts it) rejects any
// result without resultType and any request without the per-request _meta envelope. The proxy answers and sends a
// few messages of its own, so it follows whichever revision the client speaks.
let modern = false;
let requestMeta = null; // the client's latest request _meta, reused for the proxy's own requests
function noteProtocol(line, msg) {
  if (!modern && line.includes('2026-07-28')) modern = true;
  const meta = msg?.params?._meta;
  if (meta && typeof meta === 'object' && meta['io.modelcontextprotocol/protocolVersion']) requestMeta = meta;
}
function toolResult(result) {
  return modern ? { ...result, resultType: 'complete' } : result;
}
function rejectStopped(id) {
  pendingId = undefined;
  lastFeed = '';
  feed('H');
  const text = 'The user stopped the task by pressing Esc twice. Stop now, do not retry, and wait for the user.';
  try {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: id, result: toolResult({ isError: true, content: [{ type: 'text', text: text }] }) }) + '\n');
  } catch { /* the client is gone */ }
}

// A STOP must also end the batch that is already running, not only refuse the next call: up to 12 actions can be in
// flight. Watch control.txt while a computer call is out and send the driver computer({stop:true}) the moment a new
// STOP lands; the driver drops the remaining actions and answers the running call itself. The proxy swallows the
// reply to its own request.
let packedSurface = false;
let lastStopSeen = 0;
const internalIds = new Set();
function cancelInFlight() {
  if (!packedSurface || driver.exitCode !== null) return;
  const id = 'cua-halo-stop-' + randomUUID();
  internalIds.add(id);
  const params = { name: 'computer', arguments: { stop: true } };
  if (modern && requestMeta) params._meta = requestMeta;
  try { driver.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: id, method: 'tools/call', params: params }) + '\n'); } catch { /* driver gone */ }
  log('STOP: sent computer({stop:true}) for the running batch');
}
if (haloFeed && !escStopOff) lastStopSeen = readControl().stop;
function watchStop() {
  if (escStopOff) return;
  const stop = readControl().stop;
  if (stop <= lastStopSeen) return;
  lastStopSeen = stop;
  if (Date.now() - stop > 15000) return;
  // The halo is hidden already: neither the heartbeat nor the stopped call's reply may bring it back.
  pendingId = undefined;
  lastFeed = '';
  cancelInFlight();
}

// ------------------------------------------------------------ click marks
// The last computer view's PNG size and authorized-window bounds turn image coordinates
// (point/hover/drag/scroll) into screen coordinates for the overlay's click ripple (`C` lines).
let lastImageSize = null;
let lastWindowBounds = null;
const requestTools = new Map();
function pngSize(data) {
  try {
    // Only the first 32 base64 chars (24 bytes) are needed: IHDR carries width/height at 16..23.
    const head = Buffer.from(data.slice(0, 32), 'base64');
    if (head.length < 24 || head.toString('ascii', 1, 4) !== 'PNG' || head.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = head.readUInt32BE(16);
    const height = head.readUInt32BE(20);
    return width > 0 && height > 0 ? { width: width, height: height } : null;
  } catch { return null; }
}
function balancedEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth = depth + 1;
    else if (ch === '}') { depth = depth - 1; if (depth === 0) return i + 1; }
  }
  return -1;
}
function authorizedBounds(text) {
  const at = text.indexOf('Windows in authorized app:');
  if (at < 0) return null;
  const start = text.indexOf('{', at);
  if (start < 0) return null;
  const end = balancedEnd(text, start);
  if (end < 0) return null;
  let windows;
  try { windows = JSON.parse(text.slice(start, end)); } catch { return null; }
  if (!windows || typeof windows !== 'object') return null;
  // Prefer the window the same result says is being viewed; otherwise the first listed.
  let preferred = '';
  const view = targets.fromView(text);
  if (view && Object.prototype.hasOwnProperty.call(windows, String(view.hwnd))) preferred = String(view.hwnd);
  const keys = preferred ? [preferred].concat(Object.keys(windows).filter((k) => k !== preferred)) : Object.keys(windows);
  for (const key of keys) {
    const bounds = windows[key]?.bounds;
    if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y) && Number.isFinite(bounds.width) && Number.isFinite(bounds.height) &&
        bounds.width > 0 && bounds.height > 0) {
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    }
  }
  return null;
}
// Remember the geometry of a computer response. A response is only trusted when it answers a
// computer call, or when it carries both an image and the authorized list (the packed shape).
function rememberGeometry(msg) {
  const toolName = requestTools.get(msg.id);
  let image = null;
  let bounds = null;
  const walk = (node, depth) => {
    if (depth > 6 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    if (node.type === 'image' && typeof node.data === 'string') image = pngSize(node.data) ?? image;
    if (typeof node.text === 'string' && bounds === null) bounds = authorizedBounds(node.text);
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(msg.result, 0);
  if (toolName === 'computer') {
    if (image) lastImageSize = image;
    if (bounds) lastWindowBounds = bounds;
  } else if (!toolName && image && bounds) {
    lastImageSize = image;
    lastWindowBounds = bounds;
  }
}
function pointOf(value) {
  return Array.isArray(value) && value.length >= 2 && Number.isFinite(value[0]) && Number.isFinite(value[1]) ? value : null;
}
// Write one `C` feed line per coordinate action, in one append, before the call is forwarded to the driver.
function emitClickMarks(args) {
  if (!lastImageSize || !lastWindowBounds || !args || typeof args !== 'object' || !Array.isArray(args.actions)) return;
  const imgW = lastImageSize.width;
  const imgH = lastImageSize.height;
  const b = lastWindowBounds;
  if (!(imgW > 0 && imgH > 0 && b.width > 0 && b.height > 0)) return;
  const marks = [];
  const screenX = (x) => Math.round(b.x + x * b.width / imgW);
  const screenY = (y) => Math.round(b.y + y * b.height / imgH);
  for (const action of args.actions) {
    if (!action || typeof action !== 'object') continue;
    let kind = null;
    let point = null;
    if (action.click) { kind = 'click'; point = pointOf(action.click.point); }
    else if (action.double_click) { kind = 'double'; point = pointOf(action.double_click.point); }
    else if (action.right_click) { kind = 'right'; point = pointOf(action.right_click.point); }
    else if (action.type) { kind = 'type'; point = pointOf(action.type.point); }
    else if (action.hover) { kind = 'hover'; point = pointOf(action.hover); }
    else if (action.drag) { kind = 'drag'; point = pointOf(action.drag); }
    else if (action.scroll && Number.isFinite(action.scroll.x) && Number.isFinite(action.scroll.y)) {
      kind = 'scroll';
      point = [action.scroll.x, action.scroll.y];
    }
    if (kind && point) marks.push('C\t' + screenX(point[0]) + '\t' + screenY(point[1]) + '\t' + kind);
  }
  if (marks.length) feed(marks.join('\n'));
}

function observeRequest(msg) {
  if (msg?.method !== 'tools/call' || msg.id === undefined || typeof msg.params?.name !== 'string') return;
  const name = msg.params.name;
  const args = msg.params.arguments;
  const tool = targets.tool(name);
  if (requestTools.size >= 256) requestTools.delete(requestTools.keys().next().value);
  if (tool) requestTools.set(msg.id, tool);
  // computer({stop:true}) clears the packed surface's selection, like end_session does a session.
  const stops = targets.named(name, 'computer') && args && typeof args === 'object' && !Array.isArray(args) && args.stop === true;
  if (targets.named(name, 'end_session') || targets.named(name, 'kill_app') || stops) {
    pendingId = undefined;
    lastFeed = '';
    feed('H');
    return;
  }
  if (!tool) return;
  const target = tool === 'run_steps' ? targets.fromRunSteps(args) : targets.fromArgs(args, tool);
  if (target) setTarget(target);
  else if (lastFeed) repeatTarget();
  if (tool === 'computer') emitClickMarks(args);
  trackCall(msg.id);
  pendingId = target && target.hwnd > 0 ? undefined : msg.id;
}
function observeResponse(msg) {
  if (msg && !msg.method) {
    inflight.delete(msg.id);
    rememberGeometry(msg);
    requestTools.delete(msg.id);
  }
  if (pendingId === undefined || msg?.id !== pendingId || msg.method) return;
  pendingId = undefined;
  if (!msg.result || msg.result.isError) return;
  const target = targets.result(msg.result.structuredContent) ?? targets.result(msg.result.content);
  if (target) setTarget(target);
}

// ---------------------------------------------------------------- turbo
// Keep the common tool catalog small and avoid redundant screenshots.
//   CUA_TURBO=0        turn the whole layer off (pure pass-through)
//   CUA_TOOLS=full     keep every tool definition in tools/list;  CUA_TOOLS=nocompact keeps long parameter descriptions
//   CUA_HIDE=a,b       extra tool names to hide
//   CUA_SHOT=1         leave get_window_state's screenshot on by default
// Hidden tools stay callable; they are only left out of the list the model sees.
const turbo = process.env.CUA_TURBO !== '0';
const HIDDEN = new Set([
  'start_recording', 'stop_recording', 'get_recording_state', 'replay_trajectory', 'install_ffmpeg', 'install_extension',
  'check_for_update', 'health_report', 'check_permissions', 'set_config', 'get_config', 'debug_window_info',
  'set_agent_cursor_motion', 'set_agent_cursor_theme', 'set_agent_cursor_badge', 'set_agent_cursor_enabled',
  'get_agent_cursor_state', 'get_cursor_position', 'move_cursor', 'get_screen_size', 'parse_visual_regions',
  'start_session', 'list_sessions', 'get_session', 'browser_motion_policy', 'get_accessibility_tree',
  ...(process.env.CUA_HIDE || '').split(',').map((x) => x.trim()).filter(Boolean),
]);
const listIds = new Set();
const motion = { style: 'adaptive', timing: 'fixed', glide_duration_ms: 180, dwell_after_click_ms: 35 };
let supportsMotion = false;
let implicitStarted = false;
let internalId;
async function request(line) {
  if (!modern && line.includes('2026-07-28')) modern = true;
  let msg = null;
  if (haloFeed && line.includes('notifications/cancelled')) {
    // MCP lets the driver skip the reply to a cancelled request.
    try { msg = JSON.parse(line); } catch { /* not JSON */ }
    if (msg?.method === 'notifications/cancelled') forgetCall(msg.params?.requestId);
  }
  if (haloFeed && line.includes('"tools/call"')) {
    try { msg ??= JSON.parse(line); } catch { /* not JSON */ }
    if (msg) {
      noteProtocol(line, msg);
      const name = msg.params?.name;
      if (typeof name === 'string' && (targets.named(name, 'computer') || targets.named(name, 'apps'))) packedSurface = true;
      // Skydive gates run before anything is observed or forwarded: a stopped call is
      // answered here and never reaches the driver; a paused-for user delays forwarding
      // (and with it the C marks, which observeRequest writes) until they settle.
      if (await gateToolsCall(msg) === 'stop') {
        rejectStopped(msg.id);
        return null;
      }
      try { observeRequest(msg); } catch { /* not a call we understand */ }
    }
  }
  if (!turbo) return line;
  msg ??= JSON.parse(line);
  if (msg?.method === 'tools/list' && msg.id !== undefined) {
    if (listIds.size >= 256) listIds.delete(listIds.values().next().value);
    listIds.add(msg.id);
  }
  if (msg?.method !== 'tools/call' || !msg.params) return line;
  const { name, arguments: args = {} } = msg.params;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return line;
  if (name === 'get_window_state') {
    if (args.since === undefined && !args.full_output && args.include_accessibility_tree !== false) args.since = 'latest';
    if (args.include_screenshot === undefined && !args.screenshot_out_file && !args.full_output &&
        args.include_accessibility_tree !== false && process.env.CUA_SHOT !== '1') args.include_screenshot = false;
    msg.params.arguments = args;
    line = JSON.stringify(msg);
  }
  if (!supportsMotion) return line;
  if (name === 'start_session') {
    if (args.session == null) implicitStarted = true;
    if (args.cursor_motion !== undefined) return line;
    msg.params.arguments = { ...args, cursor_motion: motion };
    return JSON.stringify(msg);
  }
  // Only initialize a local implicit cursor. Never invent a named session or replay an action.
  if (!implicitStarted && args.session == null && targets.isWindowTool(name)) {
    implicitStarted = true;
    internalId = randomUUID();
    return JSON.stringify({ jsonrpc: '2.0', id: internalId, method: 'tools/call',
      params: { name: 'start_session', arguments: { cursor_motion: motion } } }) + '\n' + line;
  }
  return line;
}

// Shorten repeated guidance without changing types, enum values or required fields.
const hints = [
  ['For multi-call work, prefer a short public session label', 'Reuse the same public label.'],
  ['Target process ID for window scope.', 'Window PID. Omit for desktop or token.'],
  ['HWND of the target window. Omit when element_token', 'HWND. Omit with token.'],
  ['The `ui_tree_revision` of the get_window_state', 'Read revision. Stale input is refused.'],
  ['Element handle `<snapshot_id>:<row>`', 'Latest snapshot_id:row.'],
  ['X in window-local screenshot pixels', 'Window screenshot X, pair with Y.'],
  ['Y in window-local screenshot pixels', 'Window screenshot Y, pair with X.'],
  ["Input delivery mode. 'background'", 'Always try background first. Foreground takes focus. Retry only on background_unavailable or a verified no-op.'],
];
function compactSchema(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (typeof node.description === 'string') {
    const hint = hints.find(([prefix]) => node.description.startsWith(prefix));
    if (hint) node.description = hint[1];
    else if (node.description.length > 160) {
      const first = node.description.split(/(?<=[.!?])\s/)[0];
      node.description = first.length <= 160 ? first : first.slice(0, 157) + '...';
    }
  }
  for (const v of Object.values(node.properties ?? {})) compactSchema(v, depth + 1);
  for (const key of ['items', 'additionalProperties']) compactSchema(node[key], depth + 1);
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    if (Array.isArray(node[key])) for (const v of node[key]) compactSchema(v, depth + 1);
  }
}

function response(line) {
  if (internalIds.size && line.includes('cua-halo-stop-')) {
    try {
      const msg = JSON.parse(line);
      if (!msg.method && internalIds.delete(msg.id)) return null; // the proxy's own stop: the client never asked
    } catch { /* not JSON */ }
  }
  if (haloFeed && (pendingId !== undefined || inflight.size)) {
    try { observeResponse(JSON.parse(line)); } catch { /* not JSON */ }
  }
  if (!listIds.size && internalId === undefined) return line;
  const msg = JSON.parse(line);
  if (msg?.method !== undefined) return line;
  if (internalId !== undefined && msg?.id === internalId) {
    internalId = undefined;
    log(msg.error || msg.result?.isError ? 'cursor profile unavailable' : 'adaptive cursor profile accepted');
    return null;
  }
  if (!listIds.delete(msg?.id) || !Array.isArray(msg.result?.tools)) return line;
  const schema = msg.result.tools.find(t => t.name === 'start_session')?.inputSchema?.properties?.cursor_motion?.properties;
  supportsMotion = process.env.CUA_MOTION !== '0' && driverArgs.length === 1 && driverArgs[0] === 'mcp' &&
    schema?.style?.enum?.includes('adaptive') && schema?.timing?.enum?.includes('fixed') &&
    !!schema.glide_duration_ms && !!schema.dwell_after_click_ms;
  // cua-driver 0.77+ packs the desktop MCP surface into four tools: apps, computer, browser and
  // recording. It is already compact and computer's description carries the call syntax, so leave
  // the catalog exactly as the driver sent it: no hiding and no description trimming.
  const packed = msg.result.tools.some(t => t.name === 'apps') && msg.result.tools.some(t => t.name === 'computer');
  if (packed) {
    log('tools/list packed surface ' + msg.result.tools.length + ' tools (catalog unchanged)');
    return line;
  }
  if (process.env.CUA_TOOLS === 'full') return line;
  msg.result.tools = msg.result.tools.filter(t => !HIDDEN.has(t.name));
  for (const t of msg.result.tools) {
    delete t.outputSchema;
    if (process.env.CUA_TOOLS !== 'nocompact') compactSchema(t.inputSchema);
    if (process.env.CUA_TOOLS === 'nocompact') continue;
    if (t.name === 'run_steps' && t.inputSchema?.properties?.observe) {
      t.description = 'Prefer one batch of known actions with observe:{} for a final tree diff. Stop at decisions requiring new information or approval. Up to 64 ordered steps, 60s total, stops on first failure. Check per-step results before retrying. Each step is {tool,args} or {click:{...}} etc. Supports click, double_click, right_click, set_value, type_text, press_key, hotkey, scroll, drag, move_cursor. Inherit pid/window_id or app/window. Use fresh tokens before UI changes, then role/name (nth is zero-based). Use wait_for before or expect after a step, e.g. {click:{role:"button",name:"Next"},expect:{text:"Details"}}. No fixed sleeps needed. Foreground fallback activates the window, use only when appropriate. Omit observe to skip reading. See get_guide topic batching.';
    }
    if (t.name === 'get_window_state' && t.inputSchema?.properties?.since) {
      t.description = 'Read once per turn per matching pid/window_id before element actions. New tree invalidates prior tokens. Use latest snapshot_id:N for row [N], including unchanged rows unless reindexed. Proxy defaults to since:"latest" (diff or full on miss). Use since:null for a fresh tree. Filter with query or increase max_elements if truncated. ' +
        (process.env.CUA_SHOT === '1' ? '' : 'Tree only by default. ') +
        'Use include_screenshot:true for pixels or uncertain UI, cross-check the tree. Screenshot-only reads (include_accessibility_tree:false) preserve tokens. Never disable both. Browser popups may be outside capture. Check results with run_steps observe:{}.';
    }
  }
  const out = JSON.stringify(msg);
  log('tools/list ' + line.length + ' -> ' + out.length + ' chars');
  return out;
}
