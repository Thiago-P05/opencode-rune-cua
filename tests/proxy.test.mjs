import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const proxy = fileURLToPath(new URL('../mcp/proxy.mjs', import.meta.url));
function fixture(t, env = {}, cwd) {
  const args = cwd ? ['mcp'] : ['-e', 'process.stdin.pipe(process.stdout)'];
  const child = spawn(process.execPath, [proxy, ...args], {
    cwd,
    windowsHide: true,
    env: { ...process.env, CUA_DRIVER_PATH: process.execPath, CUA_PROXY_LOG: '',
      CUA_TURBO: '1', CUA_SHOT: '0', ...env },
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    write: data => child.stdin.write(data),
    read: async () => (await lines.next()).value,
    close: async () => {
      const exit = once(child, 'close');
      child.stdin.end();
      assert.equal((await exit)[0], 0);
    },
  };
}

test('local cursor setup is negotiated once and its reply stays private', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-test-'));
  const file = join(dir, 'mcp');
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  writeFileSync(file, `
    let starts = 0, motion;
    const properties = { style: {enum:['adaptive']}, timing: {enum:['fixed']}, glide_duration_ms:{}, dwell_after_click_ms:{} };
    const tools = [{name:'start_session',inputSchema:{properties:{cursor_motion:{properties}}}}];
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line);
      if (params?.name === 'start_session') { starts++; motion = params.arguments.cursor_motion; }
      console.log(JSON.stringify({id,result:method === 'tools/list' ? {tools} : {starts,motion}}));
    });
  `);
  const f = fixture(t, { CUA_MOTION: '1' }, dir);
  f.write('{"id":1,"method":"tools/list"}\n');
  assert.equal(JSON.parse(await f.read()).id, 1);
  for (const id of [2, 3]) {
    f.write(JSON.stringify({ id, method: 'tools/call', params: { name: 'click', arguments: {} } }) + '\n');
    const reply = JSON.parse(await f.read());
    assert.equal(reply.id, id);
    assert.equal(reply.result.starts, 1);
    assert.equal(reply.result.motion.glide_duration_ms, 180);
  }
  await f.close();
});

test('tree defaults respect visual, full, and explicit requests', async t => {
  const f = fixture(t);
  for (const [input, expected] of [
    [{}, { since: 'latest', include_screenshot: false }],
    [{ full_output: true }, { full_output: true }],
    [{ include_accessibility_tree: false }, { include_accessibility_tree: false }],
    [{ screenshot_out_file: 'demo' }, { screenshot_out_file: 'demo', since: 'latest' }],
    [{ since: null, include_screenshot: true }, { since: null, include_screenshot: true }],
  ]) {
    f.write(JSON.stringify({ method: 'tools/call', params: { name: 'get_window_state', arguments: input } }) + '\n');
    assert.deepEqual(JSON.parse(await f.read()).params.arguments, expected);
  }
  await f.close();
});

test('split UTF-8, large frames, and final burst survive forwarding', async t => {
  const f = fixture(t, { CUA_TURBO: '0' });
  const data = Buffer.from('ñ🦋\n');
  for (const byte of data) f.write(Buffer.from([byte]));
  assert.equal(await f.read(), 'ñ🦋');
  const large = 'x'.repeat(4 * 1024 * 1024);
  f.write(large + '\na\nb\n');
  assert.equal(await f.read(), large);
  assert.equal(await f.read(), 'a');
  assert.equal(await f.read(), 'b');
  await f.close();
});

test('window targets reach the halo feed, including from results and end_session', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-feed-'));
  const feedFile = join(dir, 'feed.txt');
  t.after(() => { try { unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id, name, args) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  call(1, 'click', { pid: 9, window_id: 99 });
  await f.read();
  call(2, 'click', { pid: 9, window_id: 99 });
  await f.read();
  call(3, 'get_window_state', { pid: 5 });
  await f.read();
  f.write(JSON.stringify({ id: 3, result: { content: [{ type: 'text', text: '{"window_id": 55, "pid": 5}' }] } }) + '\n');
  await f.read();
  call(4, 'end_session', {});
  await f.read();
  await f.close();
  const lines = (await import('node:fs')).readFileSync(feedFile, 'utf8').trim().split('\n');
  assert.equal(process.platform === 'win32' ? lines.join('|') : '', process.platform === 'win32'
    ? 'T\t99\t9\t\t|T\t99\t9\t\t|T\t0\t5\t\t|T\t55\t5\t\t|H' : '');
});

test('the proxy and a driver that ignores EOF both exit when the client closes stdin', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-exit-'));
  const file = join(dir, 'mcp');
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  writeFileSync(file, 'setInterval(() => {}, 1000);');
  const f = fixture(t, {}, dir);
  const started = Date.now();
  await f.close();
  assert.ok(Date.now() - started < 8000);
});

