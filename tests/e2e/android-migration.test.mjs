// [layer: e2e | 依赖: Android 模拟器 + adb + 旧版/新版 APK | 耗时: 3~15 分钟（skip 时 <1 秒）]
//
// W14-07 子项 C：**覆盖升级演练**（L1–L5 分层思路）。这份文件的可执行部分是真跑；
// 跑不了的部分一律标 `NOT_RUN` 并写明缺什么 —— 不写 PASS，也不写「应该没问题」。
//
//   node --import ./tests/helpers/injected.mjs --test tests/e2e/android-migration.test.mjs
//   ANDROID_SERIAL=emulator-5580 JINGLUO_OLD_APK=<旧包> JINGLUO_NEW_APK=<新包> \
//     node --test tests/e2e/android-migration.test.mjs
//
// 为什么要 L1–L5 分层（而不是一个大用例）：
//   L1 数据层   —— 会话数 / 消息数 / 附件数 / 标题，升级前记一份、升级后逐条对账；
//   L2 生命周期 —— 强杀（am force-stop）后重启，未完成发送是否恢复、检查点是否有效；
//   L3 墓碑     —— 删除会话 → 重启 → 确认**没有复活**（删了又冒出来是最贵的一种数据 bug）；
//   L4 规模     —— 10 万字单会话：打开耗时、滚到底是否卡死/ANR；
//   L5 证据     —— 每层都要有截图 + UI dump + logcat；没有证据的层只能是 NOT_RUN。
//   分层的好处是「L1 红了」不会把 L4 的耗时数字一起拖成红——两者失败原因完全不同。
//
// 前置（缺一条对应层就 NOT_RUN，不是 FAIL）：
//   · adb 可执行文件（自动探测；`.cmd/.bat` 包装器会被解析成真 exe）
//   · 目标设备在线：`ANDROID_SERIAL`（默认 emulator-5580；emulator-5554 是外部陈旧实例，默认拒绝）
//   · 新版 APK：`JINGLUO_NEW_APK`，默认找 apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
//     （W14-06 还在另一条分支上打通构建，所以「不存在」是常态，不是本文件的失败）
//   · 旧版 APK：`JINGLUO_OLD_APK`（L1 的「升级」需要两份包；只给新版时 L1 NOT_RUN，其余层可跑）
//   · 登录态：`JINGLUO_TEST_EMAIL` / `JINGLUO_TEST_PASSWORD`（本文件**不内置账号**，也不写进任何文件）
//
// 为什么 UI 选择器走环境变量而不是写死：
//   应用界面（RN + WebView）的 resource-id / 文案**只能从真机 dump 上校准**。本文件先按通用规则找
//   （`新建`/`发送`/`登录` 等文案、EditText、clickable），找不到就 NOT_RUN，并把当时的界面文本
//   原样打出来给人校准；对应的旋钮是 `JINGLUO_SESSION_ITEM_ID` / `JINGLUO_MESSAGE_ITEM_ID`。
//   **不猜**：猜出来的「会话数 = 0」会让 L1 变成假绿。
//
// 数据从哪来（审计口径，别把它当成「读了数据库」）：
//   · 优先 `run-as <pkg> ls -l databases files`（debug 构建才有 run-as）+ 本机 `sqlite3` 数 COUNT(*)；
//     两者任一缺失 → 该层记 NOT_RUN（附文件清单与尺寸，供人看）而不是编一个数字；
//   · 退路是 uiautomator 的**可见计数**（FlatList 只 dump 可见项），只能记 OBS，不能判 PASS。
//
// 输出：stdout 是 TAP（node:test），所有给人看的诊断走 **stderr**（不污染 TAP 解析）。
//       结果 JSON 落在 <临时目录>/jingluo-emu-shots/migration-<时间戳>/result.json。

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_PORT,
  PACKAGE,
  SHARED_SERIAL,
  STATUS,
  adb,
  capture,
  createLedger,
  deviceState,
  findAllByText,
  findAllClickable,
  findAllEditTexts,
  findByText,
  inputText,
  keyevent,
  makeRedactor,
  maskEmail,
  resolveAdb,
  run,
  runBuffer,
  swipe,
  tapNode,
  truncate,
  uiDump,
  waitFor,
} from './fixtures/android/adb-driver.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

const SERIAL = process.env.ANDROID_SERIAL || `emulator-${DEFAULT_PORT}`
const ALLOW_SHARED = process.env.ALLOW_SHARED_EMU === '1'

const stamp = () => {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}
const OUT_DIR = path.resolve(process.env.OUT_DIR || path.join(os.tmpdir(), 'jingluo-emu-shots', `migration-${stamp()}`))

const NEW_APK_CANDIDATES = [
  path.join(ROOT, 'apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk'),
  path.join(ROOT, 'android/app/build/outputs/apk/debug/app-debug.apk'),
]
const NEW_APK = process.env.JINGLUO_NEW_APK
  ? path.resolve(process.env.JINGLUO_NEW_APK)
  : NEW_APK_CANDIDATES.find((candidate) => existsSync(candidate)) ?? NEW_APK_CANDIDATES[0]
const OLD_APK = process.env.JINGLUO_OLD_APK ? path.resolve(process.env.JINGLUO_OLD_APK) : ''

