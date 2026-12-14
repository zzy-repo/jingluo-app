const marker = 'wf-controlled-measure';
const nonce = 'wf-host-measure-v1';
const range = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
export const maxHeight = 4096;
export function measureReply(raw, token, width) {
  if (typeof raw !== 'string' || raw.length > 256) return null;
  try {
    const r = JSON.parse(raw);
    if (!r || Object.keys(r).length !== 4 || r.type !== marker || r.token !== token || !range(r.height, 1, maxHeight) || !range(r.width, 1, 8192) || Math.abs(r.width-width)>2) return null;
    return r.height;
  } catch { return null; }
}
export function imageReply(raw, token) {
  if (typeof raw !== 'string' || raw.length > 128) return null;
  try {
    const r=JSON.parse(raw);
    return r && Object.keys(r).length===4 && r.type==='wf-controlled-image' && r.token===token && r.width===480 && r.height===320 ? {width:480,height:320} : null;
  } catch {return null;}
}
export function layoutReply(raw, token) {
  if (typeof raw !== 'string' || raw.length > 128) return null;
  try {
    const r=JSON.parse(raw);
    return r && Object.keys(r).length===4 && r.type==='wf-controlled-layout' && r.token===token && range(r.child,1,maxHeight) && range(r.root,1,maxHeight) ? {child:r.child,root:r.root} : null;
  } catch {return null;}
}
export function renderDocument(fragment, token, hasAuthorizedImage = false, reportLayout = false, theme = 'light') {
  if (typeof fragment !== 'string' || !fragment.trim() || fragment.length > 131072 || !range(token,1,Number.MAX_SAFE_INTEGER)) return null;
  const dark = theme === 'dark';
  const textColor = dark ? '#E6E8EC' : '#18191C';
  const colorScheme = dark ? 'dark' : 'light';
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="${colorScheme}"><meta http-equiv="Content-Security-Policy" content="default-src 'none';${hasAuthorizedImage === true ? ' img-src data:;' : ''} script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>html,body{margin:0;padding:0;overflow:hidden;background:transparent;color:${textColor};color-scheme:${colorScheme}}#wf-preview-root{display:flow-root;overflow-wrap:anywhere;box-sizing:border-box;width:100%;color:inherit}#wf-preview-root svg{max-width:100%;height:auto}#wf-preview-root > svg:only-child{display:block;width:100%;max-width:100%;height:auto}#wf-preview-root img{max-width:100%;height:auto}</style><main id="wf-preview-root">${fragment}</main><script nonce="${nonce}">(() => {const root=document.getElementById('wf-preview-root');let prev='';const emit=(m)=>{if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(m);else if(window.parent&&window.parent!==window)window.parent.postMessage(m,'*');};const report=()=>{const r=root.getBoundingClientRect();const msg=JSON.stringify({type:'${marker}',token:${token},height:Math.ceil(Math.max(r.height,root.scrollHeight)),width:Math.round(r.width)});if(prev!==msg&&(window.ReactNativeWebView||(window.parent&&window.parent!==window))){prev=msg;emit(msg);${reportLayout===true ? `if(root.firstElementChild)emit(JSON.stringify({type:'wf-controlled-layout',token:${token},child:Math.round(root.firstElementChild.getBoundingClientRect().height),root:Math.ceil(r.height)}));` : ''}}};${hasAuthorizedImage===true ? `const image=()=>{for(const i of root.querySelectorAll('img'))if(i.complete&&i.naturalWidth)emit(JSON.stringify({type:'wf-controlled-image',token:${token},width:i.naturalWidth,height:i.naturalHeight}));};root.addEventListener('load',image,true);window.addEventListener('load',image);requestAnimationFrame(image);` : ''}window.__wfUpdateRoot=(stylesText,bodyHtml)=>{const first=root.firstElementChild;if(first&&first.tagName==='STYLE'){if(first.textContent!==stylesText)first.textContent=stylesText;while(first.nextSibling)root.removeChild(first.nextSibling);if(bodyHtml)root.insertAdjacentHTML('beforeend',bodyHtml);}else{root.innerHTML='<style>'+stylesText+'</style>'+bodyHtml;}report();requestAnimationFrame(report);${hasAuthorizedImage===true ? 'image();' : ''}};window.addEventListener('message',(e)=>{const d=e&&e.data;if(d&&d.type==='wf-update-root'&&d.token===${token}&&typeof d.styles==='string'&&typeof d.body==='string')window.__wfUpdateRoot(d.styles,d.body);});new ResizeObserver(report).observe(root);window.addEventListener('load',report);window.addEventListener('resize',report);root.addEventListener('load',report,true);if(document.fonts)document.fonts.ready.then(report);requestAnimationFrame(report)})();</script>`;
}
export function createHeightCache(limit=32) {
 const entries = new Map();
 return {get(key) {const n=entries.get(key);if(n!==undefined){entries.delete(key);entries.set(key,n);}return n;},set(key,height){entries.delete(key);entries.set(key,height);if(entries.size>limit)entries.delete(entries.keys().next().value);}};
}
