import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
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
    ? 'T\t99\t9\t\t|A|T\t0\t5\t\t|T\t55\t5\t\t|H' : '');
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
