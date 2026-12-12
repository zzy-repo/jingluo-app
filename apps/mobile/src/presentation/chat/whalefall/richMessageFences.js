import { admitControlledDocument } from './controlled-html/admission.mjs';

const PREVIEW_DOCUMENT_CACHE_LIMIT = 256;
const previewDocumentCache = new Map();

export function previewDocument(type, source, options) {
  const mode = options?.mode === 'silent' ? 'silent' : 'strict';
  const cacheKey = `${String(type)}|${mode}|${String(source)}`;
  if (previewDocumentCache.has(cacheKey)) {
    const hit = previewDocumentCache.get(cacheKey);
    previewDocumentCache.delete(cacheKey);
    previewDocumentCache.set(cacheKey, hit);
    return hit;
  }
  const value = admitControlledDocument(type, source, options);
  previewDocumentCache.set(cacheKey, value);
  if (previewDocumentCache.size > PREVIEW_DOCUMENT_CACHE_LIMIT) {
    previewDocumentCache.delete(previewDocumentCache.keys().next().value);
  }
  return value;
}

// Tag chooses the parser, never the permission. Aliases use the same gate.
const RICH = new Map([['html', 'html'], ['svg', 'svg'], ['whalefall-svg', 'svg'], ['whalefall-html', 'html']]);
// Only call at a trusted host boundary. Do not derive intent from prompt or provider metadata.
export function replyModeOf(value, fallback = 'ambiguous') {
  if (value === undefined) return fallback;
  return ['display', 'mixed', 'source', 'ambiguous'].includes(value) ? value : 'ambiguous';
}

function automaticIntent(span, mode) {
  return mode === 'display' || (mode === 'mixed' && span.explicit);
}

/**
 * Buffer incomplete `<style>...` blocks and incomplete trailing HTML tags inside
 * an open `html` fence so raw CSS rules never leak into visible text nodes.
 */
export function bufferStreamingOpenHtml(rawBody) {
  const source = typeof rawBody === 'string' ? rawBody : '';
  if (!source) return Object.freeze({ source: '', hasUnclosedStyle: false, rawStyleBufferedChars: 0 });
  const openRe = /<style(?:\s[^>]*)?>/gi;
  let lastOpenIdx = -1;
  let match;
  while ((match = openRe.exec(source)) !== null) {
    lastOpenIdx = match.index;
  }
  let cut = source;
  let hasUnclosedStyle = false;
  let rawStyleBufferedChars = 0;
  if (lastOpenIdx !== -1) {
    const afterOpen = source.slice(lastOpenIdx);
    if (!/<\/style\s*>/i.test(afterOpen)) {
      hasUnclosedStyle = true;
      rawStyleBufferedChars = source.length - lastOpenIdx;
      cut = source.slice(0, lastOpenIdx);
    }
  }
  const lastLt = cut.lastIndexOf('<');
  const lastGt = cut.lastIndexOf('>');
  if (lastLt > lastGt) {
    const trailing = cut.slice(lastLt);
    if (/^<\/?s(?:t(?:y(?:l(?:e)?)?)?)?$/i.test(trailing) || !trailing.includes('\n')) {
      cut = cut.slice(0, lastLt);
    }
  }
  return Object.freeze({ source: cut, hasUnclosedStyle, rawStyleBufferedChars });
}

const preflightStrict = new WeakMap();
const preflightSilent = new WeakMap();
function preflightDoc(span, source, htmlSanitizeMode) {
  const cache = htmlSanitizeMode === 'silent' ? preflightSilent : preflightStrict;
  if (!cache.has(span)) {
    const doc = previewDocument(span.type, source, { mode: htmlSanitizeMode });
    cache.set(span, { diagnostic: doc.diagnostic ?? null, telemetry: doc.telemetry ?? null });
  }
  return cache.get(span);
}