test('packed cua-driver 0.77 catalog is forwarded untouched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-packed-'));
  const file = join(dir, 'mcp');
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  const tools = [
    { name: 'apps', description: 'List the apps with visible windows ({}), or select one for computer (' + 'x'.repeat(240) + ').', inputSchema: { type: 'object', properties: { select: { type: 'number', description: 'Long description. ' + 'y'.repeat(240) } } } },
    { name: 'computer', description: 'Live control. Example: {"view":1,"actions":[{"set":{"row":0,"value":"Blue"}},{"click":{"row":2}}]}. ' + 'z'.repeat(240), inputSchema: { type: 'object', properties: { actions: { type: 'array' } } } },
    { name: 'browser', description: 'Inspect and act on web pages.', inputSchema: { type: 'object' } },
    { name: 'recording', description: 'Record this session.', inputSchema: { type: 'object' } },
  ];
  writeFileSync(file, `const tools = ${JSON.stringify(tools)}; require('node:readline').createInterface({input:process.stdin}).on('line', line => { const {id,method} = JSON.parse(line); console.log(JSON.stringify({id,result: method === 'tools/list' ? {tools} : {}})); });`);
  const f = fixture(t, { CUA_TURBO: '1' }, dir);
  f.write('{"id":1,"method":"tools/list"}\n');
  const reply = JSON.parse(await f.read());
  assert.deepEqual(reply.result.tools, tools);
  await f.close();
});

test('packed surface targets reach the halo feed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-packed-feed-'));
  const feedFile = join(dir, 'feed.txt');
  t.after(() => { try { unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id, name, args) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const reply = (id, content) => f.write(JSON.stringify({ id, result: { content } }) + '\n');
  call(1, 'apps', { select: 21080 });
  await f.read();
  reply(1, [{ type: 'text', text: 'Selected opencode-desktop.exe (pid 21080). Observe it with computer({}).' }]);
  await f.read();
  call(2, 'computer', { view: 1, actions: [{ click: { row: 2 } }] });
  await f.read();
  reply(2, [{ type: 'text', text: 'Windows in authorized app: {"111":{"title":"Old"}}' }, { type: 'text', text: 'Current view 2 · window 3344852. ok\n- Window "OpenCode Dev"' }]);
  await f.read();
  call(3, 'computer', { stop: true });
  await f.read();
  await f.close();
  const lines = (await import('node:fs')).readFileSync(feedFile, 'utf8').trim().split('\n');
  assert.equal(process.platform === 'win32' ? lines.join('|') : '', process.platform === 'win32'
    ? 'T\t0\t21080\t\t|T\t0\t21080\t\t|T\t3344852\t0\t\tOpenCode Dev|H' : '');
});

