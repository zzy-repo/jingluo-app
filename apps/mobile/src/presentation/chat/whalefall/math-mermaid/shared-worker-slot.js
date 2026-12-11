import React from 'react';
import {DeviceEventEmitter, Platform} from 'react-native';
import {createLeasePool, createNativeLeasePool, requestNativeLeaseWithRetry} from './lease-pool.mjs';
import {dispatchNativeDestroy} from './webview-event-port.mjs';

// Commit-time ownership. Native WebViews are still removed before queued React
// candidates are granted. Each pool counts renderer instances, not messages.
const worker = createLeasePool(1);
const viewer = createLeasePool(4);
function useSlot(pool, enabled) {
  const token = React.useMemo(() => ({}), []);
  const [granted, setGranted] = React.useState(false);
  React.useEffect(() => {
    if (!enabled) {
      setGranted(false);
      return undefined;
    }
    return pool.request(token, setGranted);
  }, [pool, token, enabled]);
  return enabled && granted;
}

export const useSharedWorkerSlot = (enabled) => useSlot(worker, enabled);
export const useSharedViewerSlot = (enabled) => useSlot(viewer, enabled);
export const sharedWebViewBudget = Object.freeze({worker: () => worker.snapshot(), viewers: () => viewer.snapshot()});

// Development candidate; freeze only against device evidence.
export const nativeWebViewLimits = Object.freeze({viewer: 4, worker: 1, retiring: 5, queue: 64});
const nativePool = createNativeLeasePool(nativeWebViewLimits);
export const snapshotNativeWebViewSlots = () => nativePool.snapshot();
if (Platform.OS === 'android') {
  DeviceEventEmitter.addListener('WFWebViewDestroyed', id => dispatchNativeDestroy(Number(id), nativePool.destroyed));
}
export function useNativeWebViewSlot(enabled, role, identity) {
  const generation = React.useMemo(() => ({}), [enabled, role, identity]);
  const [ticket, setTicket] = React.useState(null);
  React.useEffect(() => {
    if (!enabled || Platform.OS !== 'android') return undefined;
    return requestNativeLeaseWithRetry(nativePool, role, id => setTicket({generation, id}));
  }, [enabled, role, generation]);
  const id = enabled && ticket?.generation === generation ? ticket.id : null;
  React.useLayoutEffect(() => { if (id !== null) nativePool.commit(id); }, [id]);
  return id;
}
export const nativeSlotTestId = (prefix, id) => `${prefix};wflease=${id}`;