const EMAIL = process.env.JINGLUO_TEST_EMAIL ?? ''
const PASSWORD = process.env.JINGLUO_TEST_PASSWORD ?? ''
const redact = makeRedactor([EMAIL, PASSWORD])

const SEED_SESSIONS = Number(process.env.JINGLUO_SEED_SESSIONS || 3)
const SEED_MESSAGES = Number(process.env.JINGLUO_SEED_MESSAGES || 2)
const LONG_MESSAGES = Number(process.env.JINGLUO_LONG_MESSAGES || 100)
const LONG_MESSAGE_CHARS = Number(process.env.JINGLUO_LONG_MESSAGE_CHARS || 1000)
const OPEN_BUDGET_MS = Number(process.env.JINGLUO_OPEN_BUDGET_MS || 8_000)
const SCROLL_BUDGET_SWIPES = Number(process.env.JINGLUO_SCROLL_SWIPES || 40)

/** 会话行 / 消息节点的 resource-id 正则（真机校准后可以钉死，避免「可见计数」被 FlatList 影响） */
const SESSION_ITEM_RE = new RegExp(process.env.JINGLUO_SESSION_ITEM_ID || 'session|conversation|chat.?item|list.?item', 'i')
const MESSAGE_ITEM_RE = new RegExp(process.env.JINGLUO_MESSAGE_ITEM_ID || 'message|bubble|chat.?text|markdown', 'i')

const ledger = createLedger({ redact })
const say = (line = '') => process.stderr.write(`${redact(line)}\n`)

// ───────────────────────────── 上下文探测（惰性、只做一次） ─────────────────────────────

let contextPromise = null
const context = () => (contextPromise ??= probeContext())

const probeContext = async () => {
  const adbProbe = resolveAdb()
  const ctx = {
    adbPath: adbProbe.path,
    adbSource: adbProbe.source,
    adbTried: adbProbe.tried,
    serial: SERIAL,
    outDir: OUT_DIR,
    screen: { width: 0, height: 0 },
    deviceOk: false,
    blockReason: '',
    sqlite3: run('sqlite3', ['--version']).ok,
  }
  if (!ctx.adbPath) {
    ctx.blockReason = `找不到可执行的 adb（试过：${adbProbe.tried.map((t) => `${t.source}:${t.candidate}`).join(', ') || '无候选'}）`
    return ctx
  }
  if (SERIAL === SHARED_SERIAL && !ALLOW_SHARED) {
    ctx.blockReason = `${SHARED_SERIAL} 是外部陈旧实例，本文件默认拒绝（确需使用请设 ALLOW_SHARED_EMU=1）`
    return ctx
  }
  const state = deviceState(ctx.adbPath, SERIAL)
  if (!state.ok) {
    ctx.blockReason = `${SERIAL} 不在线（get-state=${state.state || '空'}）；先起模拟器：emulator -avd t2-api33 -port ${DEFAULT_PORT}`
    return ctx
  }
  const size = adb(ctx.adbPath, SERIAL, ['shell', 'wm', 'size'])
  const matched = /(\d+)x(\d+)/.exec(size.out)
  if (matched) ctx.screen = { width: Number(matched[1]), height: Number(matched[2]) }
  ctx.deviceOk = true
  return ctx
}

// ───────────────────────────── 设备动作（薄封装，全部带 -s） ─────────────────────────────

const shell = (ctx, command) => adb(ctx.adbPath, ctx.serial, ['shell', String(command)], { timeoutMs: 120_000 })

const install = (ctx, apkPath) => {
  const before = shell(ctx, `pm list packages ${PACKAGE}`)
  const existed = String(before.out).includes(`package:${PACKAGE}`)
  const result = adb(ctx.adbPath, ctx.serial, ['install', '-r', apkPath], { timeoutMs: 300_000 })
  return { ok: /Success/i.test(result.out), firstInstall: !existed, raw: truncate(result.out.trim(), 400) }
}

const launch = async (ctx) => {
  const direct = adb(ctx.adbPath, ctx.serial, ['shell', 'am', 'start', '-W', '-n', `${PACKAGE}/.MainActivity`], { timeoutMs: 60_000 })
  let via = 'am start'
  let raw = direct.out
  if (!/Status:\s*ok/i.test(direct.out)) {
    const monkey = adb(ctx.adbPath, ctx.serial, ['shell', 'monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1'], { timeoutMs: 60_000 })
    via = 'monkey'
    raw = `${direct.out.trim()}\n--- monkey ---\n${monkey.out.trim()}`
  }
  const pid = await waitFor(
    async () => {
      const r = shell(ctx, `pidof ${PACKAGE}`)
      return /\d+/.test(r.out) ? r.out.trim() : null
    },
    { timeoutMs: 30_000, intervalMs: 800 },
  )
  const focus = adb(ctx.adbPath, ctx.serial, ['shell', 'dumpsys window'], { timeoutMs: 60_000 })
  const focusLine = /mCurrentFocus=.*/.exec(focus.out)?.[0] ?? ''
  return { ok: Boolean(pid.ok) && focusLine.includes(PACKAGE), via, pid: pid.value, focusLine, raw: truncate(raw, 400) }
}

const forceStop = (ctx) => shell(ctx, `am force-stop ${PACKAGE}`)

