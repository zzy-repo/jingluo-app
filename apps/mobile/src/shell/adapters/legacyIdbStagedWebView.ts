/** Offline, readonly IndexedDB producer for the native staged migration path. */
export function buildLegacyStagedReadHtml(dbName: string): string {
  const database = JSON.stringify(dbName).replace(/</gu, '\\u003c')
  return `<!doctype html><meta charset="utf-8"><pre id="status">reading legacy-indexeddb (readonly)</pre><script>
(async function () {
  const dbName = ${database};
  const bridge = window.ReactNativeWebView;
  const encoder = new TextEncoder();
  // Multiple of 3: concatenating encoded non-final binary parts needs no padding.
  const partBytes = 360 * 1024;
  let seq = 0;
  let db;
  function post(body) { bridge.postMessage(JSON.stringify(body)); }
  let pending = [];
  let pendingChars = 0;
  function flush() {
    if (pending.length === 0) return;
    bridge.postMessage('{"kind":"legacy-idb-stage-v1","ok":true,"seq":' + seq++ + ',"units":[' + pending.join(',') + ']}');
    pending = [];
    pendingChars = 0;
  }
  function push(unit, part, end, data) {
    const entry = JSON.stringify({ unit, part, end, data });
    if (pendingChars + entry.length + 1 > 500 * 1024) flush();
    pending.push(entry);
    pendingChars += entry.length + 1;
  }
  function base64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  }
  function emitJson(unit, value, alreadySerialized = false) {
    const text = alreadySerialized ? value : JSON.stringify(value);
    if (typeof text !== 'string') throw new Error('untransmittable-value');
    // UTF-16 slice pessimistically uses up to three UTF-8 bytes per code unit.
    const step = Math.floor(partBytes / 3);
    let begin = 0;
    let part = 0;
    while (begin < text.length) {
      let end = Math.min(text.length, begin + step);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      push(unit, part++, end === text.length, base64(encoder.encode(text.slice(begin, end))));
      begin = end;
    }
  }
  function bytesOf(value) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return null;
  }
  async function emitBlob(unit, binary) {
    const view = bytesOf(binary);
    const length = view ? view.byteLength : binary.size;
    if (length === 0) { push(unit, 0, true, ''); return; }
    let part = 0;
    for (let offset = 0; offset < length; offset += partBytes) {
      const bytes = view ? view.subarray(offset, offset + partBytes) :
        new Uint8Array(await binary.slice(offset, offset + partBytes).arrayBuffer());
      push(unit, part++, offset + bytes.length === length, base64(bytes));
    }
  }
  async function emitRow(name, keyPath, value) {
    const row = Object.create(null);
    const binaries = [];
    for (const field of Object.keys(value)) {
      const item = value[field];
      if (item instanceof Blob || bytesOf(item) !== null) binaries.push([field, item]);
      else row[field] = item;
    }
    const checked = JSON.stringify({ name, row }, function (key, v) {
      const original = this[key];
      if (typeof v === 'undefined' || typeof v === 'function' || typeof v === 'symbol' ||
          (typeof v === 'number' && !Number.isFinite(v)) ||
          (original && typeof original === 'object' && (original instanceof Blob || bytesOf(original) !== null)) ||
          (original && typeof original === 'object' && !Array.isArray(original) &&
           Object.getPrototypeOf(original) !== Object.prototype && Object.getPrototypeOf(original) !== null)) {
        throw new Error('untransmittable-value');
      }
      return v;
    });
    emitJson('row', checked, true);
    for (const [field, blob] of binaries) {
      const view = bytesOf(blob);
      emitJson('blob-meta', { name, field, key:String(value[keyPath]), mime:view ? '' : blob.type, bytes:view ? view.byteLength : blob.size });
      await emitBlob('blob', blob);
    }
  }
  function readStores(tx, names) {
    return new Promise(function (resolve, reject) {
      function next(index) {
      if (index === names.length) { resolve(); return; }
      const name = names[index];
      const store = tx.objectStore(name);
      const keyPath = store.keyPath;
      if (typeof keyPath !== 'string') { reject(new Error('key-path-unsupported')); return; }
      emitJson('store', { name, keyPath });
      const request = store.openCursor();
      request.onerror = () => reject(new Error('cursor-failed'));
      request.onsuccess = function () {
        const cursor = request.result;
        if (!cursor) { try { next(index + 1); } catch (error) { reject(error); } return; }
        let state = 'pending';
        emitRow(name, keyPath, cursor.value).then(() => { state = 'complete'; }, () => { state = 'failed'; });
        // Keep the same readonly snapshot active across Blob.arrayBuffer callbacks.
        function wait() {
          if (state === 'complete') { cursor.continue(); return; }
          if (state === 'failed') { reject(new Error('row-read-failed')); return; }
          const keepAlive = store.getKey(cursor.primaryKey);
          keepAlive.onsuccess = wait;
          keepAlive.onerror = () => reject(new Error('cursor-keepalive-failed'));
        }
        try { wait(); } catch (error) { reject(error); }
      };
      }
      next(0);
    });
  }
  try {
    if (!window.indexedDB || typeof window.indexedDB.databases !== 'function') throw new Error('idb-databases-unavailable');
    if (!(await window.indexedDB.databases()).some(item => item && item.name === dbName)) throw new Error('db-not-found');
    db = await new Promise((resolve, reject) => {
      const request = window.indexedDB.open(dbName);
      request.onerror = request.onblocked = () => reject(new Error('open-failed'));
      request.onupgradeneeded = () => { request.transaction.abort(); reject(new Error('db-would-be-created')); };
      request.onsuccess = () => resolve(request.result);
    });
    const names = Array.from(db.objectStoreNames);
    if (names.length === 0) throw new Error('db-not-found');
    emitJson('database', { dbName, version:db.version, storeNames:names });
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key === null) throw new Error('settings-read-failed');
      const value = storage.getItem(key);
      if (value === null) throw new Error('settings-read-failed');
      emitJson('setting', { key, value });
    }
    const tx = db.transaction(names, 'readonly');
    const completed = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(new Error('transaction-failed'));
    });
    await Promise.all([readStores(tx, names), completed]);
    flush();
    post({ kind:'legacy-idb-stage-v1', ok:true, seq, final:true });
  } catch (error) {
    post({ kind:'legacy-idb-stage-v1', ok:false, code:error && error.message === 'db-not-found' ? 'db-not-found' : 'read-failed' });
  } finally {
    if (db) db.close();
  }
})();
</script>`
}
