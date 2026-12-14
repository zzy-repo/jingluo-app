/**
 * 强更下发协议的服务端契约与清单校验器测试：
 *   1) 上传 meta.updateTier 与 meta.minRequiredVersionCode → 写入 releases.json 并通过 strict 校验
 *   2) 非法 updateTier / minRequiredVersionCode → 400 零 I/O 拒收
 *   3) meta.minRequiredVersionCode: null → 清除顶层门槛
 *   4) scripts/validate-releases-manifest.mjs 拦截非法强更字段
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildApk } from '../../../tests/fixtures/domain10/apk-fixture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const SERVER = path.join(ROOT, 'deploy/dl-release/server.mjs')
const VALIDATOR = path.join(ROOT, 'scripts/validate-releases-manifest.mjs')
const MARKER = 'com.example.deepseekchat.ARTIFACT_VARIANT'
const APK_BYTES = buildApk({ versionName: '2.0.3', versionCode: 59 })
const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

const badgingOf = (versionName, versionCode, packageName = 'com.example.deepseekchat') =>
  `package: name='${packageName}' versionCode='${versionCode}' versionName='${versionName}'\n`

const xmltreeOf = (variant = 'standard') =>
  [
    'E: manifest (line=2)',
    '  E: application (line=6)',
    '    E: meta-data (line=7)',
    `      A: http://schemas.android.com/apk/res/android:name(0x01010003)="${MARKER}"`,
    `      A: http://schemas.android.com/apk/res/android:value(0x01010024)="${variant}"`,
    '',
  ].join('\n')

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

const startServer = async ({ badging = badgingOf('2.0.3', 59), xmltree = xmltreeOf('standard'), seed = null } = {}) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-forced-'))
  const apkDir = path.join(work, 'apk')
  fs.mkdirSync(apkDir)
  const token = `forced-token-${process.pid}-${Date.now()}`
  const tokenFile = path.join(work, 'token')
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })
  const releasesFile = path.join(work, 'releases.json')
  fs.writeFileSync(
    releasesFile,
    `${JSON.stringify(seed ?? { latest: '2.0.2', releases: [] }, null, 2)}\n`,
  )
  const variantsFile = path.join(work, 'artifact-variants.json')
  fs.writeFileSync(variantsFile, '{"apks":{}}\n')

  const badgingFile = path.join(work, 'badging.txt')
  const xmltreeFile = path.join(work, 'xmltree.txt')
  const stubLog = path.join(work, 'aapt2.log')
  fs.writeFileSync(badgingFile, badging)
  fs.writeFileSync(xmltreeFile, xmltree)
  const stub = path.join(work, 'aapt2.mjs')
  fs.writeFileSync(
    stub,
    `import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(stubLog)}, args.join(' ') + '\\n')
if (args[0] === 'dump' && args[1] === 'badging') fs.writeFileSync(1, fs.readFileSync(${JSON.stringify(badgingFile)}))
if (args[0] === 'dump' && args[1] === 'xmltree') fs.writeFileSync(1, fs.readFileSync(${JSON.stringify(xmltreeFile)}))
`,
  )

  const port = await freePort()
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      DL_TOKEN_FILE: tokenFile,
      DL_APK_DIR: apkDir,
      DL_RELEASES_JSON: releasesFile,
      DL_VARIANTS_FILE: variantsFile,
      DL_AAPT2: stub,
      DL_LISTEN_HOST: '127.0.0.1',
      DL_LISTEN_PORT: String(port),
      DL_RATE_LIMIT_MAX: '100',
      DL_PUBLIC_BASE: 'https://dl.example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const logs = []
  child.stdout.on('data', (c) => logs.push(String(c)))
  child.stderr.on('data', (c) => logs.push(String(c)))

  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (res.ok) break
    } catch {
      // starting
    }
    if (child.exitCode !== null) throw new Error(`server exited: ${logs.join('')}`)
    if (i > 100) throw new Error(`server startup timeout: ${logs.join('')}`)
    await new Promise((r) => setTimeout(r, 100))
  }

  return {
    work,
    apkDir,
    releasesFile,
    stubLog,
    post: async (meta) => {
      const form = new FormData()
      form.set('apk', new Blob([APK_BYTES]), 'app-release.apk')
      form.set('meta', JSON.stringify(meta))
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/release`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      })
      const text = await res.text()
      return { status: res.status, json: JSON.parse(text), text }
    },
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve()
      child.once('exit', resolve)
      child.kill('SIGTERM')
    }),
    cleanup: () => fs.rmSync(work, { recursive: true, force: true }),
  }
}

test('上传接口接受 updateTier=forced 与 minRequiredVersionCode，产物可通过 strict 清单校验，并支持 null 清除顶层门槛', async () => {
  const ctx = await startServer()
  try {
    const first = await ctx.post({
      buildType: 'stable',
      updateTier: 'forced',
      minRequiredVersionCode: 59,
      updatePolicy: {
        mode: 'forced',
        minSupportedVersionCode: 59,
        reason: '请立即更新版本',
        expiresAt: '2027-02-27T23:59:59+08:00',
      },
      changes: ['强制更新上线'],
    })
    assert.equal(first.status, 200, first.text)
    const manifest = JSON.parse(fs.readFileSync(ctx.releasesFile, 'utf8'))
    assert.equal(manifest.minRequiredVersionCode, 59)
    assert.equal(manifest.releases[0].updateTier, 'forced')
    assert.equal(manifest.releases[0].updatePolicy.minSupportedVersionCode, 59)
    assert.equal(manifest.releases[0].sha256, sha256Of(APK_BYTES))

    const strictCheck = spawnSync(process.execPath, [VALIDATOR, ctx.releasesFile, '--strict'], { encoding: 'utf8' })
    assert.equal(strictCheck.status, 0, strictCheck.stdout + strictCheck.stderr)

    const cleared = await ctx.post({
      buildType: 'stable',
      updateTier: 'normal',
      minRequiredVersionCode: null,
      changes: ['解除强更门槛'],
    })
    assert.equal(cleared.status, 200, cleared.text)
    const nextManifest = JSON.parse(fs.readFileSync(ctx.releasesFile, 'utf8'))
    assert.equal('minRequiredVersionCode' in nextManifest, false)
    assert.equal(nextManifest.releases[0].updateTier, 'normal')
  } finally {
    await ctx.stop()
    ctx.cleanup()
  }
})

test('非法 updateTier / minRequiredVersionCode → 400 且零 I/O 拒收', async () => {
  const ctx = await startServer()
  try {
    const beforeManifest = fs.readFileSync(ctx.releasesFile, 'utf8')
    const badTier = await ctx.post({ buildType: 'stable', updateTier: 'mandatory', changes: ['bad'] })
    assert.equal(badTier.status, 400)
    assert.equal(badTier.json?.error?.code, 'BAD_UPDATE_TIER')

    for (const badMin of [0, -5, '59', 59.5, true]) {
      const res = await ctx.post({ buildType: 'stable', minRequiredVersionCode: badMin, changes: ['bad'] })
      assert.equal(res.status, 400, `minRequiredVersionCode=${String(badMin)}`)
      assert.equal(res.json?.error?.code, 'BAD_MIN_REQUIRED_VERSION_CODE')
    }

    assert.equal(fs.existsSync(ctx.stubLog), false, '前置校验拒绝时不应调 aapt2')
    assert.deepEqual(fs.readdirSync(ctx.apkDir), [])
    assert.equal(fs.readFileSync(ctx.releasesFile, 'utf8'), beforeManifest)
  } finally {
    await ctx.stop()
    ctx.cleanup()
  }
})

test('validate-releases-manifest.mjs 对非法顶层 minRequiredVersionCode 与单条 updateTier 必须报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-forced-'))
  try {
    const file = path.join(dir, 'releases.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        latest: '2.0.3',
        minRequiredVersionCode: 0,
        releases: [
          {
            version: '2.0.3',
            versionCode: 59,
            releasedAt: '2026-12-14T16:00:00+08:00',
            file: 'apk/deepseek-chat-2.0.3.apk',
            size: 70_000_000,
            md5: '0'.repeat(32),
            sha256: 'a'.repeat(64),
            changes: ['测试'],
            buildType: 'stable',
            updateTier: 'force-now',
          },
        ],
      }),
    )
    const run = spawnSync(process.execPath, [VALIDATOR, file], { encoding: 'utf8' })
    assert.notEqual(run.status, 0)
    assert.match(run.stdout, /minRequiredVersionCode 必须是正整数/)
    assert.match(run.stdout, /updateTier 只能是 normal\|soft\|forced/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