// Incremental line scan: never decide on a partial closing line; finish() accepts EOF.
export function createRichFenceScanner() {
  let offset = 0;
  let searched = 0;
  let open = null;
  let opaqueUntil = null;
  const spans = [];
  function scan(text, finished = false) {
    while (offset < text.length) {
      const nl = text.indexOf('\n', searched);
      if (nl === -1 && !finished) { searched = text.length; break; }
      const end = nl === -1 ? text.length : nl + 1;
      const line = text.slice(offset, nl === -1 ? end : nl).replace(/\r$/, '');
      if (opaqueUntil !== null) {
        if (opaqueUntil.test(line)) opaqueUntil = null;
      } else if (open !== null) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (close && close[1][0] === open.marker[0] && close[1].length >= open.marker.length) {
          if (open.type !== undefined) spans.push({ start: open.start, end, body: open.body, bodyEnd: offset, type: open.type, explicit: open.explicit });
          open = null;
        }
      } else {
        // Opaque Markdown HTML forms may contain fence-looking text that is not a code block.
        const opaque = /^ {0,3}<(?:!--|!\[CDATA\[|\?|(?:script|pre|style|textarea)(?=[\s>]|$))/i.exec(line);
        if (opaque) {
          const marker = opaque[0].trimStart().slice(1).toLowerCase();
          const stop = marker === '!--' ? /-->/ : marker === '![cdata[' ? /\]\]>/ : marker === '?' ? /\?>/ : new RegExp(`</${marker}\\s*>`, 'i');
          if (!stop.test(line.slice(opaque[0].length))) opaqueUntil = stop;
        }
        const fence = opaque === null ? /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line) : null;
        if (fence && (fence[2][0] === '~' || !fence[3].includes('`'))) {
          // Indented/container fences remain code; never promote from uncertain Markdown context.
          const tag = fence[3].trim().toLowerCase();
          const type = fence[1] === '' ? RICH.get(tag) : undefined;
          open = { start: offset, body: end, marker: fence[2], type, explicit: tag.startsWith('whalefall-') };
        }
      }
      offset = end;
      searched = end;
    }
    return spans;
  }
  return {
    scan,
    openSpan(text, mode) {
      if (!open || open.type !== 'html' || !automaticIntent(open, mode)) return null;
      return {
        start: open.start,
        end: text.length,
        body: open.body,
        bodyEnd: text.length,
        type: open.type,
        explicit: open.explicit,
        open: true,
      };
    },
    pending(text, mode) {
      if (!open?.type || !automaticIntent(open, mode)) return null;
      const preview = open.type === 'html'
        ? bufferStreamingOpenHtml(text.slice(open.body)).source.slice(0, 160)
        : text.slice(open.body, open.body + 160);
      return Object.freeze({ placeholder: '内容尚未闭合', preview, admitsNow: false });
    },
  };
}

// Only the host delivery call supplies these records. Copy them now so a caller
// cannot change the intent after the stream has started. Offsets are UTF-16.
export function snapshotRichPresentation(presentation) {
  const records = new Map();
  if (!Array.isArray(presentation)) return records;
  for (const entry of presentation) {
    if (!entry || !Number.isSafeInteger(entry.start) || entry.start < 0) continue;
    if (records.has(entry.start) || typeof entry.rawText !== 'string'
      || !['inline', 'source'].includes(entry.mode)) {
      records.set(entry.start, null); // Duplicate or malformed selection fails closed.
      continue;
    }
    records.set(entry.start, { rawText: entry.rawText, mode: entry.mode });
  }
  return records;
}

export function deriveRichMarkdown(item, block, text, spans, presentation, replyMode, options = {}) {
  const htmlSanitizeMode = options?.htmlSanitizeMode === 'silent' ? 'silent' : 'strict';
  const pieces = [];
  let cursor = item.start;
  function markdown(end) {
    const rawText = text.slice(cursor, end);
    if (!rawText.trim()) return;
    const id = cursor === item.start ? block.id : `${block.id}:tail-${cursor}`;
    pieces.push({ item: { ...item, start: cursor, end, rawText }, block: { ...block, id, payload: { text: rawText } } });
  }
  for (const span of spans) {
    if (span.start < cursor || span.end > item.end) continue;
    const rawText = text.slice(span.start, span.end);
    const intent = presentation?.get(span.start);
    const approved = presentation?.has(span.start)
      ? intent?.mode === 'inline' && intent.rawText === rawText
      : automaticIntent(span, replyMode);
    if (!approved) continue;
    markdown(span.start);
    if (span.open === true) {
      const openInnerSource = text.slice(span.body, span.bodyEnd);
      const buffered = bufferStreamingOpenHtml(openInnerSource);
      pieces.push({
        item: {
          ...item,
          kind: span.type,
          start: span.start,
          end: span.end,
          rawText,
          sourceText: openInnerSource,
          streamingOpen: true,
          hasUnclosedStyle: buffered.hasUnclosedStyle,
          rawStyleBufferedChars: buffered.rawStyleBufferedChars,
        },
        block: { ...block, id: `${block.id}:${span.type}-${span.start}`, type: span.type, payload: { source: buffered.source } },
      });
      cursor = span.end;
      continue;
    }
    const source = text.slice(span.body, span.bodyEnd);
    const cleanSource = source.replace(/\r?\n$/, '');
    const { diagnostic: code, telemetry } = preflightDoc(span, source, htmlSanitizeMode);
    if (code !== null) {
      pieces.push({
        item: { ...item, start: span.start, end: span.end, rawText, sourceText: cleanSource, admitted: false, rejectedCode: code },
        block: { ...block, id: `${block.id}:${span.type}-${span.start}`, payload: { text: rawText } },
      });
      cursor = span.end;
      continue;
    }
    pieces.push({
      item: { ...item, kind: span.type, start: span.start, end: span.end, rawText, sourceText: cleanSource, ...(telemetry ? { telemetry } : {}) },
      block: { ...block, id: `${block.id}:${span.type}-${span.start}`, type: span.type, payload: { source } },
    });
    cursor = span.end;
  }
  if (pieces.length === 0) return [{ item, block }];
  markdown(item.end);
  return pieces;
}
