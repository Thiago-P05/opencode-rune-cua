// The app half and several windows on one fake host: one sidecar, one state.
// node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function signal() {
  const listeners = [];
  let version = 0;
  return {
    Connect: (fn) => { listeners.push(fn); return { Disconnect() {} }; },
    Fire: (...args) => { version++; for (const fn of listeners) fn(...args); },
    Version: () => version,
  };
}

// Loads app.js and `count` windows. Contract data crosses as a copy and functions as calls, as on the host.
function host(count, stored = {}) {
  const ui = new Proxy({}, { get: (_t, name) => (...args) => ({ ui: name, args }) });
  const original = Module._load;
  Module._load = function (request, ...rest) {
    if (request === '@opencode/plugin') return { defineWindow: (fn) => fn, defineApp: (fn) => fn };
    if (request === '@opencode/ui') return ui;
    return original.call(this, request, ...rest);
  };
  let halves;
  try {
    for (const name of ['app', 'init', 'overlay', 'targets']) delete require.cache[require.resolve('../' + name)];
    halves = { app: require('../app'), window: require('../init') };
  } finally {
    Module._load = original;
  }

  globalThis.task = { delay() {} };
  let value = stored;
  const prefsChanged = signal();
  const prefs = {
    Get: () => value,
    Set: (next) => { value = next; prefsChanged.Fire(next); },
    Version: () => prefsChanged.Version(),
    Changed: prefsChanged,
  };
  const provided = new Map();
  const contractChanged = signal();
  const contracts = {
    Provide: (id, given) => {
      const copy = {};
      for (const [key, item] of Object.entries(given)) {
        copy[key] = typeof item === 'function'
          ? (...args) => structuredClone(item(...args.map((arg) => structuredClone(arg)))) : structuredClone(item);
      }
      provided.set(id, copy);
      contractChanged.Fire('active');
    },
    Use: (id) => ({
      State: () => provided.has(id) ? 'active' : 'pending',
      Get: () => provided.get(id) ?? null,
      Generation: () => contractChanged.Version(),
      Changed: contractChanged,
    }),
  };
  const spawned = [];
  const files = new Map();
  const disposing = signal();
  const common = {
    App: {
      PluginDataDir: () => 'D:\\data',
      ReducedMotion: () => false,
      ReadDataFileAsync: async (name) => files.get(name) ?? null,
      WriteDataFileAsync: async (name, text) => { files.set(name, text); },
    },
    I18n: { T: (key, args) => args ? key + ' ' + Object.values(args).join() : key, Locale: () => ({ id: 'en' }) },
    Store: { Value: () => prefs },
    Contracts: contracts,
    Process: {
      Spawn: (spec) => {
        const handle = {
          spec, lines: [], alive: true, Output: signal(), Exited: signal(),
          Running: () => handle.alive,
          Write: (text) => { handle.lines.push(text.trimEnd()); if (text === 'Q\n') handle.alive = false; return true; },
          Kill: () => { handle.alive = false; },
          say: (word) => handle.Output.Fire('stdout', word),
          take: () => handle.lines.splice(0),
        };
        spawned.push(handle);
        return handle;
      },
    },
  };
  const service = (services) => (name) => {
    if (!(name in services)) throw new Error('no service ' + name);
    return services[name];
  };
  halves.app({ GetService: service(common), Disposing: disposing });
  const windows = [];
  for (let n = 0; n < count; n++) {
    const events = {};
    const spoken = [];
    const badges = [];
    const added = {};
    halves.window({
      GetService: service({
        ...common,
        App: { ...common.App, Announce: (text) => spoken.push(text) },
        Server: { OnEvent: (type) => ({ Connect: (fn) => { events[type] = fn; } }) },
        Sessions: { SetOwner: (id, spec) => badges.push([id, spec?.badge ?? null]) },
        System: { CopyText() {} },
      }),
      CreateSignal: signal,
      Disposing: signal(),
      AddSettingsPage: (spec) => { added.page = spec; },
      AddTitlebarItem: (spec) => { added.pill = spec; },
      AddSlot: (spec) => { added.slot = spec; },
      AddMenuItem() {},
      AddCommand() {},
    });
    windows.push({ events, spoken, badges, ...added });
  }
  // Every window of the process hears every server event.
  const emit = (type, data) => { for (const w of windows) w.events[type]({ serverId: 'srv', data }); };
  let calls = 0;
  const call = (name, input, sessionID = 's1') => {
    const id = 'c' + ++calls;
    emit('session.tool.input.started', { id, sessionID, name });
    emit('session.tool.called', { id, sessionID, input });
    return (content) => emit('session.tool.success', { id, sessionID, content });
  };
  return { windows, spawned, files, prefs, emit, call, contractChanged };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test('two windows share one overlay and count each call once', () => {
  const h = host(2);
  h.call('cua_click', { pid: 7, window_id: 77 })([{ type: 'text', text: 'ok' }]);
  assert.equal(h.spawned.length, 1);
  assert.deepEqual(h.spawned[0].take(), ['T\t77\t7']);
  for (const w of h.windows) {
    assert.equal(w.pill.show().pressed, true);
    assert.deepEqual(w.badges, [['s1', 'cua']]);
  }
  assert.equal(h.windows.flatMap((w) => w.spoken).length, 1, 'said once, not once per window');
});

test('the pill, the chip and the badge go when the overlay fades, and the next call brings all back', () => {
  const h = host(1);
  const [w] = h.windows;
  h.call('cua_click', { pid: 7, window_id: 77 });
  const [overlay] = h.spawned;
  overlay.say('shown');
  overlay.take();
  overlay.say('idle');
  assert.equal(w.pill.show(), null);
  assert.equal(w.slot.render({}, {}), null);
  assert.deepEqual(w.badges.at(-1), ['s1', null]);
  // A call without a window of its own: the overlay forgot the target, so it is named again.
  h.call('cua-driver_computer', { view: 1, actions: [] });
  assert.deepEqual(overlay.take(), ['T\t77\t7', 'A']);
  assert.equal(w.pill.show().pressed, true);
  // The same window named again is always sent; the overlay knows whether it is news.
  h.call('cua_click', { pid: 7, window_id: 77 });
  assert.deepEqual(overlay.take(), ['T\t77\t7']);
});

test('an overlay that says nothing (an older one) leaves the pill to the calls', () => {
  const h = host(1);
  h.call('cua_click', { pid: 7, window_id: 77 });
  assert.equal(h.windows[0].pill.show().pressed, true);
  h.call('cua_end_session', {});
  assert.deepEqual(h.spawned[0].take(), ['T\t77\t7', 'H']);
  assert.equal(h.windows[0].pill.show(), null);
});

test('Esc twice hides the pill, and writing to that session ends the STOP', async () => {
  const h = host(1);
  h.call('cua_click', { pid: 7, window_id: 77 });
  h.spawned[0].say('stopped');
  assert.equal(h.windows[0].pill.show(), null);
  h.emit('session.prompted', { sessionID: 'other' });
  await settled();
  assert.equal(h.files.get('control.txt'), undefined);
  h.emit('session.prompted', { sessionID: 's1' });
  await settled();
  assert.match(h.files.get('control.txt'), /^RESUME\t\d+\n$/);
});

test('a new user message resumes the stopped session, whichever event carries it', async () => {
  const h = host(1);
  h.call('cua_click', { pid: 7, window_id: 77 });
  h.spawned[0].say('stopped');
  h.emit('session.user.message', { sessionID: 's1', messageID: 'm1', text: 'go on' });
  await settled();
  assert.match(h.files.get('control.txt'), /^RESUME\t\d+\n$/);
  h.files.delete('control.txt');
  h.emit('session.inbox.enqueued', { sessionID: 's1', item: { type: 'assistant' } });
  await settled();
  assert.equal(h.files.get('control.txt'), undefined);
  h.emit('session.inbox.enqueued', { sessionID: 's1', item: { type: 'user', payload: { text: 'go on' } } });
  await settled();
  assert.match(h.files.get('control.txt'), /^RESUME\t\d+\n$/);
});

test('only the end of the session that drives the halo hides it', () => {
  const h = host(1);
  h.call('cua_click', { pid: 7, window_id: 77 });
  h.spawned[0].take();
  h.emit('session.deleted', { sessionID: 'other' });
  h.emit('session.idle', { sessionID: 'other', error: 'boom' });
  assert.deepEqual(h.spawned[0].take(), []);
  h.emit('session.deleted', { sessionID: 's1' });
  assert.deepEqual(h.spawned[0].take(), ['H']);
});

test('only a new look restarts the overlay, and the halo comes back', () => {
  const h = host(2);
  h.call('cua_click', { pid: 7, window_id: 77 });
  h.prefs.Set({ titlebar: 'always', showComposerChip: false });
  assert.equal(h.spawned.length, 1);
  assert.deepEqual(h.spawned[0].take(), ['T\t77\t7']);
  h.prefs.Set({ palette: 'rose' });
  assert.equal(h.spawned.length, 2);
  assert.deepEqual(h.spawned[0].take(), ['Q']);
  assert.deepEqual(h.spawned[1].take(), ['T\t77\t7']);
  assert.ok(h.spawned[1].spec.args.includes('F472B6'));
  h.prefs.Set({ enabled: false });
  assert.deepEqual(h.spawned[1].take(), ['Q']);
});

test('nothing is published while nothing visible changes', () => {
  const h = host(2);
  const finish = h.call('cua_click', { pid: 7, window_id: 77 });
  const before = h.contractChanged.Version();
  finish([{ type: 'text', text: 'ok' }]);
  for (let n = 0; n < 20; n++) h.call('cua_click', { pid: 7, window_id: 77 })([]);
  h.call('read', { path: 'x' })([]);
  assert.equal(h.contractChanged.Version(), before);
});

test('memoized surfaces rebuild when the halo, the preferences or the scheme change, and not otherwise', () => {
  const h = host(1);
  const [w] = h.windows;
  const cache = new Map();
  let builds = 0;
  const view = {
    dark: true,
    Memo: (key, version, build) => {
      if (cache.get(key)?.version !== version) {
        builds++;
        cache.set(key, { version, node: build() });
      }
      return cache.get(key).node;
    },
  };
  const draw = () => [w.page.render(view), w.slot.render(view, { compact: false })];
  const changes = (act) => { const before = builds; act(); draw(); return builds - before; };
  draw();
  assert.equal(changes(() => {}), 0);
  assert.equal(changes(() => h.call('cua_click', { pid: 7, window_id: 77 })), 2);
  assert.ok(draw()[1]);
  assert.equal(changes(() => h.call('cua_click', { pid: 7, window_id: 77 })), 0);
  assert.equal(changes(() => h.prefs.Set({ showComposerChip: false })), 2);
  assert.equal(draw()[1], null);
  assert.equal(changes(() => { view.dark = false; }), 2);
});

test('Stop keeps the control file short', async () => {
  const h = host(1);
  h.files.set('control.txt', 'PAUSE\t1\n'.repeat(1000));
  h.call('cua_click', { pid: 7, window_id: 77 });
  await h.windows[0].pill.run();
  const lines = h.files.get('control.txt').trimEnd().split('\n');
  assert.equal(lines.length, 32);
  assert.match(lines.at(-1), /^STOP\t\d+$/);
});
