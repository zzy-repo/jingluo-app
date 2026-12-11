import {isAdmittedControlledDocument} from './admission.mjs';

const escape = value => value.replace(/[&<>\"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
const refs = new Set(['asset://img-01','whalefall-asset://img-01','asset://genlab-asset/img-01','whalefall-asset://genlab-asset/img-01']);

export async function bindControlledImages(document, authorize, signal) {
  if (!isAdmittedControlledDocument(document) || signal?.aborted) return null;
  let html = document.html;
  let count = 0;
  const leases = [];
  const release = () => { for (const lease of leases.splice(0)) lease.release(); };
  try {
    for (const {slot, ref, alt} of document.images) {
      let value = `<span>[图片不可用：${escape(alt)}]</span>`;
      if (refs.has(ref) && authorize) {
        const result = await authorize(ref, signal);
        if (result?.ok) {
          const lease = result.value;
          leases.push(lease);
          if (lease.measured === true && lease.mime === 'image/png' && lease.widthPx === 480 && lease.heightPx === 320 && typeof lease.base64 === 'string' && lease.base64.length > 0) {
            value = `<img alt="${escape(alt)}" width="480" height="320" src="data:image/png;base64,${lease.base64}">`;
            count++;
          }
        }
      }
      if (signal?.aborted) { release(); return null; }
      html = html.replace(slot, () => value);
    }
    return {html, hasAuthorizedImage:count > 0, release};
  } catch {
    release();
    return null;
  }
}
