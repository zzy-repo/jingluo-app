export function createLeasePool(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('A lease pool needs a positive integer limit');
  const owners = new Set();
  const waiters = new Map();
  function drain() {
    while (owners.size < limit && waiters.size > 0) {
      const [token, notify] = waiters.entries().next().value;
      waiters.delete(token);
      owners.add(token);
      notify(true);
    }
  }
  function release(token, notify) {
    waiters.delete(token);
    if (owners.delete(token)) notify(false);
    drain();
  }
  return Object.freeze({
    request(token, notify) {
      if (owners.has(token)) return () => release(token, notify);
      if (!waiters.has(token)) waiters.set(token, notify);
      drain();
      return () => release(token, notify);
    },
    snapshot() { return Object.freeze({limit, active: owners.size, queued: waiters.size}); },
  });
}

export function requestNativeLeaseWithRetry(pool, role, notify) {
  let release = pool.request(role, notify);
  const unsubscribe = release ? null : pool.subscribeCapacity(() => {
    release = pool.request(role, notify);
    if (release) unsubscribe();
  });
  return () => { unsubscribe?.(); release?.(); };
}

// A native reservation occupies its role and its retirement credit until the
// native manager confirms destroy returned. Thus simultaneous removals cannot
// overflow the retirement budget either. Missing acks fail closed.
export function createNativeLeasePool({viewer, worker, retiring, queue}) {
  if (![viewer, worker, retiring, queue].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError('invalid WebView budget');
  const limit = {viewer, worker};
  const pending = new Map(), owners = new Map();
  const onCapacity = new Set();
  const signalCapacity = () => {
    for (const retry of [...onCapacity]) {
      if (pending.size >= queue) break;
      if (onCapacity.has(retry)) retry();
    }
  };
  let next = 0;
  const drain = () => {
    for (const [id, request] of pending) {
      if (owners.size >= retiring) break;
      if ([...owners.values()].filter(x => x.role === request.role).length >= limit[request.role]) continue;
      pending.delete(id);
      owners.set(id, request);
      request.notify(id);
    }
  };
  return {
    request(role, notify) {
      if (!(role === 'viewer' || role === 'worker')) throw new RangeError('invalid role');
      if (pending.size >= queue) return null;
      const id = ++next;
      pending.set(id, {role, notify, committed: false, released: false, destroyed: false});
      drain();
      return () => {
        pending.delete(id);
        const owner = owners.get(id);
        if (owner) {
          owner.released = true;
          if (!owner.committed || owner.destroyed) owners.delete(id);
        }
        drain();
        signalCapacity();
      };
    },
    subscribeCapacity(retry) {
      onCapacity.add(retry);
      return () => onCapacity.delete(retry);
    },
    commit(id) {
      const owner = owners.get(id);
      if (owner) owner.committed = true;
    },
    destroyed(id) {
      const owner = owners.get(id);
      if (!owner?.committed) return;
      owner.destroyed = true;
      if (owner.released) owners.delete(id);
      drain();
      signalCapacity();
    },
    snapshot() {
      const states = [...owners.values()];
      return {viewer: states.filter(x => x.role === 'viewer').length,
        worker: states.filter(x => x.role === 'worker').length,
        retiring: states.filter(x => x.released).length, queued: pending.size};
    },
  };
}
