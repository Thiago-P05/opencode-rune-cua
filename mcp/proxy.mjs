#!/usr/bin/env node
// Optional MCP transport for the Rune plugin. init.js owns the native halo; this proxy only tells it which window
// the agent is driving, from the real tools/call arguments (see "halo feed"), including calls built in code.
import targets from '../targets.js';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream';
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync } from 'node:fs';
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
        try { out = transform(line); } catch { log('forwarded unrecognized frame'); }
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
let pendingId; // only the most recent unresolved target can still change the halo
let lastFeed = '';
// A long run_steps is one call: no new command reaches the overlay while it runs, so its idle fade would hide the
// halo halfway through. Keep it awake with an activity line every second until the reply arrives.
const inflight = new Set();
setInterval(() => { if (inflight.size && lastFeed) feed('A'); }, 1000).unref();
function feed(line) {
  try { if (existsSync(dirname(feedPath))) appendFileSync(feedPath, line + '\n'); } catch { /* the halo is optional */ }
}
function setTarget(target) {
  const line = ['T', target.hwnd || 0, target.pid || 0, targets.clean(target.app), targets.clean(target.window)].join('\t');
  feed(line === lastFeed ? 'A' : line);
  lastFeed = line;
}
function observeRequest(msg) {
  if (msg?.method !== 'tools/call' || msg.id === undefined || typeof msg.params?.name !== 'string') return;
  const name = msg.params.name;
  const args = msg.params.arguments;
  if (targets.named(name, 'end_session') || targets.named(name, 'kill_app')) {
    pendingId = undefined;
    lastFeed = '';
    feed('H');
    return;
  }
  const tool = targets.tool(name);
  if (!tool) return;
  const target = tool === 'run_steps' ? targets.fromRunSteps(args) : targets.fromArgs(args);
  if (target) setTarget(target);
  else if (lastFeed) feed('A');
  if (inflight.size >= 64) inflight.clear();
  inflight.add(msg.id);
  pendingId = target && target.hwnd > 0 ? undefined : msg.id;
}
function observeResponse(msg) {
  if (msg && !msg.method) inflight.delete(msg.id);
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
function request(line) {
  if (haloFeed && line.includes('"tools/call"')) {
    try { observeRequest(JSON.parse(line)); } catch { /* not JSON */ }
  }
  if (!turbo) return line;
  const msg = JSON.parse(line);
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
