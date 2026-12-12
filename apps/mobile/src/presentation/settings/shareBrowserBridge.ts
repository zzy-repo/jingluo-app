import { SHARE_API_PATH, shareIdOf, type ShareFetchResponse } from './shareLinkImport.js'

// 真实多轮长对话分享（约 5000+ 条消息）JSON 响应可达 10–20MiB；上限放宽至 32MiB 以兼容大分享并继续拦截失控载荷。
export const SHARE_BROWSER_LIMIT = 32 * 1024 * 1024
const BRIDGE_TEXT_LIMIT = SHARE_BROWSER_LIMIT * 2 + 1024
export const SHARE_BROWSER_TIMEOUT = 30_000
const origin = 'https://chat.deepseek.com'

export const canonicalSharePage = (link: string): string | null => {
  const parsed = shareIdOf(link)
  return parsed.ok ? `${origin}/share/${parsed.value}` : null
}

/** 校验 WebView 导航 URL 是否仍在同一官方分享页（允许规范化斜杠/查询参数，拒绝其它分享或外站）。 */
export const isAllowedShareNavigation = (url: string, page: string): boolean => {
  if (canonicalSharePage(page) !== page) return false
  if (canonicalSharePage(url) === page) return true
  try {
    const parsed = new URL(url)
    return parsed.origin === origin
  } catch {
    return false
  }
}

const CAPTURE_SYMBOL_KEY = '__jingluo_share_capture__'
const CAPTURE_PENDING_SYMBOL_KEY = '__jingluo_share_capture_pending__'

const matchesPageSource = (): string => `const matchesPage=()=>{
  const h=String(location.href||'');
  if(h===page)return true;
  if(!h.startsWith(page))return false;
  const r=h.slice(page.length);
  return r==='/'||r[0]==='?'||r[0]==='#'||(r[0]==='/'&&(r[1]==='?'||r[1]==='#'));
};`

/**
 * 页面加载前注入脚本：旁路监听页面自身对官方分享接口的成功响应并缓存。
 * 只读克隆 `GET /api/v0/share/content?share_id=<id>` 的 `200 application/json` 有效载荷，
 * 同时登记飞行中的克隆 Promise，确保大体积分享在页面壳就绪后立即点击确认也能直接等待并复用同一次请求。
 */
export const shareCaptureScript = (page: string): string => {
  if (canonicalSharePage(page) !== page) throw new Error('invalid share page')
  const id = page.slice(`${origin}/share/`.length)
  return `void (()=>{
    const page=${JSON.stringify(page)}, origin=${JSON.stringify(origin)}, apiPath=${JSON.stringify(SHARE_API_PATH)}, id=${JSON.stringify(id)};
    ${matchesPageSource()}
    if (window.top!==window || !matchesPage() || typeof Symbol!=='function') return;
    const captureKey=Symbol.for(${JSON.stringify(CAPTURE_SYMBOL_KEY)});
    const pendingKey=Symbol.for(${JSON.stringify(CAPTURE_PENDING_SYMBOL_KEY)});
    const installedKey=Symbol.for('__jingluo_share_capture_installed__');
    if (window[installedKey]===page) return;
    window[installedKey]=page;
    const isTargetApi=(rawUrl)=>{
      try{
        const u=new URL(String(rawUrl||''), location.href);
        return u.origin===origin && u.pathname===apiPath && u.searchParams.get('share_id')===id;
      }catch{return false;}
    };
    const utf8BytesWithin=(text, limit)=>{
      let bytes=0;
      for(let i=0;i<text.length;i+=1){
        const c=text.charCodeAt(i);
        if(c<0x80)bytes+=1;
        else if(c<0x800)bytes+=2;
        else if(c>=0xd800&&c<=0xdbff&&i+1<text.length){
          const low=text.charCodeAt(i+1);
          if(low>=0xdc00&&low<=0xdfff){bytes+=4;i+=1;}else{bytes+=3;}
        }else{bytes+=3;}
        if(bytes>limit)return false;
      }
      return true;
    };
    const saveCandidate=(rawUrl, contentType, text)=>{
      try{
        if(!matchesPage() || !isTargetApi(rawUrl)) return;
        if(String(contentType||'').split(';')[0].trim().toLowerCase()!=='application/json') return;
        if(typeof text!=='string' || text.length===0 || text.length>${SHARE_BROWSER_LIMIT} || !utf8BytesWithin(text, ${SHARE_BROWSER_LIMIT})) return;
        const body=JSON.parse(text);
        if(!body || body.code!==0 || !body.data || body.data.biz_code!==0) return;
        const biz=body.data.biz_data;
        if(!biz || !Array.isArray(biz.messages) || biz.messages.length===0) return;
        window[captureKey]={page,id,text};
      }catch{}
    };
    if (typeof window.fetch==='function') {
      const origFetch=window.fetch;
      window.fetch=function(input, init){
        const rawUrl=typeof input==='string'?input:(input&&typeof input.url==='string'?input.url:String(input||''));
        const method=String((init&&init.method)||(input&&typeof input==='object'&&input.method)||'GET').toUpperCase();
        const pending=origFetch.apply(this, arguments);
        if (method==='GET' && isTargetApi(rawUrl) && pending && typeof pending.then==='function') {
          const tracked=pending.then((res)=>{
            try{
              if(!res || res.status!==200) return;
              const finalUrl=res.url||rawUrl;
              const ct=res.headers&&typeof res.headers.get==='function'?res.headers.get('Content-Type'):'';
              if(typeof res.clone==='function'){
                return res.clone().text().then((txt)=>{saveCandidate(finalUrl, ct, txt);}, ()=>{});
              }
            }catch{}
          }, ()=>{});
          window[pendingKey]={page,id,promise:tracked};
        }
        return pending;
      };
    }
    if (typeof XMLHttpRequest==='function' && XMLHttpRequest.prototype) {
      const meta=typeof WeakMap==='function'?new WeakMap():null;
      const origOpen=XMLHttpRequest.prototype.open;
      const origSend=XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open=function(method, url){
        try{ if(meta) meta.set(this, {method:String(method||'GET').toUpperCase(), url:String(url||'')}); }catch{}
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send=function(){
        try{
          const info=meta?meta.get(this):null;
          if(info && info.method==='GET' && isTargetApi(info.url) && typeof this.addEventListener==='function'){
            let resolvePending=()=>{};
            const xhrPromise=new Promise((resolve)=>{resolvePending=resolve;});
            window[pendingKey]={page,id,promise:xhrPromise};
            this.addEventListener('loadend', ()=>resolvePending(), {once:true});
            this.addEventListener('load', ()=>{
              try{
                if(this.status!==200 || (this.responseType!=='' && this.responseType!=='text')) return;
                saveCandidate(this.responseURL||info.url, this.getResponseHeader('Content-Type'), this.responseText);
              }catch{}
            }, {once:true});
          }
        }catch{}
        return origSend.apply(this, arguments);
      };
    }
  })(); true;`
}

