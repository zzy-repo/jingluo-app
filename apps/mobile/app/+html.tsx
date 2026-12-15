import { ScrollViewStyleReset } from 'expo-router/html'
import type { ReactNode } from 'react'

const WEB_MANIFEST_PUBLIC_URL = '/manifest.json'
const APPLE_TOUCH_ICON_PUBLIC_URL = '/apple-touch-icon.png'
const WEB_ICON_192_PUBLIC_URL = '/icon-192.png'

const MOBILE_WEB_FOUNDATION_CSS = `
:root {
  --jl-safe-top: env(safe-area-inset-top, 0px);
  --jl-safe-right: env(safe-area-inset-right, 0px);
  --jl-safe-bottom: env(safe-area-inset-bottom, 0px);
  --jl-safe-left: env(safe-area-inset-left, 0px);
  color-scheme: light dark;
}

html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  background-color: #FFFFFF;
  overflow: hidden;
  overscroll-behavior: none;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  -webkit-tap-highlight-color: transparent;
}

@media (prefers-color-scheme: dark) {
  html, body {
    background-color: #151517;
  }
}

#root {
  position: fixed;
  left: 0;
  right: 0;
  top: var(--app-viewport-top, 0px);
  width: 100%;
  height: var(--app-viewport-height, 100vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

@supports (height: 100dvh) {
  #root {
    height: var(--app-viewport-height, 100dvh);
  }
}

/* 防止 iOS Safari 与移动端 WebKit 在点击输入框时因字号小于 16px 触发页面自动放大 */
@media (hover: none) and (pointer: coarse) {
  input, textarea, select {
    font-size: max(16px, 1em) !important;
  }
}

/* 置顶会话拖拽手柄：阻止手机浏览器垂直滚动手势派发 pointercancel 中断拖拽 */
[data-pin-drag-handle="1"] {
  touch-action: none;
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}

[data-pin-drag-handle="1"]:active {
  cursor: grabbing;
}

/* 320px - 360px 窄屏手机防横向溢出兜底 */
* {
  box-sizing: border-box;
}
`

export default function HtmlRoot({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <html lang="zh-CN">
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=5, viewport-fit=cover"
        />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#FFFFFF" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151517" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content="鲸落" />
        <meta name="format-detection" content="telephone=no" />
        <link rel="manifest" href={WEB_MANIFEST_PUBLIC_URL} />
        <link rel="apple-touch-icon" sizes="180x180" href={APPLE_TOUCH_ICON_PUBLIC_URL} />
        <link rel="icon" type="image/png" sizes="192x192" href={WEB_ICON_192_PUBLIC_URL} />
        <ScrollViewStyleReset />
        <style id="jingluo-mobile-web-foundation" dangerouslySetInnerHTML={{ __html: MOBILE_WEB_FOUNDATION_CSS }} />
      </head>
      <body>{children}</body>
    </html>
  )
}
