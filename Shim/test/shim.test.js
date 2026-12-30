'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApi } = require('../webext-shim.js');

const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '../../Data/api-support.json'), 'utf8'));

// Builds a surface like Registry::surface_json, but without permission or manifest-version filtering.
function fullSurface() {
  const surface = {};
  for (const [ns, def] of Object.entries(registry.namespaces)) {
    const entry = { functions: [], events: [], properties: [] };
    for (const [kind, key] of [['functions', 'functions'], ['events', 'events'], ['properties', 'properties']]) {
      for (const list of Object.values(def[kind] || {})) entry[key].push(...list);
    }
    surface[ns] = entry;
  }
  return surface;
}

function make({ mv = 3, surface, bridge } = {}) {
  const calls = [];
  const defaultBridge = {
    call: async (name, args) => { calls.push({ name, args }); return { echoed: name }; },
    callSync: (name, args) => { calls.push({ name, args, sync: true }); return `sync:${name}`; },
  };
  const init = {
    id: 'abcdefghijklmnopabcdefghijklmnop',
    baseUrl: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/',
    manifest: { manifest_version: mv, name: 'T', version: '1' },
    uiLanguage: 'en-US',
    syncFunctions: registry.sync_functions,
    surface: surface || fullSurface(),
  };
  return { api: createApi(init, bridge || defaultBridge, { console: { error() {}, warn() {} } }), calls, init };
}

test('every function in the registry becomes callable on both objects', () => {
  const { api } = make();
  for (const [ns, def] of Object.entries(registry.namespaces)) {
    for (const list of Object.values(def.functions || {})) {
      for (const fn of list) {
        for (const obj of [api.browser, api.chrome]) {
          let cur = obj[ns];
          assert.ok(cur, `${ns} missing`);
          const parts = fn.split('.');
          for (const p of parts.slice(0, -1)) { cur = cur[p]; assert.ok(cur, `${ns}.${p}`); }
          assert.equal(typeof cur[parts.at(-1)], 'function', `${ns}.${fn}`);
        }
      }
    }
  }
});

test('every event in the registry has the listener API', () => {
  const { api } = make();
  for (const [ns, def] of Object.entries(registry.namespaces)) {
    for (const list of Object.values(def.events || {})) {
      for (const ev of list) {
        let cur = api.chrome[ns];
        for (const p of ev.split('.')) cur = cur[p];
        for (const m of ['addListener', 'removeListener', 'hasListener', 'hasListeners']) assert.equal(typeof cur[m], 'function', `${ns}.${ev}.${m}`);
      }
    }
  }
});

test('registry properties marked implemented exist in the shim', () => {
  const { api, init } = make();
  const implemented = [];
  for (const [ns, def] of Object.entries(registry.namespaces)) {
    for (const [status, list] of Object.entries((def.properties || {}))) {
      if (status === 'implemented' || status === 'partial') for (const p of list) implemented.push(`${ns}.${p}`);
    }
  }
  assert.ok(implemented.includes('runtime.id') && implemented.includes('runtime.lastError'));
  for (const full of implemented) {
    const [ns, ...rest] = full.split('.');
    let cur = api.chrome[ns];
    for (const p of rest.slice(0, -1)) cur = cur[p];
    assert.ok(rest.at(-1) in cur, `${full} is marked implemented but the shim does not define it`);
  }
  assert.equal(api.chrome.runtime.id, init.id);
  assert.equal(api.browser.runtime.id, init.id);
});

