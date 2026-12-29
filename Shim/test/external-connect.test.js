'use strict';
// Tests Shim/external-connect.js (webpage chrome.runtime.sendMessage / connect) and Shim/webext-shim.js
// (runtime.onMessageExternal / runtime.onConnectExternal).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const shim = require('../webext-shim.js');

function loadExternal(answers) {
  const calls = [];
  let handler = null;
  const bridge = {
    contextInit: () => JSON.stringify({ contextId: 55 }),
    call: (name, argsJson) => {
      const args = JSON.parse(argsJson);
      calls.push({ name, args });
      const answer = answers[name];
      if (answer instanceof Error) return Promise.reject(answer.message);
      if (typeof answer === 'string' && answer.startsWith('ERR:')) return Promise.reject(answer.slice(4));
      try {
        const value = typeof answer === 'function' ? answer(...args) : answer;
        return Promise.resolve(value === undefined ? '' : JSON.stringify(value));
      } catch (e) {
        return Promise.reject(e && e.message ? e.message : String(e));
      }
    },
    setMessageHandler: (fn) => {
      handler = fn;
    },
  };
  const window = { console, Promise, JSON, Object, Map, Set, Array, String, Error, TypeError };
  window.window = window;
  vm.createContext(window);
  const program = vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'external-connect.js'), 'utf8'), window);
  program(bridge);
  return { window, calls, deliver: (message) => handler(JSON.stringify(message)) };
}

test('external-connect: sendMessage callback, promise, lastError, and argument validation', async () => {
  const { window, calls } = loadExternal({
    'runtime.sendMessage': (extId, msg) => {
      if (extId === 'missing') throw new Error('Could not establish connection.');
      if (msg && msg.noReply) return {};
      return { response: { ok: true, echo: msg } };
    },
  });
  const { chrome } = window;
  assert.equal(chrome.runtime.id, undefined);
  assert.throws(() => chrome.runtime.sendMessage({ hi: 1 }), TypeError);

  const cbResult = await new Promise((resolve) =>
    chrome.runtime.sendMessage('ghmbeldphafepmbegfdlkpapadhbakde', { type: 'fork' }, (res) =>
      resolve([res, chrome.runtime.lastError]),
    ),
  );
  assert.deepEqual(cbResult[0], { ok: true, echo: { type: 'fork' } });
  assert.equal(cbResult[1], undefined);
  assert.equal(calls[0].name, 'runtime.sendMessage');

  const promResult = await chrome.runtime.sendMessage('ghmbeldphafepmbegfdlkpapadhbakde', { type: 'probe' });
  assert.deepEqual(promResult, { ok: true, echo: { type: 'probe' } });

  const noReply = await chrome.runtime.sendMessage('ghmbeldphafepmbegfdlkpapadhbakde', { noReply: true });
  assert.equal(noReply, undefined);

  const errSeen = await new Promise((resolve) =>
    chrome.runtime.sendMessage('missing', { type: 'fork' }, (res) => resolve([res, chrome.runtime.lastError])),
  );
  assert.equal(errSeen[0], undefined);
  assert.match(errSeen[1].message, /Could not establish connection/);
  assert.equal(chrome.runtime.lastError, undefined);
});

test('external-connect: connect port messaging and disconnect', async () => {
  const { window, calls, deliver } = loadExternal({
    'runtime.connect': { portId: '55.1' },
    '__bus.post': null,
    '__bus.disconnect': null,
  });
  const { chrome } = window;
  const port = chrome.runtime.connect('ghmbeldphafepmbegfdlkpapadhbakde', { name: 'pass' });
  assert.equal(port.name, 'pass');
  assert.equal(calls[0].name, 'runtime.connect');
  assert.deepEqual(calls[0].args, ['ghmbeldphafepmbegfdlkpapadhbakde', { name: 'pass' }, '55.1']);

  const received = [];
  port.onMessage.addListener((m) => received.push(m));
  deliver({ kind: 'envelope', envelope: { type: 'port_message', portId: '55.1', message: { hello: 1 } } });
  assert.deepEqual(received, [{ hello: 1 }]);

  port.postMessage({ reply: 2 });
  assert.deepEqual(calls.at(-1), { name: '__bus.post', args: ['55.1', { reply: 2 }] });

  let disconnected = false;
  let disconnectError;
  port.onDisconnect.addListener(() => {
    disconnected = true;
    disconnectError = chrome.runtime.lastError;
  });
  deliver({ kind: 'envelope', envelope: { type: 'port_disconnect', portId: '55.1', error: 'gone' } });
  assert.equal(disconnected, true);
  assert.equal(disconnectError.message, 'gone');
  assert.equal(chrome.runtime.lastError, undefined);
});

test('webext-shim: external_message and external_connect route to onMessageExternal and onConnectExternal', async () => {
  const bridgeCalls = [];
  const api = shim.createApi(
    {
      id: 'ghmbeldphafepmbegfdlkpapadhbakde',
      baseUrl: 'chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde/',
      manifest: { manifest_version: 3, name: 'Pass', version: '1.0' },
      uiLanguage: 'en-US',
      contextId: 1,
      surface: {
        runtime: {
          functions: ['sendMessage', 'connect'],
          events: ['onMessage', 'onMessageExternal', 'onConnect', 'onConnectExternal'],
          properties: ['id', 'lastError'],
        },
      },
    },
    {
      call: (name, args) => {
        bridgeCalls.push({ name, args });
        return Promise.resolve(null);
      },
      callSync: () => null,
    },
  );

  let internalCalled = false;
  api.chrome.runtime.onMessage.addListener(() => {
    internalCalled = true;
  });
  api.chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
    sendResponse({ got: msg.type, origin: sender.origin, hasId: 'id' in sender });
  });

  api.handleHostMessage({
    type: 'external_message',
    requestId: 7,
    message: { type: 'fork' },
    sender: { url: 'https://account.proton.me/authorize', origin: 'https://account.proton.me' },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(internalCalled, false);
  assert.deepEqual(bridgeCalls[0], {
    name: '__bus.reply',
    args: [7, true, true, { got: 'fork', origin: 'https://account.proton.me', hasId: false }],
  });

  let extPortName = null;
  api.chrome.runtime.onConnectExternal.addListener((port) => {
    extPortName = port.name;
  });
  api.handleHostMessage({
    type: 'external_connect',
    portId: '55.1',
    name: 'channel',
    sender: { origin: 'https://account.proton.me' },
  });
  assert.equal(extPortName, 'channel');
  assert.deepEqual(bridgeCalls.at(-1), { name: '__bus.accept', args: ['55.1', true] });
});
