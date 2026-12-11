// Bridge protocol: data only. No raw SVG/XML, style, arbitrary URI, use/href,
// or external references reach native. Generated local clip refs live in the renderer.
export const MATH_VECTOR_ENGINE_VERSION = '3.2.1';
export const MATH_VECTOR_BATCH_MAX = 1_048_576;
export const MATH_VECTOR_ITEM_MAX = 65_536;
export const MATH_VECTOR_MAX_NODES = 1024;
export const MATH_VECTOR_MAX_DEPTH = 48;
export const MATH_VECTOR_MAX_WIDTH_DP = 24_000;
export const MATH_VECTOR_MAX_HEIGHT_DP = 1200;

const coords = (value, limit = 2_000_000) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;
const size = (n, limit) => coords(n, limit) && n > 0;
const view = (a) => Array.isArray(a) && a.length === 4 && coords(a[0]) && coords(a[1]) && size(a[2], 2e6) && size(a[3], 2e6);
const numberPattern = '-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
const matrixSequence = new RegExp(`^(?:(?:translate|scale)\\(${numberPattern}(?:[ ,]${numberPattern})?\\))(?: (?:translate|scale)\\(${numberPattern}(?:[ ,]${numberPattern})?\\))*$`);
const pathPattern = /^[MLHVCSQTAZmlhvcsqtaz0-9., +\-]+$/;
const unsafeText = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

const transform = t => {
  if (t === '') return true;
  if (typeof t !== 'string' || t.length > 160) return false;
  const entries=t.split(' ');
  if(!entries.length) return false;
  return entries.every(entry=>{
    const [kind,...values]=entry.split(':');
    const args=values.join(':').split(',').map(Number);
    if(!['translate','scale'].includes(kind) || args.length<1 || args.length>2 || args.some(n=>!coords(n,kind==='scale'?100:2_000_000)))return false;
    return kind==='translate' || args[0]!==0 && (args.length===1 || args[1]!==0);
  });
};
function path(d) {
  return typeof d === 'string' && d.length > 1 && d.length <= 6144 && /^[Mm]/.test(d) && pathPattern.test(d)
    && [...d.matchAll(/-?\d+(?:\.\d+)?/g)].every(x => coords(Number(x[0])));
}

// Closed tuple shapes, validated before React or native receives anything.
export function isMathVector(t) {
  if (!t || !view(t.viewBox) || !Array.isArray(t.nodes) || t.nodes.length === 0) return false;
  if (Object.keys(t).length !== 2) return false;
  let count = 0;
  let paintable = 0;
  function visit(list, depth) {
    if (!Array.isArray(list) || list.length > MATH_VECTOR_MAX_NODES || depth > MATH_VECTOR_MAX_DEPTH) return false;
    for (const n of list) {
      if (++count > MATH_VECTOR_MAX_NODES || !Array.isArray(n)) return false;
      switch (n[0]) {
        case 'g': if (n.length !== 3 || !transform(n[1]) || !visit(n[2], depth + 1)) return false; break;
        case 'p': if (n.length !== 3 || !transform(n[1]) || !path(n[2])) return false; paintable++; break;
        case 'r':
          if (n.length !== 7 || !coords(n[1]) || !coords(n[2]) || !size(n[3], 2e6) || !size(n[4], 2e6)
            || !coords(n[5], 400) || n[5] < 0 || typeof n[6] !== 'boolean' || (!n[6] && n[5] === 0)) return false;
          paintable++;
          break;
        case 'v': // nested MathJax delimiter slice, to be clipped with a local ID
          if (n.length !== 5 || !coords(n[1]) || !coords(n[2]) || !view(n[3]) || !visit(n[4], depth + 1)) return false;
          break;
        case 't':
          if (n.length !== 6 || !transform(n[1]) || !size(n[2], 2200) || !Number.isInteger(n[3]) || n[3] < 0 || n[3] > 1
            || !Number.isInteger(n[4]) || n[4] < 0 || n[4] > 2
            || typeof n[5] !== 'string' || n[5].length === 0 || n[5].length > 128 || unsafeText.test(n[5])) return false;
          paintable++;
          break;
        default: return false;
      }
    }
    return true;
  }
  return visit(t.nodes, 0) && paintable > 0;
}