test('computer({stop:true}) wins over a late view response', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-stop-late-'));
  const feedFile = join(dir, 'feed.txt');
  t.after(() => { try { unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id, name, args) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  call(1, 'apps', { select: 21080 });
  await f.read();
  call(2, 'computer', { view: 1, actions: [{ click: { row: 2 } }] });
  await f.read();
  call(3, 'computer', { stop: true });
  await f.read();
  // The stopped session's in-flight view reply arrives afterwards (echoed back by the fixture
  // driver) and must not put the halo back.
  f.write(JSON.stringify({ id: 2, result: { content: [{ type: 'text', text: 'Current view 2 · window 3344852. ok\n- Window "Late"' }] } }) + '\n');
  await f.read();
  await f.close();
  const lines = readFileSync(feedFile, 'utf8').trim().split('\n');
  assert.deepEqual(lines, ['T\t0\t21080\t\t', 'T\t0\t21080\t\t', 'H']);
});

test('only the most recent pending call can set the target from its reply', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-pending-'));
  const feedFile = join(dir, 'feed.txt');
  t.after(() => { try { unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id, pid) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name: 'get_window_state', arguments: { pid } } }) + '\n');
  call(1, 11); await f.read();
  call(2, 22); await f.read();
  call(3, 33); await f.read();
  const reply = (id, text) => f.write(JSON.stringify({ id, result: { content: [{ type: 'text', text }] } }) + '\n');
  reply(2, '{"window_id": 202, "pid": 22}'); await f.read();
  reply(1, '{"window_id": 101, "pid": 11}'); await f.read();
  reply(3, '{"window_id": 303, "pid": 33}'); await f.read();
  await f.close();
  const lines = readFileSync(feedFile, 'utf8').split('\n').filter((line) => line !== '' && line !== 'A');
  assert.deepEqual(lines, ['T\t0\t11\t\t', 'T\t0\t22\t\t', 'T\t0\t33\t\t', 'T\t303\t33\t\t']);
});

test('packed numeric window, launch, and a bare listing reach the feed correctly', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-packed-args-'));
  const feedFile = join(dir, 'feed.txt');
  t.after(() => { try { unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id, name, args) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  call(1, 'apps', {}); // a listing names no app: no feed line at all
  await f.read();
  call(2, 'computer', { window: 3344852 });
  await f.read();
  call(3, 'apps', { launch: 'Notepad' });
  await f.read();
  await f.close();
  const lines = readFileSync(feedFile, 'utf8').split('\n').filter((line) => line !== '' && line !== 'A');
  assert.deepEqual(lines, ['T\t3344852\t0\t\t', 'T\t0\t0\tNotepad\t']);
});

test('the feed is truncated at startup and bounded while running', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-feed-size-'));
  const feedFile = join(dir, 'feed.txt');
  t.after(() => { try { unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  writeFileSync(feedFile, 'stale\n'.repeat(20000));
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id, name, args) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  call(1, 'apps', { select: 7 });
  await f.read();
  assert.deepEqual(readFileSync(feedFile, 'utf8').split('\n').filter((line) => line !== '' && line !== 'A'), ['T\t0\t7\t\t']);
  appendFileSync(feedFile, 'x'.repeat(600 * 1024) + '\n');
  call(2, 'apps', { select: 8 });
  await f.read();
  await f.close();
  const content = readFileSync(feedFile, 'utf8');
  assert.ok(content.length < 1024);
  assert.deepEqual(content.split('\n').filter((line) => line !== '' && line !== 'A'), ['T\t0\t8\t\t']);
});

test('a catalog with apps but no computer is not packed, and packed replies repeat untouched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-legacy-apps-'));
  const file = join(dir, 'mcp');
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  const long = 'apps description. ' + 'x'.repeat(300);
  const tools = [
    { name: 'apps', description: long, inputSchema: { type: 'object', properties: { select: { type: 'number', description: 'Long description. ' + 'y'.repeat(300) } } } },
    { name: 'start_recording', description: 'hidden one', inputSchema: { type: 'object', properties: {} } },
  ];
  writeFileSync(file, `const tools = ${JSON.stringify(tools)}; require('node:readline').createInterface({input:process.stdin}).on('line', line => { const {id,method} = JSON.parse(line); console.log(JSON.stringify({id,result: method === 'tools/list' ? {tools} : {}})); });`);
  const f = fixture(t, { CUA_TURBO: '1' }, dir);
  f.write('{"id":1,"method":"tools/list"}\n');
  const reply = JSON.parse(await f.read());
  assert.deepEqual(reply.result.tools.map(x => x.name), ['apps']);
  assert.ok(reply.result.tools[0].inputSchema.properties.select.description.length < 200);
  await f.close();

  const dir2 = mkdtempSync(join(tmpdir(), 'halo-packed-twice-'));
  const file2 = join(dir2, 'mcp');
  t.after(() => { try { unlinkSync(file2); rmdirSync(dir2); } catch {} });
  const packedTools = [{ name: 'apps', description: long, inputSchema: { type: 'object', properties: {} } }, { name: 'computer', description: long, inputSchema: { type: 'object', properties: {} } }];
  writeFileSync(file2, `const tools = ${JSON.stringify(packedTools)}; require('node:readline').createInterface({input:process.stdin}).on('line', line => { const {id,method} = JSON.parse(line); console.log(JSON.stringify({id,result: method === 'tools/list' ? {tools} : {}})); });`);
  const f2 = fixture(t, { CUA_TURBO: '1' }, dir2);
  f2.write('{"id":1,"method":"tools/list"}\n');
  assert.deepEqual(JSON.parse(await f2.read()).result.tools, packedTools);
  f2.write('{"id":2,"method":"tools/list"}\n');
  assert.deepEqual(JSON.parse(await f2.read()).result.tools, packedTools);
  await f2.close();
});

