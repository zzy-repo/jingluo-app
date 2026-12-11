// Pure normal-chat projection adapter. The SDK calls this only after its own
// Mermaid preflight. No lease, engine document or WebView is created in render.
export const chatGraphicsRoute = Object.freeze({
  prepare(request) {
    const metadata = {blockId:request.blockId, blockRevision:request.revision, blockKind:'mermaid', diagnosticCode:null};
    const fallbackSource = {
      kind: 'text', nodeId: `${request.nodeId}/source`, style: {fontFamily: 'monospace'},
      accessibilityRole: 'text', accessibilityLabel: null, metadata, text: request.source, selectable: true,
    };
    return {ok: true, plan: {reasonCode: 'CHAT_OFFICIAL_DEFERRED'}, document: {assetVersion: '11.12.0'}, node: {
      kind: 'container', nodeId: request.nodeId, style: {}, layout: 'column',
      accessibilityRole: 'group', accessibilityLabel: null, metadata, children: [fallbackSource], chatGraphic: Object.freeze({...request}),
    }};
  },
});

export function graphicViewerGraceMs(build) {
  return build?.hotfix && build.enabledByIntegrator?.includes('bounded-graphic-retention') ? 500 : 0;
}

export function currentGraphicViewer(viewer, identity, {visible, foreground, prepaint, retain}) {
  if (viewer?.identity !== identity || !foreground || !prepaint || (!visible && !retain)) return null;
  return viewer;
}

export const GRAPHICS_ENVELOPE_LIMIT = 2_100_000; // ≥ 1 MiB SVG plus bounded JSON escaping
export const allowGraphicsNavigation = (request) => request?.url === 'about:blank';
export const isolatedGraphicsProps = Object.freeze({
  // Force requests into our deny-by-default callback, not the library's external URL handler.
  originWhitelist: ['*'], onShouldStartLoadWithRequest: allowGraphicsNavigation,
  allowFileAccess: false, allowFileAccessFromFileURLs: false, allowUniversalAccessFromFileURLs: false,
  domStorageEnabled: false, thirdPartyCookiesEnabled: false, sharedCookiesEnabled: false,
  geolocationEnabled: false, cacheEnabled: false, incognito: true, mixedContentMode: 'never',
  setSupportMultipleWindows: false, javaScriptCanOpenWindowsAutomatically: false, saveFormDataDisabled: true,
});

// The SDK owns the sanitized SVG bytes (8 entries / 1 MiB). This index holds
// identity only and prunes evicted entries; never holds a second copy of SVG.
export function createGraphicCacheIndex(host) {
  const index = new Map();
  const key = request => JSON.stringify([request.key.scopeKey, request.key.documentId, request.epoch, request.blockId, request.blockRevision, request.theme, request.widthPx, request.heightPx, request.fontScale]);
  return {
    get(request) {
      const k = key(request);
      const hit = index.get(k);
      if (!hit || hit.source !== request.source) return null;
      const entry = host.getCachedEntry(hit.cacheKey);
      if (!entry) index.delete(k);
      return entry;
    },
    remember(request, result) {
      if (!result.ok || !host.getCachedEntry(result.cacheKey)) return;
      for (const [k, hit] of index) if (!host.getCachedEntry(hit.cacheKey)) index.delete(k);
      index.set(key(request), {source: request.source, cacheKey: result.cacheKey});
    },
  };
}