test('sync functions listed in the registry are all provided synchronously', () => {
  const { api, calls } = make();
  assert.equal(api.chrome.i18n.getMessage('hi', ['x']), 'sync:i18n.getMessage');
  assert.deepEqual(calls.at(-1), { name: 'i18n.getMessage', args: ['hi', ['x']], sync: true });
  assert.equal(api.chrome.runtime.getURL('/a/b.html'), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/a/b.html');
  assert.equal(api.browser.runtime.getURL('a.html'), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/a.html');
  assert.equal(api.chrome.runtime.getManifest().name, 'T');
  assert.equal(api.chrome.i18n.getUILanguage(), 'en-US');
  assert.equal(api.chrome.extension.getURL('x'), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/x');
  for (const f of registry.sync_functions) {
    const [ns, ...rest] = f.split('.');
    assert.equal(typeof api.chrome[ns][rest.join('.')], 'function', f);
  }
});

test('browser.* is promise based', async () => {
  const { api, calls } = make();
  const result = await api.browser.storage.local.get('k');
  assert.deepEqual(result, { echoed: 'storage.local.get' });
  assert.deepEqual(calls.at(-1), { name: 'storage.local.get', args: ['k'] });
  // Trailing undefined arguments are dropped so optional parameters behave.
  await api.browser.alarms.create('a', { delayInMinutes: 1 }, undefined);
  assert.deepEqual(calls.at(-1).args, ['a', { delayInMinutes: 1 }]);
  // Unlike chrome.*, browser.* returns promises in MV2 too, also for settings.
  const mv2 = make({ mv: 2 });
  assert.deepEqual(await mv2.api.browser.tabs.get(1), { echoed: 'tabs.get' });
  assert.deepEqual(await mv2.api.browser.privacy.network.networkPredictionEnabled.get({}), { echoed: '__setting.get' });
});

test('browser.* takes a trailing callback, as in Firefox', async () => {
  let fail = false;
  const calls = [];
  const bridge = { call: async (name, args) => { calls.push({ name, args }); if (fail) throw new Error('boom'); return { id: 7 }; }, callSync() {} };
  // Both manifest versions: uBlock Origin for Firefox is MV2 and calls browser.tabs.create(details, callback).
  for (const mv of [2, 3]) {
    const { api } = make({ mv, bridge });
    const lastError = () => api.browser.runtime.lastError && api.browser.runtime.lastError.message;
    const invocations = [
      ['tabs.create', [{ url: 'dashboard.html' }], (cb) => api.browser.tabs.create({ url: 'dashboard.html' }, cb)],
      ['__setting.get', ['privacy.network.networkPredictionEnabled', {}], (cb) => api.browser.privacy.network.networkPredictionEnabled.get({}, cb)],
    ];
    for (const [name, args, invoke] of invocations) {
      const run = () => new Promise((resolve) => {
        const returned = invoke((result) => resolve({ returned, result, error: lastError() }));
      });
      fail = false;
      assert.deepEqual(await run(), { returned: undefined, result: { id: 7 }, error: undefined });
      assert.deepEqual(calls.at(-1), { name, args }, 'the callback is not sent to the host');
      fail = true;
      assert.deepEqual(await run(), { returned: undefined, result: undefined, error: 'boom' });
      await new Promise((r) => setImmediate(r));
      assert.equal(lastError(), undefined, 'lastError must be cleared after the callback');
    }
  }
});

test('browser.* messaging hands its callback the unwrapped response', async () => {
  let fail = false;
  const calls = [];
  const bridge = { call: async (name, args) => { calls.push({ name, args }); if (fail) throw new Error('boom'); return { response: 9 }; }, callSync() {} };
  const { api } = make({ mv: 2, bridge });
  for (const [name, args] of [['runtime.sendMessage', ['hi']], ['tabs.sendMessage', [5, 'hi']]]) {
    const [ns, fn] = name.split('.');
    const send = () => new Promise((resolve) => {
      api.browser[ns][fn](...args, (response) => resolve({ response, error: api.browser.runtime.lastError && api.browser.runtime.lastError.message }));
    });
    fail = false;
    assert.deepEqual(await send(), { response: 9, error: undefined });
    assert.deepEqual(calls.at(-1), { name, args });
    fail = true;
    assert.deepEqual(await send(), { response: undefined, error: 'boom' });
  }
});

test('chrome.* callback style delivers results and sets lastError', async () => {
  let fail = false;
  const bridge = { call: async () => { if (fail) throw new Error('boom'); return 42; }, callSync() {} };
  const { api } = make({ bridge });

  const ok = await new Promise((resolve) => api.chrome.storage.local.get('k', (r) => resolve({ r, err: api.chrome.runtime.lastError })));
  assert.deepEqual(ok, { r: 42, err: undefined });

  fail = true;
  const bad = await new Promise((resolve) => api.chrome.storage.local.get('k', (r) => resolve({ r, err: api.chrome.runtime.lastError && api.chrome.runtime.lastError.message })));
  assert.deepEqual(bad, { r: undefined, err: 'boom' });
  await new Promise((r) => setImmediate(r));
  assert.equal(api.chrome.runtime.lastError, undefined, 'lastError must be cleared after the callback');
  // Without a callback, browser.* rejects instead of setting lastError.
  await assert.rejects(api.browser.storage.local.get('k'), /boom/);
});

test('chrome.* without a callback returns a promise only in MV3', async () => {
  const mv3 = make({ mv: 3 });
  assert.ok(mv3.api.chrome.storage.local.get('k') instanceof Promise);
  const mv2 = make({ mv: 2 });
  assert.equal(mv2.api.chrome.storage.local.get('k'), undefined);
  assert.equal(mv2.calls.at(-1).name, 'storage.local.get', 'the call must still be made');
});

test('listener exceptions in callbacks do not escape or wedge lastError', async () => {
  const errors = [];
  const bridge = { call: async () => { throw new Error('x'); }, callSync() {} };
  const init = { id: 'i', baseUrl: 'b/', manifest: { manifest_version: 3 }, uiLanguage: 'en', syncFunctions: [], surface: { storage: { functions: ['local.get'], events: [], properties: [] }, runtime: { functions: [], events: [], properties: ['id', 'lastError'] } } };
  const api = createApi(init, bridge, { console: { error: (...a) => errors.push(a) } });
  await new Promise((resolve) => api.chrome.storage.local.get('k', () => { setImmediate(resolve); throw new Error('callback bug'); }));
  assert.equal(errors.length, 1);
  assert.equal(api.chrome.runtime.lastError, undefined);
});

test('namespaces without permission are absent', () => {
  const surface = { runtime: { functions: ['getURL'], events: [], properties: ['id', 'lastError'] } };
  const { api } = make({ surface });
  assert.equal(api.chrome.storage, undefined);
  assert.equal(api.browser.tabs, undefined);
  assert.equal(typeof api.chrome.runtime.getURL, 'function');
});

test('events: add/remove/has and dispatch', () => {
  const { api } = make();
  const seen = [];
  const a = (...x) => seen.push(['a', ...x]);
  const b = () => { throw new Error('bad listener'); };
  api.chrome.storage.onChanged.addListener(a);
  api.browser.storage.onChanged.addListener(b); // Same underlying event as chrome.*.
  assert.ok(api.chrome.storage.onChanged.hasListener(a));
  assert.ok(api.chrome.storage.onChanged.hasListeners());
  assert.equal(api.dispatchEvent('storage.onChanged', [{ k: { newValue: 1 } }, 'local']), 2);
  assert.deepEqual(seen, [['a', { k: { newValue: 1 } }, 'local']]);
  api.chrome.storage.onChanged.removeListener(a);
  assert.ok(!api.chrome.storage.onChanged.hasListener(a));
  assert.equal(api.dispatchEvent('no.such.event', []), 0);
  assert.throws(() => api.chrome.storage.onChanged.addListener('nope'), TypeError);
});

test('aliases: browserAction and menus', () => {
  const { api } = make();
  assert.equal(api.chrome.browserAction, api.chrome.action);
  assert.equal(api.chrome.menus, api.chrome.contextMenus);
});

test('onMessage: sendResponse, return true, promise and unhandled', async () => {
  const { api } = make();
  const l = api.chrome.runtime.onMessage;

  assert.deepEqual(await api.deliverMessage({ a: 1 }, {}), { hasListeners: false, handled: false, response: undefined });

  const sync = (m, s, send) => { send({ got: m }); };
  l.addListener(sync);
  assert.deepEqual(await api.deliverMessage('hi', {}), { hasListeners: true, handled: true, response: { got: 'hi' } });
  l.removeListener(sync);

  const later = (m, s, send) => { setTimeout(() => send('late'), 5); return true; };
  l.addListener(later);
  assert.deepEqual(await api.deliverMessage('x', {}), { hasListeners: true, handled: true, response: 'late' });
  l.removeListener(later);

  const prom = async (m) => `promised ${m}`;
  l.addListener(prom);
  assert.deepEqual(await api.deliverMessage('y', {}), { hasListeners: true, handled: true, response: 'promised y' });
  l.removeListener(prom);

  // A throwing listener is skipped; a listener returning nothing leaves the message unhandled.
  l.addListener(() => { throw new Error('x'); });
  l.addListener(() => undefined);
  assert.deepEqual(await api.deliverMessage('z', {}), { hasListeners: true, handled: false, response: undefined });
});

test('constants are defined where the namespace is visible', () => {
  const { api } = make();
  assert.equal(api.chrome.tabs.TAB_ID_NONE, -1);
  assert.equal(api.browser.windows.WINDOW_ID_CURRENT, -2);
  assert.equal(api.chrome.storage.sync.QUOTA_BYTES, 102400);
  assert.equal(api.chrome.storage.local.QUOTA_BYTES, 10485760);
  // Constants are read-only and do not collide with the functions of the same object.
  assert.throws(() => { 'use strict'; api.chrome.tabs.TAB_ID_NONE = 5; }, TypeError);
  assert.equal(typeof api.chrome.storage.sync.get, 'function');
  const { api: limited } = make({ surface: { runtime: { functions: [], events: [], properties: [] } } });
  assert.equal(limited.chrome.tabs, undefined);
});

test('enum objects use the browsers\' key names', () => {
  const { api } = make();
  assert.equal(api.chrome.runtime.PlatformOs.MAC, 'mac');
  assert.equal(api.chrome.runtime.PlatformArch.X86_64, 'x86-64');
  assert.equal(api.chrome.tabs.TabStatus.COMPLETE, 'complete');
  assert.equal(api.chrome.windows.WindowState.LOCKED_FULLSCREEN, 'locked-fullscreen');
  assert.equal(api.chrome.tabs.ZoomSettingsScope.PER_ORIGIN, 'per-origin');
  // Enums are frozen.
  assert.throws(() => { 'use strict'; api.chrome.runtime.PlatformOs.MAC = 'x'; }, TypeError);
});

test('contextMenus.create returns the id at once, names unnamed items, and runs onclick in its own context', async () => {
  const { api, calls } = make();
  const clicks = [];
  const named = api.chrome.contextMenus.create({ id: 'look-up', title: 'Look up', onclick: (info, tab) => clicks.push([info.menuItemId, tab.id]) });
  assert.equal(named, 'look-up');
  const unnamed = api.browser.menus.create({ title: 'Other' }, () => {});
  assert.equal(typeof unnamed, 'number');
  await Promise.resolve();
  assert.equal(calls[0].name, 'contextMenus.create');
  assert.equal(calls[0].args[0].onclick, undefined, 'functions do not cross to the browser');
  assert.equal(calls[1].args[0].__generatedId, true);
  api.dispatchEvent('contextMenus.onClicked', [{ menuItemId: 'look-up' }, { id: 4 }]);
  api.dispatchEvent('contextMenus.onClicked', [{ menuItemId: unnamed }, { id: 4 }]);
  assert.deepEqual(clicks, [['look-up', 4]]);
});

test('contextMenus.create reports errors through lastError in its callback', async () => {
  const { api } = make({ bridge: { call: async () => { throw new Error('Cannot create item with duplicate id x'); }, callSync() {} } });
  let seen;
  api.chrome.contextMenus.create({ id: 'x', title: 'X' }, () => { seen = api.chrome.runtime.lastError && api.chrome.runtime.lastError.message; });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(seen, 'Cannot create item with duplicate id x');
});

test('setIcon sends ImageData as base64 RGBA, and executeScript sends func as source', async () => {
  const { api, calls } = make();
  const pixels = { width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255]) };
  await api.browser.action.setIcon({ imageData: pixels, tabId: 3 });
  await api.chrome.action.setIcon({ imageData: { 16: pixels } });
  assert.deepEqual(calls[0].args[0], { imageData: { width: 1, height: 1, data: '/wAA/w==' }, tabId: 3 });
  assert.deepEqual(calls[1].args[0].imageData['16'], { width: 1, height: 1, data: '/wAA/w==' });
  await api.chrome.scripting.executeScript({ target: { tabId: 1 }, func: function add(a, b) { return a + b; }, args: [1, 2] });
  assert.equal(calls[2].args[0].__funcSource, 'function add(a, b) { return a + b; }');
  assert.equal(calls[2].args[0].func, undefined);
  assert.deepEqual(calls[2].args[0].args, [1, 2]);
});

test('webRequest listeners register with the core and blocking ones answer', async () => {
  const { api, calls } = make({ mv: 2 });
  const seen = [];
  const blocker = (details) => { seen.push(details.url); return { cancel: details.url.includes('ads') }; };
  api.chrome.webRequest.onBeforeRequest.addListener(blocker, { urls: ['<all_urls>'] }, ['blocking']);
  assert.deepEqual(calls[0], { name: '__webRequest.addListener', args: ['webRequest.onBeforeRequest', 1, { urls: ['<all_urls>'] }, ['blocking']] });
  assert.ok(api.browser.webRequest.onBeforeRequest.hasListener(blocker), 'browser.* and chrome.* share the event');
  assert.throws(() => api.chrome.webRequest.onBeforeRequest.addListener(() => {}), /urls/);

  api.handleHostMessage({ type: 'webRequest', event: 'webRequest.onBeforeRequest', listenerId: 1, replyTo: 5, details: { url: 'https://ads.test/' } });
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), { name: '__webRequest.reply', args: [5, 1, { cancel: true }] });

  // Firefox style: a promise.
  api.browser.webRequest.onHeadersReceived.addListener(async () => ({ responseHeaders: [] }), { urls: ['<all_urls>'] }, ['blocking']);
  api.handleHostMessage({ type: 'webRequest', event: 'webRequest.onHeadersReceived', listenerId: 2, replyTo: 6, details: { url: 'https://a.test/' } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.at(-1), { name: '__webRequest.reply', args: [6, 2, { responseHeaders: [] }] });

  // Chrome's asyncBlocking: the answer goes to a callback, later.
  let later;
  api.chrome.webRequest.onAuthRequired.addListener((details, done) => { later = done; }, { urls: ['<all_urls>'] }, ['asyncBlocking']);
  const before = calls.length;
  api.handleHostMessage({ type: 'webRequest', event: 'webRequest.onAuthRequired', listenerId: 3, replyTo: 7, details: { url: 'https://a.test/' } });
  assert.equal(calls.length, before, 'nothing is answered until the callback runs');
  later({ authCredentials: { username: 'u', password: 'p' } });
  assert.deepEqual(calls.at(-1).args, [7, 3, { authCredentials: { username: 'u', password: 'p' } }]);

  // Observers are not asked for an answer; a listener that was removed answers "no opinion".
  const count = calls.length;
  api.handleHostMessage({ type: 'webRequest', event: 'webRequest.onBeforeRequest', listenerId: 1, replyTo: null, details: { url: 'https://b.test/' } });
  assert.equal(calls.length, count);
  assert.deepEqual(seen, ['https://ads.test/', 'https://b.test/']);
  api.chrome.webRequest.onBeforeRequest.removeListener(blocker);
  assert.deepEqual(calls.at(-1), { name: '__webRequest.removeListener', args: ['webRequest.onBeforeRequest', 1] });
  api.handleHostMessage({ type: 'webRequest', event: 'webRequest.onBeforeRequest', listenerId: 1, replyTo: 8, details: { url: 'https://c.test/' } });
  assert.deepEqual(calls.at(-1), { name: '__webRequest.reply', args: [8, 1, null] });
});