export const shareReadScript = (page: string, attempt: string): string => {
  if (canonicalSharePage(page) !== page) throw new Error('invalid share page')
  const id = page.slice(`${origin}/share/`.length)
  return `void (async()=>{
    const page=${JSON.stringify(page)}, attempt=${JSON.stringify(attempt)}, id=${JSON.stringify(id)};
    ${matchesPageSource()}
    if (window.top!==window || !matchesPage()) return;
    const post=(status,text)=>{ if(matchesPage()) window.ReactNativeWebView.postMessage(JSON.stringify({page,attempt,status,text})); };
    let captured=typeof Symbol==='function'?window[Symbol.for(${JSON.stringify(CAPTURE_SYMBOL_KEY)})]:null;
    const pendingCapture=typeof Symbol==='function'?window[Symbol.for(${JSON.stringify(CAPTURE_PENDING_SYMBOL_KEY)})]:null;
    if ((!captured || captured.page!==page || captured.id!==id) && pendingCapture && pendingCapture.page===page && pendingCapture.id===id && pendingCapture.promise && typeof pendingCapture.promise.then==='function') {
      try { await pendingCapture.promise; } catch {}
      captured=typeof Symbol==='function'?window[Symbol.for(${JSON.stringify(CAPTURE_SYMBOL_KEY)})]:null;
    }
    if (captured && captured.page===page && captured.id===id && typeof captured.text==='string') {
      const packet=JSON.stringify({page,attempt,status:200,text:captured.text});
      if(packet.length>${BRIDGE_TEXT_LIMIT}){post(413,null);return;}
      if(matchesPage()){window.ReactNativeWebView.postMessage(packet);return;}
    }
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),${SHARE_BROWSER_TIMEOUT});
    try {
      const r=await fetch(${JSON.stringify(`${SHARE_API_PATH}?share_id=${encodeURIComponent(id)}`)}, {method:'GET',credentials:'same-origin',redirect:'error',headers:{Accept:'application/json'},signal:controller.signal});
      if(r.status!==200){post(r.status,null);return;}
      if((r.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase()!=='application/json'||!r.body||Number(r.headers.get('Content-Length'))>${SHARE_BROWSER_LIMIT}){post(200,null);return;}
      const reader=r.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
      let size=0,text='';
      while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
        if(size>${SHARE_BROWSER_LIMIT}){void reader.cancel();post(200,null);return;}
        text+=decoder.decode(value,{stream:true});}
      const finalText = text + decoder.decode();
      const packet = JSON.stringify({ page, attempt, status: 200, text: finalText });
      if (packet.length > ${BRIDGE_TEXT_LIMIT}) {
        // 二次 JSON 转义后超限，主动回传 413 立即失败结算，避免宿主静默等待 31 秒超时（INV-09）。
        post(413, null);
        return;
      }
      if (matchesPage()) window.ReactNativeWebView.postMessage(packet);
    }catch{post(0,null);}finally{clearTimeout(timer);}
  })(); true;`
}

export const readShareBridge = (data: string, senderUrl: string, page: string, attempt: string): ShareFetchResponse | null => {
  // Android WebMessageListener reports the sender origin; older transports report the full URL.
  if (canonicalSharePage(page) !== page) return null
  if ((senderUrl !== origin && senderUrl !== `${origin}/` && canonicalSharePage(senderUrl) !== page) || data.length > BRIDGE_TEXT_LIMIT) return null
  try {
    const message = JSON.parse(data) as { page?: unknown; attempt?: unknown; status?: unknown; text?: unknown } | null
    if (message?.page !== page || message.attempt !== attempt || typeof message.status !== 'number' || !Number.isInteger(message.status)) return null
    const status = message.status
    if (status !== 200) return { status, body: null }
    const text = message.text
    if (typeof text !== 'string' || text.length > SHARE_BROWSER_LIMIT) return { status, body: null }
    // 零对象分配统计 UTF-8 字节数，避免 500 万字符长会话用 `for..of` 触发百万级临时单字符分配。
    let bytes = 0
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code < 0x80) {
        bytes += 1
      } else if (code < 0x800) {
        bytes += 2
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const low = text.charCodeAt(i + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          bytes += 4
          i += 1
        } else {
          bytes += 3
        }
      } else {
        bytes += 3
      }
      if (bytes > SHARE_BROWSER_LIMIT) return { status, body: null }
    }
    try { return { status, body: JSON.parse(text) as unknown } } catch { return { status, body: null } }
  } catch { return null }
}
