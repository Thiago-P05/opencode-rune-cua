// The plugin's own Settings page and the titlebar pill's three modes, with a fake host.
// node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const INIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'init.js');

// ui.* calls become plain records, so a render can be searched by id and its controls pressed.
const ui = new Proxy({}, {
  get: (_t, name) => (...args) => ({ ui: name, args }),
});
const pluginApi = { defineWindow: (fn) => fn };

function load(stored) {
  const original = Module._load;
  Module._load = function (request, ...rest) {
    if (request === '@opencode/plugin') return pluginApi;
    if (request === '@opencode/ui') return ui;
    return original.call(this, request, ...rest);
  };
  try {
    delete require.cache[INIT];
    const define = require(INIT);
    let value = { ...stored };
    let version = 0;
    const prefs = {
      Get: () => value,
      Set: (next) => { value = next; version++; },
      Version: () => version,
      Changed: { Connect() {} },
    };
    const added = { settings: [], pages: [], titlebar: [] };
    const services = {
      App: {},
      I18n: { T: (key) => key },
      Process: {},
      Server: {},
      Store: { Value: (_name, defaults) => { value = { ...defaults, ...stored }; return prefs; } },
      System: { CopyText() {} },
    };
    const ctx = {
      GetService: (name) => {
        if (!(name in services)) throw new Error('no service ' + name);
        return services[name];
      },
      CreateSignal: () => ({ Version: () => 0, Fire() {} }),
      Disposing: { Connect() {} },
      AddSetting: (spec) => added.settings.push(spec),
      AddSettingsPage: (spec) => added.pages.push(spec),
      AddTitlebarItem: (spec) => added.titlebar.push(spec),
      AddSlot() {},
      AddMenuItem() {},
      AddCommand() {},
    };
    define(ctx);
    return { added, prefs: () => value };
  } finally {
    Module._load = original;
  }
}

// Every settingsRow in a render, keyed by its id, with its control.
function rows(node, out = {}) {
  if (Array.isArray(node)) {
    for (const child of node) rows(child, out);
  } else if (node && typeof node === 'object') {
    if (node.ui === 'settingsRow') out[node.args[0].id] = node.args[1];
    for (const arg of node.args ?? []) rows(arg, out);
  }
  return out;
}

test('settings live on their own page, not in the Extensions list', () => {
  const { added } = load({});
  assert.equal(added.settings.length, 0);
  assert.equal(added.pages.length, 1);
  const page = added.pages[0];
  assert.equal(page.id, 'computer-use');
  const found = rows(page.render({}));
  for (const entry of page.entries) assert.ok(found[entry.id], 'entry without a row: ' + entry.id);
  assert.deepEqual(Object.keys(found).sort(), page.entries.map((e) => e.id).sort());
});

test('the titlebar select stores always, active or never', () => {
  const host = load({});
  const select = rows(host.added.pages[0].render({})).titlebar;
  assert.equal(select.ui, 'select');
  assert.equal(select.args[0].value, 'active');
  assert.deepEqual(select.args[0].options.map((o) => o.value), ['always', 'active', 'never']);
  select.args[0].onChange({ value: 'never' });
  assert.equal(host.prefs().titlebar, 'never');
  select.args[0].onChange({ value: 'bogus' });
  assert.equal(host.prefs().titlebar, 'never');
});

test('the old showTitlebar switch migrates: on is always, off is while driving', () => {
  const on = load({ showTitlebar: true, titlebar: undefined });
  assert.equal(rows(on.added.pages[0].render({})).titlebar.args[0].value, 'always');
  const off = load({ showTitlebar: false, titlebar: undefined });
  assert.equal(rows(off.added.pages[0].render({})).titlebar.args[0].value, 'active');
});

test('the pill follows its mode while nothing is being driven', () => {
  const show = (titlebar) => load({ titlebar }).added.titlebar[0].show();
  assert.equal(show('never'), null);
  assert.equal(show('active'), null);
  assert.equal(show('always').label, 'titlebar.idle');
  assert.equal(load({ titlebar: 'always', enabled: false }).added.titlebar[0].show().label, 'titlebar.off');
});