test('webNavigation listeners can filter by URL', () => {
  const { api } = make();
  const all = [];
  const filtered = [];
  api.chrome.webNavigation.onCompleted.addListener((d) => all.push(d.url));
  api.chrome.webNavigation.onCompleted.addListener((d) => filtered.push(d.url), {
    url: [{ hostSuffix: '.example.com', pathPrefix: '/docs' }, { urlMatches: '^https://exact\\.test/$' }, { schemes: ['ftp'], ports: [[2000, 3000]] }],
  });
  const urls = ['https://www.example.com/docs/a', 'https://www.example.com/other', 'https://example.com/docs', 'https://exact.test/',
    'https://exact.test/x', 'ftp://files.test:2121/', 'ftp://files.test/'];
  for (const url of urls) api.dispatchEvent('webNavigation.onCompleted', [{ url }]);
  assert.deepEqual(all, urls);
  assert.deepEqual(filtered, ['https://www.example.com/docs/a', 'https://example.com/docs', 'https://exact.test/', 'ftp://files.test:2121/']);
});

test('declarativeNetRequest constants are there', () => {
  const { api } = make();
  assert.equal(api.chrome.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES, 30000);
  assert.equal(api.browser.declarativeNetRequest.SESSION_RULESET_ID, '_session');
  assert.equal(api.chrome.tabGroups.TAB_GROUP_ID_NONE, -1);
  assert.equal(api.browser.sessions.MAX_SESSION_RESULTS, 25);
});

test('privacy and browserSettings expose BrowserSetting objects and omnibox passes suggest', async () => {
  const { api, calls } = make();
  assert.equal(typeof api.chrome.privacy.network.networkPredictionEnabled.get, 'function');
  assert.equal(typeof api.browser.browserSettings.cacheEnabled.set, 'function');
  await api.browser.privacy.network.networkPredictionEnabled.set({ value: false });
  assert.deepEqual(calls.at(-1), { name: '__setting.set', args: ['privacy.network.networkPredictionEnabled', { value: false }] });
  await api.browser.browserSettings.colorManagement.mode.get({});
  assert.deepEqual(calls.at(-1), { name: '__setting.get', args: ['browserSettings.colorManagement.mode', {}] });

  api.chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    suggest([{ content: `${text}-1`, description: 'First' }]);
  });
  api.dispatchEvent('omnibox.onInputChanged', ['hello']);
  assert.deepEqual(calls.at(-1), { name: '__omnibox.suggest', args: [[{ content: 'hello-1', description: 'First' }]] });
  assert.equal(api.chrome.extension.lastError, undefined);
});
