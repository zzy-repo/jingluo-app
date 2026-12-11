// Default app: deliver platform events directly. No test interception is linked.
export function dispatchNativeDestroy(id, destroyed) {
  return destroyed(id);
}

export function dispatchMathReply(host, raw, batchId) {
  return host.handleMessage(raw, batchId);
}
