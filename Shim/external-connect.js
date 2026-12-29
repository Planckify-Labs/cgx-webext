/*
 * external-connect.js - exposes chrome.runtime.sendMessage and chrome.runtime.connect to web pages that match an
 * installed extension's manifest `externally_connectable.matches`.
 *
 * The browser runs this function expression in matching web pages only, before the page's own scripts, and calls it
 * with a bridge (see webext::serve::EXTERNAL_BRIDGE_KEY):
 *
 *   bridge.contextInit()          -> JSON { contextId }, or null if no enabled extension matches this document
 *   bridge.call(name, argsJson)   -> Promise<JSON string>, rejected with an error message on failure
 *   bridge.setMessageHandler(fn)  -> fn(JSON string) for { kind: 'envelope', envelope } from the message bus
 */
(function (bridge) {
  'use strict';
  const init = JSON.parse(bridge.contextInit());
  if (!init || init.contextId == null) return;

  const call = (name, args) =>
    bridge.call(name, JSON.stringify(args)).then((text) => (text === '' ? undefined : JSON.parse(text)));

  const errorMessage = (e) => (e && e.message) || String(e);

  const unwrapMessageResult = (result) =>
    result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'response')
      ? result.response
      : undefined;

  let lastError;
  function runCallback(callback, args, error) {
    lastError = error === undefined ? undefined : { message: String(error) };
    try {
      callback(...args);
    } catch (e) {
      console.error(e);
    } finally {
      lastError = undefined;
    }
  }

  function createLocalEvent() {
    const listeners = new Set();
    return {
      listeners,
      api: {
        addListener(cb) {
          if (typeof cb !== 'function') throw new TypeError('listener must be a function');
          listeners.add(cb);
        },
        removeListener(cb) {
          listeners.delete(cb);
        },
        hasListener(cb) {
          return listeners.has(cb);
        },
        hasListeners() {
          return listeners.size > 0;
        },
      },
    };
  }

  const ports = new Map();
  let portSeq = 0;

  function makePort(portId, name) {
    const onMessage = createLocalEvent();
    const onDisconnect = createLocalEvent();
    const entry = { onMessage, onDisconnect, disconnected: false };
    const port = {
      name,
      onMessage: onMessage.api,
      onDisconnect: onDisconnect.api,
      postMessage(message) {
        if (entry.disconnected) throw new Error('Attempting to use a disconnected port object');
        bridge.call('__bus.post', JSON.stringify([portId, message === undefined ? null : message])).catch(() => {});
      },
      disconnect() {
        if (entry.disconnected) return;
        entry.disconnected = true;
        ports.delete(portId);
        bridge.call('__bus.disconnect', JSON.stringify([portId])).catch(() => {});
      },
    };
    entry.port = port;
    ports.set(portId, entry);
    return port;
  }

  function disconnectPort(portId, err) {
    const entry = ports.get(portId);
    if (!entry || entry.disconnected) return;
    entry.disconnected = true;
    ports.delete(portId);
    if (err) entry.port.error = { message: String(err) };
    lastError = err ? { message: String(err) } : undefined;
    try {
      for (const listener of [...entry.onDisconnect.listeners]) {
        try {
          listener(entry.port);
        } catch (e) {
          console.error(e);
        }
      }
    } finally {
      lastError = undefined;
    }
  }

  bridge.setMessageHandler((text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (!msg || msg.kind !== 'envelope' || !msg.envelope) return;
    const envelope = msg.envelope;
    if (envelope.type === 'port_message') {
      const entry = ports.get(envelope.portId);
      if (entry && !entry.disconnected) {
        for (const listener of [...entry.onMessage.listeners]) {
          try {
            listener(envelope.message, entry.port);
          } catch (e) {
            console.error(e);
          }
        }
      }
    } else if (envelope.type === 'port_disconnect') {
      disconnectPort(envelope.portId, envelope.error);
    }
  });

  function sendMessage(...rawArgs) {
    const args = rawArgs.slice();
    const callback = args.length > 0 && typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    const extensionId = args[0];
    if (typeof extensionId !== 'string' || !extensionId) {
      throw new TypeError(
        'chrome.runtime.sendMessage() called from a webpage must specify an Extension ID (string) for its first argument.',
      );
    }
    const message = args.length >= 2 ? args[1] : undefined;
    const options = args.length >= 3 && args[2] && typeof args[2] === 'object' ? args[2] : undefined;
    const payload = options !== undefined ? [extensionId, message, options] : [extensionId, message];
    const promise = call('runtime.sendMessage', payload).then(unwrapMessageResult);
    if (!callback) {
      return promise.catch((e) => {
        throw e instanceof Error ? e : new Error(errorMessage(e));
      });
    }
    promise.then(
      (value) => runCallback(callback, value === undefined ? [] : [value]),
      (e) => runCallback(callback, [], errorMessage(e)),
    );
    return undefined;
  }

  function connect(extensionId, connectInfo) {
    if (typeof extensionId !== 'string' || !extensionId) {
      throw new TypeError(
        'chrome.runtime.connect() called from a webpage must specify an Extension ID (string) for its first argument.',
      );
    }
    const info = connectInfo && typeof connectInfo === 'object' ? connectInfo : {};
    const portId = `${init.contextId}.${++portSeq}`;
    const name = typeof info.name === 'string' ? info.name : '';
    const port = makePort(portId, name);
    call('runtime.connect', [extensionId, info, portId]).catch((e) => disconnectPort(portId, errorMessage(e)));
    return port;
  }

  const chrome = window.chrome && typeof window.chrome === 'object' ? window.chrome : {};
  const runtime = chrome.runtime && typeof chrome.runtime === 'object' ? chrome.runtime : {};
  const existingLastError = Object.getOwnPropertyDescriptor(runtime, 'lastError');
  if (!existingLastError || existingLastError.configurable) {
    Object.defineProperty(runtime, 'lastError', {
      get: () =>
        lastError !== undefined
          ? lastError
          : existingLastError && existingLastError.get
            ? existingLastError.get.call(runtime)
            : undefined,
      enumerable: true,
      configurable: true,
    });
  }
  runtime.sendMessage = sendMessage;
  runtime.connect = connect;
  chrome.runtime = runtime;
  if (!window.chrome || typeof window.chrome !== 'object') {
    Object.defineProperty(window, 'chrome', { value: chrome, writable: true, configurable: true, enumerable: true });
  }
})
