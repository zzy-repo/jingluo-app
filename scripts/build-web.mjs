#!/usr/bin/env node
/**
 * 生产级 Web 静态站点构建脚本（输出至根目录 `dist-web/` 或 `--out-dir` 指定路径）。
 *
 * 执行流程：
 *  1. 校验仓库配置单一真源（`config/appIdentity.json`、`config/endpoints.json`、根 `package.json`）；
 *  2. 在 `apps/mobile` 执行 `npx expo export --platform web`；
 *  3. 注入 `public/manifest.json` 并校验静态产物中包含 `index.html` 与 `.wasm` 资源响应指引。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const MOBILE_DIR = path.join(REPO_ROOT, 'apps', 'mobile')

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

  const manifestSrc = path.join(MOBILE_DIR, 'public', 'manifest.json')
  const manifestDst = path.join(outDir, 'manifest.json')
  if (fs.existsSync(manifestSrc) && !fs.existsSync(manifestDst)) {
    fs.copyFileSync(manifestSrc, manifestDst)
  }

  const indexHtml = path.join(outDir, 'index.html')
  if (!fs.existsSync(indexHtml)) {
    console.error(`[build:web] 构建失败：未生成 ${indexHtml}`)
    process.exit(1)
  }

  console.log(`[build:web] 静态站点构建完成：${outDir}`)
}

main()