test('click marks convert image points to screen points from the last view', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-click-'));
  const feedFile = join(dir, 'feed.txt');
  const file = join(dir, 'mcp');
  t.after(() => { try { unlinkSync(file); unlinkSync(feedFile); } catch {} rmdirSync(dir); });
  // A fake driver: the first computer reply carries a 1000x500 PNG (IHDR only) and the
  // authorized window bounds; later calls just succeed.
  writeFileSync(file, `
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(1000, 16);
    png.writeUInt32BE(500, 20);
    const view = { content: [
      { type: 'text', text: 'Windows in authorized app: {"111":{"bounds":{"x":100,"y":50,"width":800,"height":400},"title":"App"}}' },
      { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
      { type: 'text', text: 'Current view 1 · window 111. ok\\n- Window "App"' },
    ] };
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const { id, params } = JSON.parse(line);
      console.log(JSON.stringify({ id, result: params?.arguments?.view === 1 && id === 1 ? view : { content: [{ type: 'text', text: 'ok' }] } }));
    });
  `);
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' }, dir);
  const call = (id, args) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name: 'computer', arguments: args } }) + '\n');
  call(1, { view: 1 });
  await f.read();
  call(2, { view: 1, actions: [
    { click: { point: [500, 250] } },
    { hover: [250, 125] },
    { drag: [0, 0, 100, 50] },
    { scroll: { x: 500, y: 250, direction: 'down', amount: 3 } },
    { double_click: { point: [125, 62] } },
    { right_click: { point: [125, 62] } },
    { type: { point: [250, 250], value: 'hi' } },
    { click: { row: 4 } },
  ] });
  await f.read();
  await f.close();
  const marks = readFileSync(feedFile, 'utf8').split('\n').filter((line) => line !== '' && line !== 'A').filter((line) => line.startsWith('C\t'));
  assert.deepEqual(marks, [
    'C\t500\t250\tclick',
    'C\t300\t150\thover',
    'C\t100\t50\tdrag',
    'C\t500\t250\tscroll',
    'C\t200\t100\tdouble',
    'C\t200\t100\tright',
    'C\t300\t250\ttype',
  ]);
});

test('a fresh STOP is answered here and never forwarded; an old STOP expires', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-stop-'));
  const feedFile = join(dir, 'feed.txt');
  const controlFile = join(dir, 'control.txt');
  t.after(() => { try { unlinkSync(feedFile); unlinkSync(controlFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const call = (id) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name: 'computer', arguments: { view: 1 } } }) + '\n');
  writeFileSync(controlFile, 'STOP\t' + Date.now() + '\n');
  call(7);
  const stopped = JSON.parse(await f.read());
  assert.equal(stopped.id, 7);
  assert.equal(stopped.result.isError, true);
  assert.equal(stopped.result.content[0].text, 'The user stopped the task by pressing Esc twice. Stop now, do not retry, and wait for the user.');
  writeFileSync(controlFile, 'STOP\t' + (Date.now() - 16000) + '\n');
  call(8);
  const forwarded = JSON.parse(await f.read());
  assert.equal(forwarded.method, 'tools/call'); // the echo fixture handed the call back: it was forwarded
  await f.close();
  const lines = readFileSync(feedFile, 'utf8').split('\n').filter((line) => line !== '' && line !== 'A').filter(Boolean);
  assert.ok(lines.includes('H'));
});

