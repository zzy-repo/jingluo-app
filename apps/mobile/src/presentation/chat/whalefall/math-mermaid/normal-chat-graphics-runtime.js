import { createGraphicCacheIndex } from './chat-graphics-policy.mjs';

let runtime = null;
const listeners = new Set();

export function setNormalChatGraphicsRuntime(host, stage) {
  if (host == null || stage == null) throw new TypeError('shared graphics host and stage required');
  if (runtime?.host === host && runtime?.stage === stage) return runtime;
  runtime = Object.freeze({host, stage, cache: createGraphicCacheIndex(host)});
  for (const listener of [...listeners]) {
    listener(runtime);
  }
  return runtime;
}

export function getNormalChatGraphicsRuntime() {
  return runtime;
}

export function subscribeNormalChatGraphicsRuntime(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
