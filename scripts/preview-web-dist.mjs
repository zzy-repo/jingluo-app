#!/usr/bin/env node
/**
 * 生产构建产物本地同源预览服务器（内置 `/api/v1`、`/v1` SSE 无缓冲流式转发与 `/compact-api` 上下文压缩同源反代）。
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const DIST_DIR = path.join(REPO_ROOT, 'dist-web')
const endpoints = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'endpoints.json'), 'utf8'))

const PORT = Number(process.env.WEB_PREVIEW_PORT ?? 8090)
const consumeUpstream = new URL(endpoints.consume.baseUrl)
const compactUpstream = endpoints.contextCompaction?.baseUrl ? new URL(endpoints.contextCompaction.baseUrl) : null

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
}

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'origin',
  'referer',
])

const forwardProxy = (req, res, upstream, targetPath) => {
  const client = upstream.protocol === 'https:' ? https : http
  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (!HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
      headers[key] = value
    }
  }
  headers.host = upstream.host

  const proxyReq = client.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: targetPath,
      headers,
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    },
  )

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    }
    res.end(JSON.stringify({ code: 502, message: err.message }))
  })
  req.pipe(proxyReq)
}

const server = http.createServer((req, res) => {
  const rawUrl = req.url ?? '/'
  const pathname = rawUrl.split('?')[0] ?? '/'

  if (
    pathname === endpoints.consume.apiV1Prefix ||
    pathname.startsWith(`${endpoints.consume.apiV1Prefix}/`) ||
    pathname === endpoints.consume.gatewayPrefix ||
    pathname.startsWith(`${endpoints.consume.gatewayPrefix}/`)
  ) {
    forwardProxy(req, res, consumeUpstream, rawUrl)
    return
  }

  if (compactUpstream && (pathname === '/compact-api' || pathname.startsWith('/compact-api/'))) {
    const stripped = rawUrl.slice('/compact-api'.length) || '/'
    forwardProxy(req, res, compactUpstream, stripped)
    return
  }

  const safeRel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|\\|$))+/, '')
  let candidate = path.join(DIST_DIR, safeRel)
  if (!fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
    const indexInDir = path.join(candidate, 'index.html')
    candidate = fs.existsSync(indexInDir) ? indexInDir : path.join(DIST_DIR, 'index.html')
  }

  if (!fs.existsSync(candidate)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('dist-web not found; run `pnpm run build:web` first.')
    return
  }

  const ext = path.extname(candidate).toLowerCase()
  res.writeHead(200, {
    'content-type': MIME_MAP[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  })
  fs.createReadStream(candidate).pipe(res)
})

server.listen(PORT, () => {
  console.log(`[preview:web] Listening on http://127.0.0.1:${PORT}`)
})