test('a STOP answer carries resultType once the client speaks MCP 2026-07-28', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-modern-'));
  const feedFile = join(dir, 'feed.txt');
  const controlFile = join(dir, 'control.txt');
  t.after(() => { try { unlinkSync(feedFile); unlinkSync(controlFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  writeFileSync(controlFile, 'STOP\t' + Date.now() + '\n');
  f.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'computer', arguments: {}, _meta: meta } }) + '\n');
  const stopped = JSON.parse(await f.read());
  assert.equal(stopped.id, 3);
  assert.equal(stopped.result.resultType, 'complete');
  assert.equal(stopped.result.isError, true);
  await f.close();
});

test('a STOP during a running batch sends the driver computer({stop:true}) and hides its reply', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-cancel-'));
  const feedFile = join(dir, 'feed.txt');
  const controlFile = join(dir, 'control.txt');
  const driverFile = join(dir, 'mcp');
  t.after(() => { for (const p of [feedFile, controlFile, driverFile]) { try { unlinkSync(p); } catch {} } rmdirSync(dir); });
  // A driver that holds a computer batch until it is told to stop, then answers both calls.
  writeFileSync(driverFile, `
    let held;
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.params?.arguments?.stop === true) {
        console.log(JSON.stringify({jsonrpc:'2.0',id:held,result:{content:[{type:'text',text:'Stopped before action 2.'}]}}));
        console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'Stopped.'}],stopMeta:msg.params._meta}}));
      } else held = msg.id;
    });
  `);
  writeFileSync(controlFile, '');
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' }, dir);
  f.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'computer', arguments: { view: 2, actions: [{ click: { row: 1 } }, { click: { row: 2 } }] } } }) + '\n');
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  appendFileSync(controlFile, 'STOP\t' + Date.now() + '\n');
  const reply = JSON.parse(await f.read());
  assert.equal(reply.id, 9);
  assert.match(reply.result.content[0].text, /Stopped before action 2/);
  assert.ok(Date.now() - started < 1000, 'the running batch was cancelled within a second');
  await f.close(); // the proxy's own stop reply never reached the client: close() would see it otherwise
});

test('the mouse yield is opt-in: by default a fresh PAUSE does not delay', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-noyield-'));
  const feedFile = join(dir, 'feed.txt');
  const controlFile = join(dir, 'control.txt');
  t.after(() => { try { unlinkSync(feedFile); unlinkSync(controlFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0' });
  writeFileSync(controlFile, 'PAUSE\t' + Date.now() + '\n');
  const started = Date.now();
  f.write(JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'computer', arguments: { view: 1 } } }) + '\n');
  await f.read();
  assert.ok(Date.now() - started < 500, 'a PAUSE must not hold calls unless CUA_HALO_YIELD=1');
  await f.close();
});

test('with CUA_HALO_YIELD=1 a fresh PAUSE delays forwarding until the user settles; an old one does not', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'halo-pause-'));
  const feedFile = join(dir, 'feed.txt');
  const controlFile = join(dir, 'control.txt');
  t.after(() => { try { unlinkSync(feedFile); unlinkSync(controlFile); } catch {} rmdirSync(dir); });
  const f = fixture(t, { CUA_HALO_FEED: feedFile, CUA_HALO: '1', CUA_TURBO: '0', CUA_HALO_YIELD: '1' });
  const call = (id) => f.write(JSON.stringify({ id, method: 'tools/call', params: { name: 'computer', arguments: { view: 1 } } }) + '\n');
  writeFileSync(controlFile, 'PAUSE\t' + (Date.now() - 5000) + '\n');
  let started = Date.now();
  call(1);
  await f.read();
  assert.ok(Date.now() - started < 1000, 'an old PAUSE must not delay');
  appendFileSync(controlFile, 'PAUSE\t' + Date.now() + '\n');
  started = Date.now();
  call(2);
  const reply = JSON.parse(await f.read());
  const waited = Date.now() - started;
  assert.equal(reply.id, 2); // eventually forwarded, not dropped
  assert.ok(waited >= 1100 && waited < 5000, 'waited ' + waited + 'ms for the PAUSE to age out');
  await f.close();
});

