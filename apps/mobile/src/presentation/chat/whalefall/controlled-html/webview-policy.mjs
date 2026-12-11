export const controlledPreviewWebViewProps = Object.freeze({
  originWhitelist: ['*'], javaScriptEnabled: true, cacheEnabled: false, incognito: true,
  thirdPartyCookiesEnabled: false, saveFormDataDisabled: true, domStorageEnabled: false,
  allowFileAccess: false, allowFileAccessFromFileURLs: false, allowUniversalAccessFromFileURLs: false,
  mixedContentMode: 'never', setSupportMultipleWindows: false, javaScriptCanOpenWindowsAutomatically: false,
  scrollEnabled: false, nestedScrollEnabled: false, overScrollMode: 'never',
});
export const allowControlledPreviewNavigation = request => request.url === 'about:blank';