/** 每层留证：PNG + XML 同名成对（只存 ASCII 目录，仓库里不放图） */
const shoot = async (ctx, name) => {
  if (!ctx.deviceOk) return null
  const shot = await capture(ctx.adbPath, ctx.serial, ctx.outDir, name)
  return shot
}

const dump = async (ctx) => uiDump(ctx.adbPath, ctx.serial)

const logcatDump = (ctx) => adb(ctx.adbPath, ctx.serial, ['logcat', '-d', '-v', 'time'], { timeoutMs: 120_000 }).out
const fatalsIn = (text) => String(text).split(/\r?\n/).filter((line) => /FATAL EXCEPTION|ANR in /.test(line))

const countByResourceId = (nodes, re) => nodes.filter((node) => re.test(node.resourceId)).length

/** 找「新建会话」入口：文案优先，其次 clickable 里带 desc 的 */
const findNewChat = (nodes) =>
  findByText(nodes, /(新建会话|新会话|新对话|新建聊天|New chat|New conversation)/i) ??
  findAllClickable(nodes).find((n) => /(新建|新|\+)/.test(`${n.text}${n.desc}`)) ??
  null

const findSendButton = (nodes) =>
  findAllByText(nodes, /^(发送|Send)$/)[0] ??
  findAllClickable(nodes).find((n) => /发送|Send/i.test(`${n.text}${n.desc}`)) ??
  null

/** 输入框：优先下半屏（贴底），否则取最后一个 EditText */
const findComposer = (nodes, screen) => {
  const edits = findAllEditTexts(nodes)
  const bottom = edits.filter((node) => (node.bounds?.y1 ?? 0) > screen.height / 2)
  return bottom[edits.length - 1] ?? edits[edits.length - 1] ?? null
}

/** 输入并发送一条文本；返回每一步的真实输出（不判 PASS，只如实回传） */
const sendText = async (ctx, text) => {
  const before = await dump(ctx)
  if (!before.ok) return { ok: false, reason: `UI dump 失败：${before.errors.join(' | ')}` }
  const composer = findComposer(before.nodes, ctx.screen)
  if (!composer) return { ok: false, reason: '找不到输入框（EditText）', texts: before.texts }
  await tapNode(ctx.adbPath, ctx.serial, composer)
  const typed = await inputText(ctx.adbPath, ctx.serial, text)
  const mid = await dump(ctx)
  const send = findSendButton(mid.nodes)
  if (send) await tapNode(ctx.adbPath, ctx.serial, send)
  else await keyevent(ctx.adbPath, ctx.serial, 66)
  return { ok: true, typed: typed.ok, viaSendButton: Boolean(send), textsBefore: before.texts }
}

/** 等某个文本出现在界面上（回复 / 标题 / 尾标记都用它） */
const waitText = async (ctx, pattern, timeoutMs) =>
  waitFor(
    async () => {
      const snapshot = await dump(ctx)
      if (!snapshot.ok) return null
      return pattern.test(snapshot.texts.join('\n')) ? snapshot : null
    },
    { timeoutMs, intervalMs: 2_000 },
  )

// ───────────────────────────── L1 数据层：造数据 / 升级 / 对账 ─────────────────────────────

/**
 * 数据层对账的「数字」从哪来。三种来源，可信度从高到低：
 *   1. `run-as` + 本机 sqlite3 数 COUNT(*)   → 可以判 PASS/FAIL
 *   2. `run-as ls -l` 的文件清单与尺寸       → 只能当 OBS 证据（证明数据文件还在，不证明条数）
 *   3. uiautomator 可见计数                  → 只能 OBS（FlatList 只 dump 可见项）
 * 任何一级都拿不到 → 返回 `{ ok: false, reason }`，调用方标 NOT_RUN。
 */
const inventory = (ctx) => {
  const listing = shell(ctx, `run-as ${PACKAGE} sh -c 'ls -l databases files 2>/dev/null'`)
  const out = String(listing.out)
  if (!/^-.*\d/m.test(out) && !/\.db|\.sqlite|\.leveldb|LOG|CURRENT/.test(out)) {
    return {
      ok: false,
      reason: `run-as 不可用或没有数据文件（包不是 debuggable？）：${truncate(out.trim(), 200) || '空输出'}`,
    }
  }
  const dbFiles = out
    .split(/\r?\n/)
    .map((line) => /^-\S+\s+\S+\s+\S+\s+\S+\s+(\d+)\s+.*?\s(\S+)$/.exec(line.trim()))
    .filter(Boolean)
    .map((m) => ({ bytes: Number(m[1]), name: path.basename(m[2]) }))
  return { ok: true, raw: truncate(out.trim(), 800), dbFiles }
}

