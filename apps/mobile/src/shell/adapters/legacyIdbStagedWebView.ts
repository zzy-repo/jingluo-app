/** Offline, readonly IndexedDB producer for the native staged migration path. */
export function buildLegacyStagedReadHtml(
  dbName: string,
  options?: { readonly allowOpenWithoutDatabases?: boolean },
): string {
  const database = JSON.stringify(dbName).replace(/</gu, '\\u003c')
  const allowFallbackOpen = options?.allowOpenWithoutDatabases !== false
  return `<!doctype html><meta charset="utf-8"><pre id="status">reading legacy-indexeddb (readonly)</pre><script>
(async function () {
  var dbName = ${database};
  var allowOpenWithoutDatabases = ${allowFallbackOpen ? 'true' : 'false'};
  var bridge = window.ReactNativeWebView;
  var encoder = new TextEncoder();
  // Multiple of 3: concatenating encoded non-final binary parts needs no padding.
  var partBytes = 360 * 1024;
  var maxSessionMsgBatchCount = 64;
  var maxSessionMsgBatchChars = 320 * 1024;
  var seq = 0;
  var db;
  var settled = false;
  var statusNode = typeof document !== 'undefined' && document && typeof document.getElementById === 'function'
    ? document.getElementById('status')
    : null;
  function note(text) {
    if (statusNode) statusNode.textContent = String(text);
  }
  function post(body) {
    if (!bridge || typeof bridge.postMessage !== 'function') {
      note('no-react-native-webview-bridge');
      return false;
    }
    bridge.postMessage(JSON.stringify(body));
    return true;
  }
  function reportFailure(code, detail) {
    if (settled) return;
    settled = true;
    var normalized = code === 'db-not-found' || code === 'db-would-be-created' || code === 'idb-unavailable' ||
      code === 'idb-databases-unavailable' ? code : 'read-failed';
    var detailText = detail === undefined || detail === null ? normalized : String(detail);
    note(normalized + ': ' + detailText);
    post({ kind: 'legacy-idb-stage-v1', ok: false, code: code === 'db-not-found' ? 'db-not-found' : 'read-failed', detail: detailText });
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('error', function (event) {
      reportFailure('read-failed', event && event.message ? event.message : 'uncaught-error');
    });
    window.addEventListener('unhandledrejection', function (event) {
      var reason = event && event.reason;
      reportFailure('read-failed', reason && reason.message ? reason.message : String(reason || 'unhandled-rejection'));
    });
  }
  var pending = [];
  var pendingChars = 0;
  function flush() {
    if (pending.length === 0) return;
    if (!bridge || typeof bridge.postMessage !== 'function') {
      note('no-react-native-webview-bridge');
      throw new Error('no-react-native-webview-bridge');
    }
    bridge.postMessage('{"kind":"legacy-idb-stage-v1","ok":true,"seq":' + seq++ + ',"units":[' + pending.join(',') + ']}');
    pending = [];
    pendingChars = 0;
  }
  function push(unit, part, end, data) {
    var entry = JSON.stringify({ unit: unit, part: part, end: end, data: data });
    if (pendingChars + entry.length + 1 > 500 * 1024) flush();
    pending.push(entry);
    pendingChars += entry.length + 1;
  }
  function base64(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  }
  function emitJson(unit, value, alreadySerialized) {
    var text = alreadySerialized ? value : JSON.stringify(value);
    if (typeof text !== 'string') throw new Error('untransmittable-value');
    // UTF-16 slice pessimistically uses up to three UTF-8 bytes per code unit.
    var step = Math.floor(partBytes / 3);
    var begin = 0;
    var part = 0;
    while (begin < text.length) {
      var end = Math.min(text.length, begin + step);
      var last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      push(unit, part++, end === text.length, base64(encoder.encode(text.slice(begin, end))));
      begin = end;
    }
  }
  function bytesOf(value) {
    if (typeof ArrayBuffer === 'undefined') return null;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return null;
  }
  function isPlainObjectProto(proto) {
    if (proto === null || proto === Object.prototype) return true;
    var ctor = proto.constructor;
    return typeof ctor === 'function' && ctor.name === 'Object' && Object.getPrototypeOf(proto) === null;
  }
  function strictReplacer(key, v) {
    var original = this[key];
    if (typeof v === 'function' || typeof v === 'symbol' ||
        (typeof v === 'undefined' && (Array.isArray(this) || typeof original === 'function' || typeof original === 'symbol')) ||
        (typeof v === 'number' && !Number.isFinite(v)) ||
        (original && typeof original === 'object' && ((typeof Blob !== 'undefined' && original instanceof Blob) || bytesOf(original) !== null)) ||
        (original && typeof original === 'object' && !Array.isArray(original) &&
         !isPlainObjectProto(Object.getPrototypeOf(original)))) {
      throw new Error('untransmittable-value');
    }
    return v;
  }
  function readBlobSliceBytes(slice) {
    if (slice && typeof slice.arrayBuffer === 'function') {
      return slice.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }
    if (typeof FileReader !== 'undefined') {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onerror = function () { reject(new Error('blob-read-failed')); };
        reader.onload = function () { resolve(new Uint8Array(reader.result)); };
        reader.readAsArrayBuffer(slice);
      });
    }
    return Promise.reject(new Error('blob-read-failed'));
  }
  async function emitBlob(unit, binary, prefetchedFirstChunk) {
    var view = bytesOf(binary);
    var length = view ? view.byteLength : binary.size;
    if (length === 0) { push(unit, 0, true, ''); return; }
    var part = 0;
    for (var offset = 0; offset < length; offset += partBytes) {
      var bytes = view
        ? view.subarray(offset, offset + partBytes)
        : (offset === 0 && prefetchedFirstChunk
            ? prefetchedFirstChunk
            : await readBlobSliceBytes(binary.slice(offset, offset + partBytes)));
      push(unit, part++, offset + bytes.length === length, base64(bytes));
    }
  }
  async function prepareBinaries(name, binaries) {
    var readyBinaries = [];
    for (var p = 0; p < binaries.length; p += 1) {
      var pField = binaries[p][0];
      var pBlob = binaries[p][1];
      var pView = bytesOf(pBlob);
      if (name === 'files' && pField === 'blob' && pView === null && pBlob.size > 0) {
        try {
          var firstSlice = await readBlobSliceBytes(pBlob.slice(0, Math.min(pBlob.size, partBytes)));
          if (pBlob.size > partBytes) {
            await readBlobSliceBytes(pBlob.slice(pBlob.size - 1, pBlob.size));
          }
          readyBinaries.push([pField, pBlob, firstSlice]);
        } catch (corruptFileBlobError) {
          // External LevelDB .blob file was deleted by phone cleaner: omit broken blob so exporter quarantines this fileId without aborting the entire database.
        }
      } else {
        readyBinaries.push([pField, pBlob, null]);
      }
    }
    return readyBinaries;
  }
  async function emitRow(name, keyPath, value) {
    var row = Object.create(null);
    var binaries = [];
    var fields = Object.keys(value);
    for (var i = 0; i < fields.length; i += 1) {
      var field = fields[i];
      var item = value[field];
      if ((typeof Blob !== 'undefined' && item instanceof Blob) || bytesOf(item) !== null) binaries.push([field, item]);
      else row[field] = item;
    }
    if (name === 'sessions' && Array.isArray(row.messages) && typeof row[keyPath] === 'string' && row[keyPath].length > 0 && row.messages.length > 1) {
      var allMessages = row.messages;
      var mIdx = 0;
      var firstCount = 0;
      var firstChars = 0;
      while (mIdx < allMessages.length && firstCount < maxSessionMsgBatchCount) {
        var mJson = JSON.stringify(allMessages[mIdx], strictReplacer);
        if (typeof mJson !== 'string') throw new Error('untransmittable-value');
        if (firstCount > 0 && firstChars + mJson.length > maxSessionMsgBatchChars) break;
        firstCount += 1;
        firstChars += mJson.length;
        mIdx += 1;
      }
      var rowHead = Object.create(null);
      var rowKeys = Object.keys(row);
      for (var rk = 0; rk < rowKeys.length; rk += 1) {
        var rKey = rowKeys[rk];
        rowHead[rKey] = rKey === 'messages' ? allMessages.slice(0, firstCount) : row[rKey];
      }
      var firstChecked = JSON.stringify({ name: name, row: rowHead }, strictReplacer);
      if (typeof firstChecked !== 'string') throw new Error('untransmittable-value');
      var readySessionBinaries = await prepareBinaries(name, binaries);
      emitJson('row', firstChecked, true);
      firstChecked = null;
      var sessionIdJson = JSON.stringify(row[keyPath]);
      while (mIdx < allMessages.length) {
        var batchParts = [];
        var batchChars = 0;
        while (mIdx < allMessages.length && batchParts.length < maxSessionMsgBatchCount) {
          var nextJson = JSON.stringify(allMessages[mIdx], strictReplacer);
          if (typeof nextJson !== 'string') throw new Error('untransmittable-value');
          if (batchParts.length > 0 && batchChars + nextJson.length > maxSessionMsgBatchChars) break;
          batchParts.push(nextJson);
          batchChars += nextJson.length;
          mIdx += 1;
        }
        emitJson('row', '{"name":"sessions","appendMessagesTo":' + sessionIdJson + ',"messages":[' + batchParts.join(',') + ']}', true);
      }
      for (var sb = 0; sb < readySessionBinaries.length; sb += 1) {
        var sbField = readySessionBinaries[sb][0];
        var sbBlob = readySessionBinaries[sb][1];
        var sbFirstChunk = readySessionBinaries[sb][2];
        var sbView = bytesOf(sbBlob);
        emitJson('blob-meta', { name: name, field: sbField, key: String(value[keyPath]), mime: sbView ? '' : sbBlob.type, bytes: sbView ? sbView.byteLength : sbBlob.size });
        await emitBlob('blob', sbBlob, sbFirstChunk);
      }
      return;
    }
    var checked = JSON.stringify({ name: name, row: row }, strictReplacer);
    if (typeof checked !== 'string') throw new Error('untransmittable-value');
    var readyBinaries = await prepareBinaries(name, binaries);
    emitJson('row', checked, true);
    for (var b = 0; b < readyBinaries.length; b += 1) {
      var bField = readyBinaries[b][0];
      var blob = readyBinaries[b][1];
      var firstChunk = readyBinaries[b][2];
      var view = bytesOf(blob);
      emitJson('blob-meta', { name: name, field: bField, key: String(value[keyPath]), mime: view ? '' : blob.type, bytes: view ? view.byteLength : blob.size });
      await emitBlob('blob', blob, firstChunk);
    }
  }
  function readStores(tx, names) {
    return new Promise(function (resolve, reject) {
      function next(index) {
        if (index === names.length) { resolve(); return; }
        var name = names[index];
        var store = tx.objectStore(name);
        var keyPath = store.keyPath;
        if (typeof keyPath !== 'string') { reject(new Error('key-path-unsupported')); return; }
        emitJson('store', { name: name, keyPath: keyPath });
        var request = store.openCursor();
        request.onerror = function () { reject(new Error('cursor-failed')); };
        request.onsuccess = function () {
          var cursor = request.result;
          if (!cursor) { try { next(index + 1); } catch (error) { reject(error); } return; }
          var state = 'pending';
          var rowError = null;
          emitRow(name, keyPath, cursor.value).then(
            function () { state = 'complete'; },
            function (error) { rowError = error; state = 'failed'; }
          );
          // Keep the same readonly snapshot active across async Blob / FileReader callbacks.
          function wait() {
            if (state === 'complete') { cursor.continue(); return; }
            if (state === 'failed') {
              reject(rowError instanceof Error ? rowError : new Error(rowError ? String(rowError) : 'row-read-failed'));
              return;
            }
            var keepAlive = store.getKey(cursor.primaryKey);
            keepAlive.onsuccess = wait;
            keepAlive.onerror = function () { reject(new Error('cursor-keepalive-failed')); };
          }
          try { wait(); } catch (error) { reject(error); }
        };
      }
      next(0);
    });
  }
  try {
    if (!window.indexedDB) throw new Error('idb-unavailable');
    if (typeof window.indexedDB.databases === 'function') {
      var listed = null;
      try {
        listed = await window.indexedDB.databases();
      } catch (dbListError) {
        if (!allowOpenWithoutDatabases) throw dbListError;
      }
      if (listed !== null) {
        var matched = false;
        for (var d = 0; d < listed.length; d += 1) {
          if (listed[d] && listed[d].name === dbName) { matched = true; break; }
        }
        if (!matched) throw new Error('db-not-found');
      }
    } else if (!allowOpenWithoutDatabases) {
      throw new Error('idb-databases-unavailable');
    }
    db = await new Promise(function (resolve, reject) {
      var abortedUpgrade = false;
      var request = window.indexedDB.open(dbName);
      request.onerror = function () { if (!abortedUpgrade) reject(new Error('open-failed')); };
      request.onblocked = function () { reject(new Error('open-blocked')); };
      request.onupgradeneeded = function () {
        abortedUpgrade = true;
        if (request.transaction) { try { request.transaction.abort(); } catch (ignored) {} }
        reject(new Error('db-would-be-created'));
      };
      request.onsuccess = function () { resolve(request.result); };
    });
    var names = [];
    for (var s = 0; s < db.objectStoreNames.length; s += 1) {
      names.push(db.objectStoreNames.item ? db.objectStoreNames.item(s) : db.objectStoreNames[s]);
    }
    if (names.length === 0) throw new Error('db-not-found');
    emitJson('database', { dbName: dbName, version: db.version, storeNames: names });
    var storage = window.localStorage;
    for (var i = 0; i < storage.length; i += 1) {
      var key = storage.key(i);
      if (key === null) throw new Error('settings-read-failed');
      var value = storage.getItem(key);
      if (value === null) throw new Error('settings-read-failed');
      emitJson('setting', { key: key, value: value });
    }
    var tx = db.transaction(names, 'readonly');
    var completed = new Promise(function (resolve, reject) {
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = function () { reject(new Error('transaction-failed')); };
    });
    await Promise.all([readStores(tx, names), completed]);
    flush();
    settled = true;
    note('done');
    post({ kind: 'legacy-idb-stage-v1', ok: true, seq: seq, final: true });
  } catch (error) {
    var code = error && error.message ? error.message : 'read-failed';
    reportFailure(code, code);
  } finally {
    if (db) { try { db.close(); } catch (ignored) {} }
  }
})();
</script>`
}