// A driver that never answers, for what the proxy does while a call is out.
function silent(t, name, env = {}, args = []) {
  const dir = mkdtempSync(join(tmpdir(), name));
  const files = { feed: join(dir, 'feed.txt'), control: join(dir, 'control.txt'), driver: join(dir, 'mcp') };
  t.after(() => { for (const p of Object.values(files)) { try { unlinkSync(p); } catch {} } rmdirSync(dir); });
  writeFileSync(files.driver, `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.reply) console.log(JSON.stringify(msg.reply));
      if (msg.params?.arguments?.stop === true) console.log(JSON.stringify({ id: 1, result: { content: [{ type: 'text', text: 'Current view 2 · window 222. ok' }] } }));
    });
  `);
  const f = fixture(t, { CUA_HALO_FEED: files.feed, CUA_HALO: '1', CUA_TURBO: '0', ...env }, dir);
  const send = (msg) => f.write(JSON.stringify(msg) + '\n');
  return { ...f, files, send, feed: () => readFileSync(files.feed, 'utf8').split('\n').filter(Boolean) };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a call that is out keeps the halo awake, and cancelling it ends that', async t => {
  if (process.platform !== 'win32') return;
  const f = silent(t, 'halo-cancelled-');
  f.send({ id: 1, method: 'tools/call', params: { name: 'computer', arguments: { window: 111 } } });
  await wait(1600);
  assert.ok(f.feed().includes('A'));
  f.send({ method: 'notifications/cancelled', params: { requestId: 1 } });
  await wait(200);
  const beats = f.feed().length;
  await wait(2200);
  assert.equal(f.feed().length, beats);
  await f.close();
});

test('a call that never gets an answer expires', async t => {
  if (process.platform !== 'win32') return;
  // The proxy's clock runs 600 times faster here: five minutes are half a second.
  const clock = 'data:text/javascript,' + encodeURIComponent('const now = Date.now, from = now(); Date.now = () => from + (now() - from) * 600;');
  const f = silent(t, 'halo-expired-', { NODE_OPTIONS: '--import ' + clock });
  f.send({ id: 1, method: 'tools/call', params: { name: 'computer', arguments: { window: 111 } } });
  await wait(1500);
  const beats = f.feed().length;
  await wait(2200);
  assert.equal(f.feed().length, beats);
  await f.close();
});

test('the reply of a stopped batch does not bring the halo back', async t => {
  if (process.platform !== 'win32') return;
  const f = silent(t, 'halo-stopped-reply-');
  f.send({ id: 1, method: 'tools/call', params: { name: 'computer', arguments: { view: 1, actions: [] } } });
  await wait(300);
  writeFileSync(f.files.control, 'STOP\t' + Date.now() + '\n');
  assert.equal(JSON.parse(await f.read()).id, 1);
  await f.close();
  assert.deepEqual(f.feed().filter((line) => line.startsWith('T')), []);
});

test('a RESUME after a STOP lets the next call through', async t => {
  if (process.platform !== 'win32') return;
  const f = silent(t, 'halo-resume-');
  writeFileSync(f.files.control, 'STOP\t' + (Date.now() - 50) + '\nRESUME\t' + Date.now() + '\n');
  f.send({ id: 5, method: 'tools/call', params: { name: 'computer', arguments: { view: 1 } }, reply: { id: 5, result: { content: [] } } });
  assert.equal(JSON.parse(await f.read()).result.isError, undefined);
  await f.close();
});

test('the proxy asks the overlay for PAUSE lines only with CUA_HALO_YIELD=1', async t => {
  if (process.platform !== 'win32') return;
  for (const [yieldMode, expected] of [['', ['T\t111\t0\t\t']], ['1', ['Y', 'T\t111\t0\t\t']]]) {
    const f = silent(t, 'halo-ask-yield-', { CUA_HALO_YIELD: yieldMode });
    f.send({ id: 1, method: 'tools/call', params: { name: 'computer', arguments: { window: 111 } }, reply: { id: 1, result: { content: [] } } });
    await f.read();
    await f.close();
    assert.deepEqual(f.feed(), expected);
  }
});