export function mathVectorMetrics(viewBox, displayMode, widthPx, fontScale) {
  if (!view(viewBox) || !size(widthPx, 2048) || !size(fontScale, 3)) return null;
  const [,y,w,h] = viewBox;
  // MathJax SVG uses 1000 drawing units/em (as opposed to the CSS ex rounded
  // strings on the SVG wrapper); match the R2 chat base font of 16dp.
  const px = 16 * fontScale / 1000;
  const naturalWidthPx = Math.max(1, Math.ceil(w * px));
  const heightPx = Math.max(1, Math.ceil(h * px));
  const baselinePx = displayMode ? null : Math.max(0, Math.min(heightPx, -y * px));
  if (naturalWidthPx > MATH_VECTOR_MAX_WIDTH_DP || heightPx > MATH_VECTOR_MAX_HEIGHT_DP) return null;
  return { displayMode, widthPx: naturalWidthPx, heightPx, baselinePx, naturalWidthPx, overflowXPx: Math.max(0, naturalWidthPx - widthPx),
    lineHeightPx: heightPx, clipped: false, clipOverflowYPx: 0 };
}

export function parseMathVectorReply(raw, batch) {
  const failed = (diagnosticCode) => ({ ok:false, diagnosticCode, reasons:[] });
  if (typeof raw !== 'string' || raw.length > MATH_VECTOR_BATCH_MAX) return failed('MATH_VECTOR_REPLY_LIMIT');
  let envelope;
  try { envelope = JSON.parse(raw); } catch { return failed('MATH_VECTOR_BAD_JSON'); }
  const body = envelope?.body;
  if (envelope?.kind === 'error') return failed('MATH_VECTOR_WORKER_FAILED');
  if (envelope?.kind !== 'derived' || body?.version !== MATH_VECTOR_ENGINE_VERSION || !Array.isArray(body.items)
      || body.items.length !== batch.items.length) return failed('MATH_VECTOR_BAD_REPLY');
  const expected = new Map(batch.items.map(x => [x.id, x]));
  const items = [];
  for (const item of body.items) {
    const request = expected.get(item?.id);
    if (!request) return failed('MATH_VECTOR_REPLY_ID');
    expected.delete(item.id);
    const failItem = (diagnosticCode) => items.push({id:item.id,status:'error',diagnosticCode});
    if (item.status === 'error') {
      failItem(item.code === 'MATH_VECTOR_RESULT_LIMIT' ? item.code : 'MATH_VECTOR_UNSUPPORTED');
      continue;
    }
    const vector = item.vector;
    if (item.status !== 'ok' || !isMathVector(vector)) { failItem('MATH_VECTOR_BAD_RESULT'); continue; }
    const bytes = JSON.stringify(vector).length * 2; // cache budget: JS UTF-16 upper bound (plus per-node overhead in manager)
    if (bytes > MATH_VECTOR_ITEM_MAX * 2) { failItem('MATH_VECTOR_RESULT_LIMIT'); continue; }
    const metrics = mathVectorMetrics(vector.viewBox, request.displayMode, batch.widthPx, batch.fontScale);
    if (!metrics) { failItem('MATH_VECTOR_GEOMETRY_LIMIT'); continue; }
    items.push({id:item.id,status:'ok',...metrics,vector,vectorBytes:bytes});
  }
  // Valid batches may contain only unsupported syntax; do not retry them.
  return {ok:true,items, mathjaxVersion:body.version, textProbeBaselinePx:null,
    elapsedMs:coords(body.elapsedMs, 120_000) && body.elapsedMs >= 0 ? body.elapsedMs : null};
}