/** 把 app 的 sqlite 拉回本机数条数（本机没有 sqlite3 就如实说没有） */
const countFromDb = (ctx) => {
  if (!ctx.sqlite3) return { ok: false, reason: '本机没有 sqlite3 可执行文件，无法数 COUNT(*)' }
  const listing = shell(ctx, `run-as ${PACKAGE} sh -c 'ls databases 2>/dev/null'`)
  const names = String(listing.out)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((name) => /\.(db|sqlite|sqlite3)$/i.test(name))
  if (names.length === 0) return { ok: false, reason: `run-as 下列不出 .db 文件：${truncate(listing.out.trim(), 200)}` }
  const dir = path.join(ctx.outDir, 'db-pull')
  mkdirSync(dir, { recursive: true })
  const pulled = []
  for (const name of names) {
    const local = path.join(dir, path.basename(name))
    const buffer = runBuffer(ctx.adbPath, ['-s', ctx.serial, 'exec-out', `run-as ${PACKAGE} cat databases/${name}`], { timeoutMs: 120_000 })
    if (!buffer.ok) continue
    writeFileSync(local, buffer.buffer)
    pulled.push({ name, local, bytes: buffer.buffer.length })
  }
  if (pulled.length === 0) return { ok: false, reason: '拉取数据库文件失败' }
  const counts = {}
  for (const file of pulled) {
    const tables = run('sqlite3', [file.local, "select name from sqlite_master where type='table'"])
    const names2 = String(tables.out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    counts[file.name] = {}
    for (const table of names2) {
      const result = run('sqlite3', [file.local, `select count(*) from "${table}"`])
      const value = Number(String(result.out).trim())
      if (Number.isFinite(value)) counts[file.name][table] = value
    }
  }
  return { ok: true, pulled, counts }
}

// ───────────────────────────── 各层 ─────────────────────────────

const missingApk = (apkPath) => !existsSync(apkPath)

/**
 * L1：旧版装 → 造数据 → 升级 → 逐条对账（会话数 / 消息数 / 附件数 / 标题）
 * 附件数是「造不出来也数不出来」的一类：系统文件选择器不归脚本点，所以**固定 NOT_RUN 并写明原因**，
 * 不拿 0 冒充「附件没丢」。
 */
test('L1 覆盖升级：造数据 → 升级 → 逐条对账（会话数/消息数/附件数/标题）', async (t) => {
  const ctx = await context()
  if (!ctx.deviceOk) {
    ledger.add({ id: 'L1', title: '覆盖升级对账', status: STATUS.NOT_RUN, note: ctx.blockReason })
    t.skip(`NOT_RUN 设备不可用：${ctx.blockReason}`)
    return
  }
  if (missingApk(OLD_APK) || missingApk(NEW_APK)) {
    const why = !OLD_APK
      ? `未提供 JINGLUO_OLD_APK（升级演练需要旧包；新版默认找 ${path.relative(ROOT, NEW_APK_CANDIDATES[0])}）`
      : `APK 缺失：${missingApk(OLD_APK) ? `旧包 ${OLD_APK}` : ''}${missingApk(NEW_APK) ? ` 新包 ${NEW_APK}` : ''}`
    ledger.add({ id: 'L1', title: '覆盖升级对账', status: STATUS.NOT_RUN, note: why })
    t.skip(`NOT_RUN APK 缺失：${why}`)
    return
  }

  mkdirSync(ctx.outDir, { recursive: true })
  const marker = `W14-07-L1-${Date.now()}`
  const installed = install(ctx, OLD_APK)
  assert.ok(installed.ok, `旧版安装失败：${installed.raw}`)
  const launched = await launch(ctx)
  assert.ok(launched.ok, `旧版启动失败：${launched.raw}`)
  await shoot(ctx, 'l1-01-old-launched')

  // 造数据：N 个会话 × M 条消息（走真实 UI，不塞数据库 —— 塞进去再对账等于自证）
  const created = []
  for (let s = 0; s < SEED_SESSIONS; s += 1) {
    const entry = await dump(ctx)
    const newChat = findNewChat(entry.nodes)
    if (!newChat) {
      ledger.add({
        id: 'L1-seed',
        title: '造数据',
        status: STATUS.NOT_RUN,
        note: `找不到「新建会话」入口，界面文本：${truncate(entry.texts.join(' | '), 300)}`,
      })
      t.skip('NOT_RUN 无法造数据：找不到「新建会话」入口（选择器需按真机 dump 校准）')
      return
    }
    await tapNode(ctx.adbPath, ctx.serial, newChat)
    for (let m = 0; m < SEED_MESSAGES; m += 1) {
      const sent = await sendText(ctx, `${marker}-S${s}-M${m}`)
      if (!sent.ok) {
        ledger.add({ id: 'L1-seed', title: '造数据', status: STATUS.NOT_RUN, note: sent.reason })
        t.skip(`NOT_RUN 造数据中断：${sent.reason}`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500))
    }
    created.push(`S${s}`)
  }
  await shoot(ctx, 'l1-02-seeded')
  const logBefore = logcatDump(ctx)

  // 升级前的两套数字
  const invBefore = inventory(ctx)
  const dbBefore = invBefore.ok ? countFromDb(ctx) : { ok: false, reason: 'run-as 不可用' }
  const uiBefore = await dump(ctx)
  const sessionNodesBefore = countByResourceId(uiBefore.nodes, SESSION_ITEM_RE)

  // 升级
  const upgraded = install(ctx, NEW_APK)
  assert.ok(upgraded.ok, `覆盖安装失败：${upgraded.raw}`)
  const relaunched = await launch(ctx)
  assert.ok(relaunched.ok, `升级后启动失败：${relaunched.raw}`)
  await shoot(ctx, 'l1-03-after-upgrade')

  // 升级后：数据文件 + 数字
  const invAfter = inventory(ctx)
  const dbAfter = invAfter.ok ? countFromDb(ctx) : { ok: false, reason: 'run-as 不可用' }
  const uiAfter = await dump(ctx)
  const sessionNodesAfter = countByResourceId(uiAfter.nodes, SESSION_ITEM_RE)
  const freshFatals = fatalsIn(logcatDump(ctx))

  // 标题对账：造数据时每个会话的第一条消息文本就是标题来源，这里直接用 marker 判「会话还在不在」
  const markerAlive = uiAfter.texts.filter((text) => text.includes(marker))
  const detail = {
    marker,
    seededSessions: created.length,
    seededMessages: created.length * SEED_MESSAGES,
    upgradedFrom: path.basename(OLD_APK),
    upgradedTo: path.basename(NEW_APK),
    firstInstall: upgraded.firstInstall,
    dbFilesBefore: invBefore.dbFiles ?? null,
    dbFilesAfter: invAfter.dbFiles ?? null,
    countsBefore: dbBefore.ok ? dbBefore.counts : null,
    countsAfter: dbAfter.ok ? dbAfter.counts : null,
    visibleSessionNodesBefore: sessionNodesBefore,
    visibleSessionNodesAfter: sessionNodesAfter,
    markerVisibleAfter: markerAlive.length,
    fatalsAfterUpgrade: freshFatals.slice(0, 3),
  }
  ledger.add({
    id: 'L1',
    title: '覆盖升级对账',
    status: STATUS.OBS,
    note: dbBefore.ok && dbAfter.ok && invAfter.ok
      ? '升级完成，已取得升级前后数据库计数（见 l1-detail.json / result.json）'
      : `升级完成，但**条数无法对账**：${dbAfter.reason ?? dbBefore.reason}（数据文件清单见 l1-detail.json）`,
  })

  // 判定：只有「拿到了两边数字」才允许判 PASS/FAIL；拿不到就是 NOT_RUN（不是通过）
  if (!(dbBefore.ok && dbAfter.ok)) {
    ledger.add({
      id: 'L1-reconcile',
      title: '逐条对账（会话/消息/附件/标题）',
      status: STATUS.NOT_RUN,
      note: `数不出来：${dbBefore.reason ?? dbAfter.reason}。**附件数固定 NOT_RUN**：造附件要走系统文件选择器，脚本不代替人点选（见手动清单第 3 项）`,
    })
    writeFileSync(path.join(ctx.outDir, 'l1-detail.json'), `${JSON.stringify(detail, null, 2)}\n`, 'utf8')
    t.skip('NOT_RUN 无法取得升级前后的条数（run-as / sqlite3 条件不满足），详见 result.json')
    return
  }

  const before = dbBefore.counts
  const after = dbAfter.counts
  assert.deepEqual(after, before, `升级前后数据库计数不一致：\n升级前 ${JSON.stringify(before)}\n升级后 ${JSON.stringify(after)}`)
  assert.equal(freshFatals.length, 0, `升级后 logcat 有崩溃/ANR：${freshFatals.slice(0, 3).join(' | ')}`)
  assert.ok(markerAlive.length > 0, `升级后界面里找不到造数据用的标记 ${marker}（会话可能丢了）`)

  ledger.add({
    id: 'L1-reconcile',
    title: '逐条对账（会话/消息/标题）',
    status: STATUS.PASS,
    note: `升级前后计数完全一致（${Object.keys(before).length} 个库文件）；标记 ${marker} 仍可见 ${markerAlive.length} 处；logcat 无崩溃`,
  })
  ledger.add({
    id: 'L1-attachments',
    title: '附件数对账',
    status: STATUS.NOT_RUN,
    note: '附件需要系统文件选择器（ACTION_GET_CONTENT），脚本不代替人点选；见 docs/W14-07-手动验收清单.md 第 3 项',
  })
  writeFileSync(path.join(ctx.outDir, 'l1-detail.json'), `${JSON.stringify(detail, null, 2)}\n`, 'utf8')
})

/**
 * L2：强杀恢复 —— 发送中途 `am force-stop`，重启后看「未完成发送」与「检查点」。
 * 判定口径（写死，避免事后解释）：
 *   · 标记文本重启后**仍出现在界面** → 恢复有效（不论它是已发送还是草稿，都要在 note 里说清是哪种）
 *   · 标记彻底不见 → FAIL（丢了用户输入）
 *   · 重启即崩 → FAIL
 */
test('L2 强杀恢复：发送中途 force-stop → 重启 → 未完成发送/检查点是否有效', async (t) => {
  const ctx = await context()
  if (!ctx.deviceOk) {
    ledger.add({ id: 'L2', title: '强杀恢复', status: STATUS.NOT_RUN, note: ctx.blockReason })
    t.skip(`NOT_RUN 设备不可用：${ctx.blockReason}`)
    return
  }
  if (missingApk(NEW_APK)) {
    ledger.add({ id: 'L2', title: '强杀恢复', status: STATUS.NOT_RUN, note: `APK 缺失：${NEW_APK}` })
    t.skip(`NOT_RUN APK 缺失：${NEW_APK}`)
    return
  }

  const installed = install(ctx, NEW_APK)
  assert.ok(installed.ok, `安装失败：${installed.raw}`)
  assert.ok((await launch(ctx)).ok, '首次启动失败')
  await shoot(ctx, 'l2-01-launched')

  const marker = `W14-07-L2-${Date.now()}`
  const typed = await sendText(ctx, marker)
  if (!typed.ok) {
    ledger.add({ id: 'L2', title: '强杀恢复', status: STATUS.NOT_RUN, note: typed.reason })
    t.skip(`NOT_RUN 无法输入：${typed.reason}`)
    return
  }
  // 发送后立刻强杀：给网络 300ms 的公平窗口，然后在「未完成」状态下断电式终止
  await new Promise((resolve) => setTimeout(resolve, 300))
  await forceStop(ctx)
  await shoot(ctx, 'l2-02-forced-stop')
  const pidAfterStop = shell(ctx, `pidof ${PACKAGE}`)
  assert.equal(pidAfterStop.out.trim(), '', `force-stop 后进程仍在：${pidAfterStop.out.trim()}`)

  const relaunched = await launch(ctx)
  assert.ok(relaunched.ok, `重启失败：${relaunched.raw}`)
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  await shoot(ctx, 'l2-03-restarted')

  const survivor = await waitText(ctx, new RegExp(marker), 30_000)
  const fatals = fatalsIn(logcatDump(ctx))
  assert.equal(fatals.length, 0, `重启后 logcat 出现崩溃/ANR：${fatals.slice(0, 3).join(' | ')}`)
  assert.ok(survivor.ok, `重启后找不到刚输入的内容（${marker}）：未完成发送没有恢复`)
  assert.equal(
    survivor.value.texts.filter((text) => text.includes(marker)).length,
    1,
    `重启后标记出现多次（可能重复发送）：${survivor.value.texts.filter((text) => text.includes(marker)).length} 次`,
  )
  ledger.add({
    id: 'L2',
    title: '强杀恢复',
    status: STATUS.PASS,
    note: `force-stop 后重启：标记 ${marker} 恢复且仅 1 处；logcat 无崩溃/ANR；截图 l2-01..l2-03`,
  })
})

/**
 * L3：删除墓碑 —— 删除会话 → 重启 → 确认**没有复活**。
 * 「复活」有两种：列表里又出现（同步回灌），或打开后消息还在（软删没落盘）。两种都判 FAIL。
 */
test('L3 删除墓碑：删除会话 → 重启 → 确认没有复活', async (t) => {
  const ctx = await context()
  if (!ctx.deviceOk) {
    ledger.add({ id: 'L3', title: '删除墓碑', status: STATUS.NOT_RUN, note: ctx.blockReason })
    t.skip(`NOT_RUN 设备不可用：${ctx.blockReason}`)
    return
  }
  if (missingApk(NEW_APK)) {
    ledger.add({ id: 'L3', title: '删除墓碑', status: STATUS.NOT_RUN, note: `APK 缺失：${NEW_APK}` })
    t.skip(`NOT_RUN APK 缺失：${NEW_APK}`)
    return
  }

  assert.ok((await launch(ctx)).ok, '启动失败')
  const marker = `W14-07-L3-${Date.now()}`
  const entry = await dump(ctx)
  const newChat = findNewChat(entry.nodes)
  if (!newChat) {
    ledger.add({
      id: 'L3',
      title: '删除墓碑',
      status: STATUS.NOT_RUN,
      note: `找不到「新建会话」入口：${truncate(entry.texts.join(' | '), 300)}`,
    })
    t.skip('NOT_RUN 无法定位「新建会话」入口')
    return
  }
  await tapNode(ctx.adbPath, ctx.serial, newChat)
  const sent = await sendText(ctx, marker)
  if (!sent.ok) {
    ledger.add({ id: 'L3', title: '删除墓碑', status: STATUS.NOT_RUN, note: sent.reason })
    t.skip(`NOT_RUN 无法造出待删除会话：${sent.reason}`)
    return
  }
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  await shoot(ctx, 'l3-01-before-delete')

  // 删除：先试着点长按菜单，再找「删除」文案（不猜坐标）
  const list = await dump(ctx)
  const row = findByText(list.nodes, new RegExp(marker)) ?? findByText(list.nodes, /S\d|会话/i)
  if (!row?.center) {
    ledger.add({ id: 'L3', title: '删除墓碑', status: STATUS.NOT_RUN, note: '列表里定位不到该会话行，无法执行删除' })
    t.skip('NOT_RUN 定位不到会话行（选择器需按真机 dump 校准）')
    return
  }
  await adb(ctx.adbPath, ctx.serial, [
    'shell', 'input', 'swipe', String(row.center.x), String(row.center.y), String(row.center.x), String(row.center.y), '1200',
  ])
  const menu = await dump(ctx)
  const del = findByText(menu.nodes, /^(删除|Delete)$/i) ?? findByText(menu.nodes, /删除|Delete/i)
  if (!del) {
    ledger.add({
      id: 'L3',
      title: '删除墓碑',
      status: STATUS.NOT_RUN,
      note: `长按后没有出现「删除」入口：${truncate(menu.texts.join(' | '), 300)}`,
    })
    await shoot(ctx, 'l3-02-no-delete-menu')
    t.skip('NOT_RUN 找不到删除入口')
    return
  }
  await tapNode(ctx.adbPath, ctx.serial, del)
  const confirm = await dump(ctx)
  const confirmButton = findByText(confirm.nodes, /^(删除|确定|确认|Delete|OK)$/i)
  if (confirmButton) await tapNode(ctx.adbPath, ctx.serial, confirmButton)
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  await shoot(ctx, 'l3-03-deleted')

  // 重启后确认没复活
  await forceStop(ctx)
  assert.ok((await launch(ctx)).ok, '重启失败')
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  const after = await dump(ctx)
  await shoot(ctx, 'l3-04-after-restart')
  const revived = after.texts.filter((text) => text.includes(marker))
  assert.equal(revived.length, 0, `删除的会话在重启后复活：${revived.slice(0, 3).join(' | ')}`)
  ledger.add({
    id: 'L3',
    title: '删除墓碑',
    status: STATUS.PASS,
    note: `删除 → 重启后标记 ${marker} 未复活；截图 l3-01..l3-04`,
  })
})

/**
 * L4：10 万字长会话 —— 打开耗时 / 滚到底是否卡死。
 * 数字口径：
 *   · 打开耗时 = 「点会话」到「尾标记可见」的墙钟时间（含 RN 渲染，不含人工反应）
 *   · 卡死 = 预算内尾标记始终出不来，或 logcat 出现 ANR in <包名>
 * 预算默认 8s / 40 次滑动，可用 JINGLUO_OPEN_BUDGET_MS / JINGLUO_SCROLL_SWIPES 调。
 */
test('L4 10 万字长会话：打开耗时 + 滚动到底是否卡死', async (t) => {
  const ctx = await context()
  if (!ctx.deviceOk) {
    ledger.add({ id: 'L4', title: '10 万字长会话', status: STATUS.NOT_RUN, note: ctx.blockReason })
    t.skip(`NOT_RUN 设备不可用：${ctx.blockReason}`)
    return
  }
  if (missingApk(NEW_APK)) {
    ledger.add({ id: 'L4', title: '10 万字长会话', status: STATUS.NOT_RUN, note: `APK 缺失：${NEW_APK}` })
    t.skip(`NOT_RUN APK 缺失：${NEW_APK}`)
    return
  }

  assert.ok((await launch(ctx)).ok, '启动失败')
  const head = 'L4 长文本'
  const filler = '鲸落长会话压力文本。'.repeat(Math.ceil(LONG_MESSAGE_CHARS / 10)).slice(0, LONG_MESSAGE_CHARS)
  const tail = `W14-07-L4-TAIL-${Date.now()}`
  const entry = await dump(ctx)
  const newChat = findNewChat(entry.nodes)
  if (!newChat) {
    ledger.add({ id: 'L4', title: '10 万字长会话', status: STATUS.NOT_RUN, note: '找不到「新建会话」入口' })
    t.skip('NOT_RUN 无法新建会话')
    return
  }
  await tapNode(ctx.adbPath, ctx.serial, newChat)

  // 造 10 万字：LONG_MESSAGES × LONG_MESSAGE_CHARS（默认 100 × 1000）。每 10 条打一次进度，失败立刻停。
  let totalChars = 0
  for (let index = 0; index < LONG_MESSAGES; index += 1) {
    const text = index === LONG_MESSAGES - 1 ? `${head}-${index} ${filler} ${tail}` : `${head}-${index} ${filler}`
    const sent = await sendText(ctx, text)
    if (!sent.ok) {
      ledger.add({
        id: 'L4',
        title: '10 万字长会话',
        status: STATUS.NOT_RUN,
        note: `造数中断于第 ${index + 1} 条（已写 ${totalChars} 字）：${sent.reason}`,
      })
      t.skip(`NOT_RUN 造 10 万字失败：${sent.reason}（已写 ${totalChars} 字）`)
      return
    }
    totalChars += text.length
    if ((index + 1) % 10 === 0) say(`# L4 造数进度 ${index + 1}/${LONG_MESSAGES}，累计 ${totalChars} 字`)
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  await shoot(ctx, 'l4-01-seeded-100k')

  // 打开耗时：先退到列表，再点进这个会话，直到尾标记可见
  await keyevent(ctx.adbPath, ctx.serial, 4) // BACK → 列表
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  const list = await dump(ctx)
  const target = findByText(list.nodes, new RegExp(head)) ?? findByText(list.nodes, /S\d|会话/i)
  if (!target?.center) {
    ledger.add({ id: 'L4', title: '10 万字长会话', status: STATUS.NOT_RUN, note: '会话列表里定位不到刚造的会话' })
    t.skip('NOT_RUN 定位不到会话行')
    return
  }
  const startedAt = Date.now()
  await tapNode(ctx.adbPath, ctx.serial, target)
  const opened = await waitText(ctx, new RegExp(tail), OPEN_BUDGET_MS)
  const openMs = Date.now() - startedAt
  await shoot(ctx, 'l4-02-opened')

  // 滚到底：向上滑（手指上移 = 内容向下走）直到尾标记可见或用完预算
  let swipes = 0
  let reachedTail = opened.ok
  while (!reachedTail && swipes < SCROLL_BUDGET_SWIPES) {
    const { width, height } = ctx.screen
    await swipe(ctx.adbPath, ctx.serial, Math.round(width / 2), Math.round(height * 0.75), Math.round(width / 2), Math.round(height * 0.25), 200)
    swipes += 1
    const snapshot = await dump(ctx)
    reachedTail = snapshot.ok && snapshot.texts.some((text) => text.includes(tail))
  }
  const totalMs = Date.now() - startedAt
  const fatals = fatalsIn(logcatDump(ctx))
  await shoot(ctx, 'l4-03-scrolled-bottom')

  const anr = fatals.filter((line) => /ANR in /.test(line))
  ledger.add({
    id: 'L4',
    title: '10 万字长会话',
    status: STATUS.OBS,
    note: `累计 ${totalChars} 字；打开耗时 ${openMs}ms（预算 ${OPEN_BUDGET_MS}ms）；滚到底 ${reachedTail ? `成功（${swipes} 次滑动，总 ${totalMs}ms）` : `失败（${swipes} 次滑动后尾标记仍不可见）`}；ANR ${anr.length} 条`,
  })
  assert.equal(anr.length, 0, `滚动过程中出现 ANR：${anr.slice(0, 2).join(' | ')}`)
  assert.ok(reachedTail, `${SCROLL_BUDGET_SWIPES} 次滑动后仍未到底（尾标记不可见）—— 视为卡死`)
  assert.ok(openMs <= OPEN_BUDGET_MS, `打开耗时 ${openMs}ms 超出预算 ${OPEN_BUDGET_MS}ms`)
  ledger.add({
    id: 'L4-pass',
    title: '10 万字长会话判定',
    status: STATUS.PASS,
    note: `打开 ${openMs}ms ≤ ${OPEN_BUDGET_MS}ms；滚到底 ${swipes} 次滑动内达成；无 ANR`,
  })
})

/**
 * L5：证据清单 —— 把本次跑出来的截图 / XML / 结果 JSON 列一遍。
 * 这一层自己不做判定，只回答「别人能不能复核」：没有证据目录的 PASS 是不可复核的。
 */
test('L5 证据：截图 / UI dump / 结果 JSON 是否齐全', async (t) => {
  const ctx = await context()
  const files = existsSync(ctx.outDir) ? readdirSync(ctx.outDir, { withFileTypes: true }).map((entry) => entry.name) : []
  const pngs = files.filter((name) => name.endsWith('.png'))
  const xmls = files.filter((name) => name.endsWith('.xml'))
  const hasResult = files.includes('result.json')
  if (!ctx.deviceOk || pngs.length === 0) {
    ledger.add({
      id: 'L5',
      title: '证据清单',
      status: STATUS.NOT_RUN,
      note: `本次没有产出截图（${ctx.deviceOk ? '设备在线但各层都没跑到留证步骤' : ctx.blockReason}），证据目录：${ctx.outDir}`,
    })
    t.skip(`NOT_RUN 无证据：${ctx.deviceOk ? '没有截图产出' : ctx.blockReason}`)
    return
  }
  assert.ok(xmls.length >= Math.ceil(pngs.length / 2), `XML 数量明显少于 PNG（${xmls.length} vs ${pngs.length}）：截图缺少同时刻的界面证据`)
  ledger.add({
    id: 'L5',
    title: '证据清单',
    status: STATUS.PASS,
    note: `${pngs.length} 张 PNG / ${xmls.length} 份 XML / result.json=${hasResult}；目录 ${ctx.outDir}`,
  })
})

// ───────────────────────────── 收尾：台账 + JSON ─────────────────────────────

after(async () => {
  const ctx = await context()
  mkdirSync(ctx.outDir, { recursive: true })
  const payload = {
    tool: 'tests/e2e/android-migration.test.mjs',
    at: new Date().toISOString(),
    serial: SERIAL,
    adb: ctx.adbPath,
    adbSource: ctx.adbSource,
    deviceOk: ctx.deviceOk,
    blockReason: ctx.blockReason || null,
    apk: {
      new: { path: NEW_APK, exists: !missingApk(NEW_APK), bytes: missingApk(NEW_APK) ? 0 : statSync(NEW_APK).size },
      old: { path: OLD_APK || null, exists: Boolean(OLD_APK) && !missingApk(OLD_APK) },
    },
    credentials: { email: EMAIL ? maskEmail(EMAIL) : null, passwordSet: Boolean(PASSWORD) },
    knobs: {
      seedSessions: SEED_SESSIONS,
      seedMessages: SEED_MESSAGES,
      longMessages: LONG_MESSAGES,
      longMessageChars: LONG_MESSAGE_CHARS,
      openBudgetMs: OPEN_BUDGET_MS,
      scrollSwipes: SCROLL_BUDGET_SWIPES,
    },
    ledger: ledger.toJSON(),
    outDir: ctx.outDir,
  }
  writeFileSync(path.join(ctx.outDir, 'result.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

  say('')
  say('══ android-migration 汇总（TAP 之外的人读版） ══════════════════════')
  say(ledger.table())
  say('')
  say(`  PASS ${ledger.count(STATUS.PASS)} / FAIL ${ledger.count(STATUS.FAIL)} / NOT_RUN ${ledger.count(STATUS.NOT_RUN)} / OBS ${ledger.count(STATUS.OBS)}`)
  say(`  设备：${ctx.deviceOk ? SERIAL : `不可用（${ctx.blockReason}）`}`)
  say(`  证据目录：${ctx.outDir}`)
  const notRun = ledger.notRun()
  if (notRun.length > 0) {
    say('')
    say('  NOT_RUN 明细（不等于通过，只等于没跑到）：')
    for (const item of notRun) say(`    · ${item}`)
  }
})
