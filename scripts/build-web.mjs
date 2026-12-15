#!/usr/bin/env node
/**
 * 生产级 Web 静态站点构建脚本（输出至根目录 `dist-web/` 或 `--out-dir` 指定路径）。
 *
 * 执行流程：
 *  1. 校验仓库配置单一真源（`config/appIdentity.json`、`config/endpoints.json`、根 `package.json`）；
 *  2. 在 `apps/mobile` 执行 `npx expo export --platform web`；
 *  3. 对齐 `dist-web/manifest.json`、桌面图标资源与 `dist-web/index.html`：构建后确定性注入
 *     `viewport-fit=cover`、`apple-mobile-web-app-status-bar-style="black-translucent"`、
 *     `apple-touch-icon.png`、安全区 CSS 变量 `--jl-safe-*` 与 `#root` 软键盘视口跟随层，
 *     并清除任何 `#0F162F` 启动深蓝顶栏残留。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const MOBILE_DIR = path.join(REPO_ROOT, 'apps', 'mobile')

const VIEWPORT_META_TAG =
  '<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=5, viewport-fit=cover" />'

const FOUNDATION_STYLE_TAG = `<style id="jingluo-mobile-web-foundation">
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
@media (hover: none) and (pointer: coarse) {
  input, textarea, select {
    font-size: max(16px, 1em) !important;
  }
}
[data-pin-drag-handle="1"] {
  touch-action: none;
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}
[data-pin-drag-handle="1"]:active {
  cursor: grabbing;
}
* {
  box-sizing: border-box;
}
</style>`

const PUBLIC_STATIC_ASSETS = [
  'manifest.json',
  'apple-touch-icon.png',
  'icon-192.png',
  'icon-512.png',
]

/**
 * 将 Expo SPA 默认导出的 `index.html` 规范化为无顶栏截断条的移动端沉浸式壳：
 *  - 强制升级 `<meta name="viewport">` 含 `viewport-fit=cover`；
 *  - 移除任何旧版或 Expo 从 splash 提取的 `<meta name="theme-color">`（如 `#0F162F`），改写为与聊天主界面一致的浅/深底色；
 *  - 注入 `apple-mobile-web-app-status-bar-style="black-translucent"`、`apple-touch-icon.png` 与 `--jl-safe-*` / `#root` 基础层。
 */
export const injectMobileWebHeadIntoHtml = (rawHtml, appTitle = '鲸落') => {
  let html = String(rawHtml)

  // 1. 替换或注入含 viewport-fit=cover 的 viewport meta
  if (/<meta\b[^>]*\bname=["']viewport["'][^>]*>/i.test(html)) {
    html = html.replace(/<meta\b[^>]*\bname=["']viewport["'][^>]*>/gi, VIEWPORT_META_TAG)
  } else {
    html = html.replace(/<head(\b[^>]*)>/i, `<head$1>\n  ${VIEWPORT_META_TAG}`)
  }

  // 2. 清除所有既有 theme-color / status-bar-style，避免 #0F162F 残留
  html = html.replace(/<meta\b[^>]*\bname=["']theme-color["'][^>]*>\s*/gi, '')
  html = html.replace(/<meta\b[^>]*\bname=["']apple-mobile-web-app-status-bar-style["'][^>]*>\s*/gi, '')

  const extraHeadTags = [
    '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#FFFFFF" />',
    '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151517" />',
  ]
  if (!/\bname=["']mobile-web-app-capable["']/i.test(html)) {
    extraHeadTags.push('<meta name="mobile-web-app-capable" content="yes" />')
  }
  if (!/\bname=["']apple-mobile-web-app-capable["']/i.test(html)) {
    extraHeadTags.push('<meta name="apple-mobile-web-app-capable" content="yes" />')
  }
  extraHeadTags.push('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />')
  if (!/\bname=["']apple-mobile-web-app-title["']/i.test(html)) {
    extraHeadTags.push(`<meta name="apple-mobile-web-app-title" content="${appTitle}" />`)
  }
  if (!/\bname=["']format-detection["']/i.test(html)) {
    extraHeadTags.push('<meta name="format-detection" content="telephone=no" />')
  }
  if (!/<link\b[^>]*\brel=["']manifest["']/i.test(html)) {
    extraHeadTags.push('<link rel="manifest" href="/manifest.json" />')
  }
  if (!/<link\b[^>]*\brel=["']apple-touch-icon["']/i.test(html)) {
    extraHeadTags.push('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />')
  }
  if (!/<link\b[^>]*\bhref=["']\/icon-192\.png["']/i.test(html)) {
    extraHeadTags.push('<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />')
  }
  if (!/id=["']jingluo-mobile-web-foundation["']/i.test(html) && !/--jl-safe-top\s*:/.test(html)) {
    extraHeadTags.push(FOUNDATION_STYLE_TAG)
  }

  html = html.replace(/<\/head>/i, `  ${extraHeadTags.join('\n  ')}\n</head>`)
  return html
}

const parseOutDir = (argv) => {
  const idx = argv.indexOf('--out-dir')
  if (idx >= 0 && argv[idx + 1]) {
    return path.resolve(REPO_ROOT, argv[idx + 1])
  }
  return path.join(REPO_ROOT, 'dist-web')
}

const main = () => {
  const argv = process.argv.slice(2)
  const dryRun = argv.includes('--dry-run')
  const outDir = parseOutDir(argv)

  const identity = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'appIdentity.json'), 'utf8'))
  const endpoints = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'endpoints.json'), 'utf8'))
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))

  if (!identity?.label?.zh || !endpoints?.consume?.baseUrl || !rootPkg?.version) {
    console.error('[build:web] 配置真源缺失关键字段（label.zh / consume.baseUrl / version）')
    process.exit(1)
  }

  console.log(`[build:web] 目标产物目录: ${outDir}`)
  console.log(`[build:web] 应用标识: ${identity.label.zh} v${rootPkg.version}`)

  if (dryRun) {
    console.log('[build:web] --dry-run 预检通过，未执行打包命令。')
    return
  }

  fs.rmSync(outDir, { recursive: true, force: true })

  const result = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['expo', 'export', '--platform', 'web', '--output-dir', outDir],
    {
      cwd: MOBILE_DIR,
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'production' },
    },
  )

  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }

  for (const assetName of PUBLIC_STATIC_ASSETS) {
    const src = path.join(MOBILE_DIR, 'public', assetName)
    const dst = path.join(outDir, assetName)
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst)
    }
  }

  const indexHtml = path.join(outDir, 'index.html')
  if (!fs.existsSync(indexHtml)) {
    console.error(`[build:web] 构建失败：未生成 ${indexHtml}`)
    process.exit(1)
  }

  const normalizedHtml = injectMobileWebHeadIntoHtml(
    fs.readFileSync(indexHtml, 'utf8'),
    identity.label.zh,
  )
  fs.writeFileSync(indexHtml, normalizedHtml, 'utf8')

  console.log(`[build:web] 静态站点构建完成：${outDir}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
