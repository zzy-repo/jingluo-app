#!/usr/bin/env node
/**
 * drill-android-upgrade.mjs —— 「老用户从旧正式版直接覆盖升级」的**可重复演练**装置。
 *
 * 它只回答一个问题，且只敢用设备上的读数回答：
 *   **把一个装了旧正式版的手机，用 `adb install -r`（不卸载、不清数据）覆盖成候选包之后，
 *   原来那些会话 / 消息原文 / 附件字节 / 分支关系，还在不在？重启之后还在不在？**
 *
 * ## 为什么不是「再写一个烟测」
 * `scripts/emu-smoke.mjs` 验的是「装上能不能启动、能不能发一条消息」，`tests/e2e/android-migration.test.mjs`
 * 验的是升级前后条数对不对。本脚本补的是**纪律**那一半：
 *   · 每一步都要留下**期望值 / 实际值 / 通道**三件套，缺一个就不许写 PASS；
 *   · 判据写死成 CHECK_ID（见下），失败时点名是哪一条、期望什么、实际什么；
 *   · 「量不到」与「通过」是两种退出码 —— 发布包（非 debuggable）读不到私有目录时，
 *     本脚本**不会**因为「没报错」就绿，而是 exit 3 并写明量不到的原因。
 *
 * ## 数据在哪（决定了有哪两条证据通道）
 *   · 新壳（Expo + RN）把主库放在应用私有目录 `files/SQLite/jingluo-main.db`（见
 *     `apps/mobile/app/_layout.tsx` 的 `createExpoSqliteDriver({ databaseName: 'jingluo-main.db' })`），
 *     附件原件走内容寻址仓 `files/objects/<scopeHash>/<sha256 前两位>/<sha256>`
 *     （见 `packages/infrastructure/src/filesystem/content-store.ts`）。
 *   · 旧壳（Capacitor + WebView）把数据放在 `app_webview/.../IndexedDB`，与新库目录**完全隔离**
 *     （见 `apps/mobile/src/shell/firstRunChoice.ts` 的文件头）。
 *
 * 于是只有两条通道，强度不同，**绝不互相替代**：
 *   1. `db`（硬判通道）：`adb exec-out run-as <pkg> cat …` 把库拉回本机，用 sqlite3 读；
 *      只有 **debuggable 构建**才可能成功。`scripts/check-apk-debuggable.mjs` 明令发布包不许
 *      debuggable，所以**对正式发布包，这条通道天然不可用** —— 那不是本脚本的缺陷，是事实，
 *      脚本会照实报 `not-measured` 并 exit 3。
 *   2. `ui`（只做 OBS）：`uiautomator dump` 的可见文本。RN 列表是虚拟化的，**看不到 ≠ 不存在**，
 *      所以它只进 `OBS` 证据，任何一条 `db` 判据都不会被 UI 计数「顶替」。
 *
 * ## 用法（详细参数见 `--help`）
 *   node scripts/drill-android-upgrade.mjs plan
 *   node scripts/drill-android-upgrade.mjs identity --old-apk <旧包> --apk <候选包>
 *   node scripts/drill-android-upgrade.mjs install  --slot old --old-apk <旧包>
 *   node scripts/drill-android-upgrade.mjs launch
 *   node scripts/drill-android-upgrade.mjs snapshot --label before        # 升级前基线读数
 *   node scripts/drill-android-upgrade.mjs seed                          # 人工步骤 + 校验命令
 *   node scripts/drill-android-upgrade.mjs install  --slot candidate --apk <候选包>
 *   node scripts/drill-android-upgrade.mjs verify --expect-sessions 3 \
 *       --expect-message "…" --expect-attachment-sha256 <hex> --restart
 *   node scripts/drill-android-upgrade.mjs run --case older-direct --old-apk <旧包> --apk <候选包>
 *   node scripts/drill-android-upgrade.mjs self-test                      # 判据引擎负控自检（不碰设备）
 *
 * ## 退出码（**0 只有一种意思：点名的每一条硬判据都真的量到了，且都通过**）
 *   0  全部硬判据通过（且没有任何 `not-measured`）
 *   1  有硬判据失败（逐条打印 CHECK_ID / 期望 / 实际）
 *   2  用法或环境错误（没有执行任何设备操作）
 *   3  有判据「量不到」（设备不在线 / APK 不存在 / 包不可 run-as / 缺 sqlite3 / 有步骤需人工）
 *
 * ## 边界（明确不做的事）
 *   · 不构建 APK（构建属 W14-06 / `pnpm build:*`）；APK 不存在 → 相关阶段 `NOT_EXECUTED`。
 *   · 不卸载、不清数据：覆盖安装一律 `install -r`。`uninstall` 只存在于「确实新装」用例，
 *     且必须显式给 `--i-know-this-clears-app-data`。
 *   · 不写死任何服务器地址 / IP / 包名：包名与已发布证书指纹一律读 `config/appIdentity.json`。
 *   · 不生成假的「已播种」结论：要靠界面点出来的数据一律标 `【人工点】`，脚本只给步骤与校验命令。
 *   · 不改产品代码（`apps/**` / `packages/**` / 根 `src/**`），不 commit / push。
 *
 * ## 与其它文件的关系
 *   · 判据清单与四条用例规格：`docs/UPGRADE-DRILL.md`
 *   · 逐 versionCode 的放行状态：`docs/UPGRADE-ALLOWLIST.md`
 *   · 判据引擎的机器可判定性（unknown 不许变 fresh、只数条数不算通过）：`tests/unit/upgrade-drill-spec.test.mjs`
 *   · adb 基础设施复用 `tests/e2e/fixtures/android/adb-driver.mjs`（不复制第二份）
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { adb as adbCommand, deviceState, resolveAdb, run, runBuffer, truncate, writeJson } from '../tests/e2e/fixtures/android/adb-driver.mjs'
import {
  FIXTURES,
  FIXTURE_IDS,
  LEGACY_TARGET,
  attachmentBytes as fixtureAttachmentBytes,
  computeAttachmentSha256 as fixtureAttachmentSha256,
  expectedValueTable as fixtureExpectedValueTable,
  fixtureExpectations,
  seedScript as fixtureSeedScript,
} from './drill-upgrade-fixtures.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

// ───────────────────────────── 退出码与状态词 ─────────────────────────────

export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2, NOT_MEASURED: 3 })

/** 判据状态。`not-measured` 与 `fail` 分开：前者是「不知道」，后者是「知道它错了」。 */
export const CHECK_STATUS = Object.freeze({ PASS: 'pass', FAIL: 'fail', NOT_MEASURED: 'not-measured' })

/** 阶段状态（人读摘要与 JSON 共用一套词）。 */
export const PHASE_STATUS = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  NOT_EXECUTED: 'not-executed',
  HUMAN_REQUIRED: 'human-required',
})

// ───────────────────────────── 判据（CHECK_ID 是文档、测试、清单共用的主键） ─────────────────────────────

/**
 * 每条判据登记：`kind` 只有两种 ——
 *   · `hard`：不通过就是失败（exit 1），量不到就是 exit 3；
 *   · `obs` ：只记证据，永不参与「通过」判定（防止「数了一下标题就当验过正文」）。
 */
export const CHECKS = Object.freeze([
  { id: 'ID-1', kind: 'hard', title: '旧包身份可读（包名 / versionCode / versionName / 签名指纹）' },
  { id: 'ID-2', kind: 'hard', title: '候选包与旧包包名相同（同包名才可能覆盖安装）' },
  { id: 'ID-3', kind: 'hard', title: '候选包与旧包签名指纹相同（同签名）' },
  { id: 'ID-4', kind: 'hard', title: '候选包 versionCode > 旧包 versionCode（不是降级）' },
  { id: 'ID-5', kind: 'hard', title: '两个包的签名指纹都等于 config/appIdentity.json 的 expectedCertSha256' },
  { id: 'IN-1', kind: 'hard', title: '覆盖安装未卸载未清数据（firstInstallTime 升级前后不变）' },
  { id: 'IN-2', kind: 'hard', title: '设备上实际生效的 versionCode / 包名等于候选包' },
  { id: 'DB-1', kind: 'hard', title: '主库可读（run-as + sqlite3 成功打开 files/SQLite/jingluo-main.db）' },
  { id: 'DB-2', kind: 'hard', title: '会话数量等于期望值（逐字比对，不看「大概」）' },
  { id: 'DB-3', kind: 'hard', title: '指定消息原文出现次数等于期望次数（exact match，不是 LIKE）' },
  { id: 'DB-4', kind: 'hard', title: '指定分支会话存在且其分支指向期望父会话' },
  { id: 'DB-5', kind: 'hard', title: '指定附件 sha256 在 file_objects 中存在，且盘上原件重算 sha256 相同' },
  { id: 'DB-6', kind: 'hard', title: '升级后读数不小于升级前基线（基线里的每个会话 / 消息都还在）' },
  { id: 'DB-7', kind: 'hard', title: '「最后一次备份之后新增」的消息与附件都在（完整迁移 vs 只恢复备份的唯一硬判据）' },
  { id: 'DB-8', kind: 'hard', title: '同 id 冲突保留两份（旧库与主库同 id、内容不同的会话都要在，且不被合并成一条）' },
  { id: 'RS-1', kind: 'hard', title: 'force-stop 后重新启动：DB-2/DB-3/DB-5 仍成立' },
  { id: 'RS-2', kind: 'hard', title: '重复启动不重复导入：重启前后会话/消息/附件行数完全相等（不是 >=）' },
  { id: 'MK-1', kind: 'hard', title: '「全新安装」标记状态符合期望（present / absent）' },
  { id: 'MK-2', kind: 'hard', title: '迁移完成标记状态符合期望（present / absent）' },
  { id: 'BK-1', kind: 'hard', title: '旧版自动备份在时点上早于「备份之后新增」的数据（备份确实落在新增之前）' },
  { id: 'BK-2', kind: 'hard', title: '备份清单里的 sha256 等于盘上 zip 重算的 sha256（不是半截 .part）' },
  { id: 'NEG-1', kind: 'hard', title: '错误 WebView 目录负控：探测器结论必须是 unknown，绝不许是 fresh' },
  { id: 'OR-1', kind: 'hard', title: '旧壳 origin 对应的 IndexedDB 目录存在（origin 是配置项，不是写死的常量）' },
  { id: 'UI-1', kind: 'obs', title: '可见会话行数（虚拟化列表，只作 OBS，不能当条数判据）' },
  { id: 'UI-2', kind: 'obs', title: '界面出现指定文案（用于人工确认救援页/安全模式文案）' },
  { id: 'DK-1', kind: 'obs', title: '设备 /data 可用空间读数（磁盘不足用例的前置证据）' },
  { id: 'LG-1', kind: 'obs', title: 'logcat 里与本用例相关的行（[boot] / migration / sqlite 关键字）' },
])

export const CHECK_IDS = Object.freeze(CHECKS.map((check) => check.id))
const CHECK_KIND = Object.freeze(Object.fromEntries(CHECKS.map((check) => [check.id, check.kind])))
const CHECK_TITLE = Object.freeze(Object.fromEntries(CHECKS.map((check) => [check.id, check.title])))

// ───────────────────────────── 四条用例的可执行规格 ─────────────────────────────

/**
 * 每条用例 = 一串阶段 + 一份判据清单。`human: true` 的阶段必须有人真的在设备上点，
 * 脚本会打印步骤与校验命令并保持 `human-required` 状态 —— **不会**把它记成已完成。
 */
export const CASES = Object.freeze([
  {
    id: 'older-direct',
    title: 'vc50（2.0.2）→ 候选版：覆盖安装，含「最后一次自动备份之后新增」的消息与附件',
    needs: ['--old-apk（vc50 发布包）', '--apk', '设备在线', 'debuggable 变体（否则只能是 UI/OBS 级证据）', '--fixture vc50-post-backup（固定原文与附件 sha256）'],
    fixture: 'vc50-post-backup',
    phases: [
      { phase: 'identity' },
      { phase: 'install', slot: 'old' },
      { phase: 'launch' },
      { phase: 'seed', human: true, epoch: 'pre-backup', note: '建 S1 / S1-B / S2，写 S1 的「备份前」那条消息' },
      { phase: 'backup', human: true, note: '触发/等到一次自动备份落盘，抄下 mtimeMs 与清单 sha256' },
      { phase: 'seed', human: true, epoch: 'post-backup', note: '备份之后新增 1 条消息 + 1 个附件（顺序不能颠倒）' },
      { phase: 'snapshot', label: 'before' },
      { phase: 'install', slot: 'candidate' },
      { phase: 'verify', restart: true },
    ],
    criteria: ['ID-1', 'ID-2', 'ID-3', 'ID-4', 'ID-5', 'IN-1', 'IN-2', 'OR-1', 'DB-1', 'DB-2', 'DB-3', 'DB-4', 'DB-5', 'DB-6', 'DB-7', 'BK-1', 'BK-2', 'RS-1', 'RS-2'],
  },
  {
    id: 'via-203',
    title: '经过 2.0.3 的用户：旧版写 A → 2.0.3 写 B 且留下「全新安装」标记 → 升候选版（A/B 都在，重复启动不重复导入）',
    needs: ['--old-apk（更老的那版）', '--via-apk（2.0.3）', '--apk（候选）', '设备在线', '--fixture via-203'],
    fixture: 'via-203',
    phases: [
      { phase: 'identity' },
      { phase: 'install', slot: 'old' },
      { phase: 'launch' },
      { phase: 'seed', human: true, note: '写入内容 A' },
      { phase: 'install', slot: 'via' },
      { phase: 'launch' },
      { phase: 'seed', human: true, note: '写入内容 B，并确认「全新安装」标记已由 2.0.3 写下' },
      { phase: 'snapshot', label: 'before' },
      { phase: 'install', slot: 'candidate' },
      { phase: 'verify', restart: true, expectBoth: true },
    ],
    criteria: ['ID-1', 'ID-2', 'ID-3', 'ID-4', 'ID-5', 'IN-1', 'IN-2', 'DB-1', 'DB-2', 'DB-3', 'DB-5', 'DB-6', 'RS-1', 'RS-2', 'MK-1'],
  },
  {
    id: 'interrupt',
    title: '迁移中断（暂存一半 / 主库提交前 / 主库提交后标记未写，三处强杀）+ 磁盘不足',
    needs: ['--apk', '设备在线', '可 run-as 的变体（要注入/读取中断态）'],
    phases: [
      { phase: 'identity' },
      { phase: 'install', slot: 'candidate' },
      { phase: 'interrupt', point: 'staging-half', human: true },
      { phase: 'interrupt', point: 'before-main-commit', human: true },
      { phase: 'interrupt', point: 'after-commit-before-marker', human: true },
      { phase: 'interrupt', point: 'disk-full', human: true },
      { phase: 'verify' },
    ],
    criteria: ['DB-1', 'DB-2', 'MK-1', 'MK-2', 'UI-2', 'DK-1', 'LG-1'],
  },
  {
    id: 'fresh-negative',
    title: '确实新装 + 错误目录负控（读取器打开错的 WebView 目录时必须是 unknown，绝不能写「全新安装」）',
    needs: ['--apk', '设备在线', '--i-know-this-clears-app-data（本用例会卸载）'],
    phases: [
      { phase: 'identity' },
      { phase: 'uninstall', human: false },
      { phase: 'install', slot: 'candidate' },
      { phase: 'launch' },
      { phase: 'verify' },
      { phase: 'probe', negative: true },
    ],
    criteria: ['DB-1', 'DB-2', 'MK-1', 'NEG-1'],
  },
])

/**
 * 补充用例：同 id 冲突。
 *
 * 为什么不塞进上面那个数组：`tests/unit/upgrade-drill-spec.test.mjs` 把「四条用例」的 id 列表钉死了
 * （那是别人的验收基线，不能为了让新用例看起来归位就去改它）。所以这里单独放，`buildPlan()`
 * 用 `supplementalCases` 另开一个键输出，`run --case id-conflict` 照样能跑。
 *
 * 场景：旧库里会话 id `s-dup-01` 的内容是甲，主库里同一个 id 的内容是乙。迁移必须**保留两份**
 * （内容不同就是两条不同的会话），不许按 id 覆盖 —— 覆盖之后用户只会剩下一份，而「少了一份」
 * 在纯条数判据上很容易被解释成「本来就只有这么多」。判据 DB-8 盯的就是这件事。
 */
export const SUPPLEMENTAL_CASES = Object.freeze([
  {
    id: 'id-conflict',
    title: '同 id 冲突：旧库与主库有同 id 但内容不同的会话，要求保留两份',
    needs: ['--apk', '设备在线', '可 run-as 的变体', '--fixture id-conflict'],
    fixture: 'id-conflict',
    phases: [
      { phase: 'identity' },
      { phase: 'install', slot: 'candidate' },
      { phase: 'seed', human: true, epoch: 'pre-backup', note: '先让主库里存在 s-dup-01（正文乙），旧库里同 id 写正文甲' },
      { phase: 'launch' },
      { phase: 'verify', restart: true },
    ],
    criteria: ['DB-1', 'DB-2', 'DB-3', 'DB-8', 'RS-1', 'RS-2'],
  },
])

/** `run --case` 与文档共用的全量用例表（四条正式 + 补充用例）。 */
export const ALL_CASES = Object.freeze([...CASES, ...SUPPLEMENTAL_CASES])

/** 迁移中断的三个强杀点（文档与 `interrupt` 阶段共用一份字面量）。 */
export const INTERRUPT_POINTS = Object.freeze([
  {
    id: 'staging-half',
    title: '暂存写一半（旧库已读出、staging 表只写了一半）',
    observe: '重启后不得建空库；应进安全模式/救援路径，旧库文件与 staging 残留原样保留',
  },
  {
    id: 'before-main-commit',
    title: '主库提交前（staging 完整、主库事务未提交）',
    observe: '重启后不得出现「迁移完成」；不得把半迁移当完成（journal 不得是 succeeded）',
  },
  {
    id: 'after-commit-before-marker',
    title: '主库已提交但「迁移完成」标记未写',
    observe: '重启后必须以结果见证（主库 meta）为准收敛，不得重复导入（条数不许翻倍）',
  },
  {
    id: 'disk-full',
    title: '磁盘不足（写 staging / 写原件时报 ENOSPC）',
    observe: '必须失败关闭：不落「已迁移」标记、不删旧数据、界面给可兑现的提示',
  },
])

// ───────────────────────────── 纯逻辑：目录探测结论（用例 4 的核心） ─────────────────────────────

/**
 * 旧库探测结论的三分类。**这是用例 4 的机器判据**，也是「unknown 不许被读成全新安装」这条口径的唯一实现。
 *
 * 判定顺序刻意写成「先证明不是 unknown，才允许 fresh」，而不是「没探到就当 fresh」：
 *   · 读完出错误 / 目录不是契约目录 / 列不出目录内容 → `unknown`；
 *   · 库在但读不开 → `unknown`；
 *   · 库在且可读 → `legacy-present`；
 *   · 只有「确实是那个目录、确实列成功、库里确实没有旧库、主库也还不存在」→ `fresh`。
 *
 * `mayWriteFreshInstall` **只在 `fresh` 时为 true**：这是「写标记」的唯一允许条件。
 * 错误目录（`targetDir !== expectedDir`）永远落在 `unknown`，因此永远不许写「全新安装」。
 */
export const classifyLegacyProbe = (input = {}) => {
  const normalize = (value) => (typeof value === 'string' ? value.replace(/\/+$/, '') : '')
  const targetDir = normalize(input.targetDir)
  const expectedDir = normalize(input.expectedDir)

  if (input.error !== undefined && input.error !== null && String(input.error).length > 0) {
    return { state: 'unknown', reason: `read-error:${String(input.error)}`, mayWriteFreshInstall: false }
  }
  if (targetDir.length === 0 || expectedDir.length === 0) {
    return { state: 'unknown', reason: 'dir-missing', mayWriteFreshInstall: false }
  }
  if (targetDir !== expectedDir) {
    return { state: 'unknown', reason: 'wrong-directory', mayWriteFreshInstall: false }
  }
  if (input.listed !== true) {
    return { state: 'unknown', reason: 'not-listed', mayWriteFreshInstall: false }
  }
  if (input.idbPresent === true) {
    if (input.idbReadable !== true) {
      return { state: 'unknown', reason: 'legacy-unreadable', mayWriteFreshInstall: false }
    }
    return { state: 'legacy-present', reason: 'legacy-idb-readable', mayWriteFreshInstall: false }
  }
  if (input.idbPresent !== false) {
    // 既没说有、也没说没有 —— 不许当成「没有」。
    return { state: 'unknown', reason: 'idb-presence-unknown', mayWriteFreshInstall: false }
  }
  if (input.mainDbPresent === true) {
    return { state: 'main-db-present', reason: 'main-db-exists', mayWriteFreshInstall: false }
  }
  if (input.mainDbPresent !== false) {
    return { state: 'unknown', reason: 'main-db-presence-unknown', mayWriteFreshInstall: false }
  }
  return { state: 'fresh', reason: 'target-dir-listed-and-empty', mayWriteFreshInstall: true }
}

// ───────────────────────────── 纯逻辑：旧壳 origin → WebView 目录 token ─────────────────────────────

/**
 * 旧壳 origin → WebView / Chromium 的 IndexedDB 目录 token。
 *
 * 旧版是 Capacitor 壳：它的数据在 `app_webview/Default/IndexedDB/<token>.indexeddb.leveldb` 下，
 * token 的形状由 Chromium 决定：`<scheme>_<host>_<port>`，端口缺省记 `0`。
 * 所以「旧数据在哪个 origin 下」这件事**可以被机器判**：把配置里的 origin 推成 token，
 * 再看设备上有没有这个目录。**origin 本身是配置项**（`config` / `--expect-origin` / 环境变量），
 * 脚本里不写死任何具体地址 —— 换一台服务器、换一个 origin 都不该改代码。
 *
 * 解析不出来就返回 `null`（调用方据此报 `not-measured`，不许猜一个 token 出来）。
 */
export const originToWebviewToken = (origin) => {
  if (typeof origin !== 'string' || origin.trim().length === 0) return null
  let parsed
  try {
    parsed = new URL(origin.trim())
  } catch {
    return null
  }
  const scheme = parsed.protocol.replace(/:$/, '')
  if (!scheme || !parsed.hostname) return null
  const port = parsed.port === '' ? '0' : parsed.port
  return `${scheme}_${parsed.hostname}_${port}`
}

/** 旧壳 WebView 数据目录的几种已知布局（与 `apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts` 同一组）。 */
export const LEGACY_IDB_DIR_LAYOUTS = Object.freeze(['app_webview/Default/IndexedDB', 'app_webview/IndexedDB'])

// ───────────────────────────── 纯逻辑：判据评估 ─────────────────────────────

const pass = (id, expected, actual, detail) => ({ id, title: CHECK_TITLE[id], kind: CHECK_KIND[id], status: CHECK_STATUS.PASS, expected, actual, detail })
const fail = (id, expected, actual, detail) => ({ id, title: CHECK_TITLE[id], kind: CHECK_KIND[id], status: CHECK_STATUS.FAIL, expected, actual, detail })
const unmeasured = (id, expected, detail) => ({
  id,
  title: CHECK_TITLE[id],
  kind: CHECK_KIND[id],
  status: CHECK_STATUS.NOT_MEASURED,
  expected,
  actual: null,
  detail,
})

const asJson = (value) => (typeof value === 'string' ? value : JSON.stringify(value))

/**
 * 一条附件的判定：**库里有行 + 盘上原件重算 sha256 相同**，两件都要，少一件就 FAIL。
 *
 * `baseId` 只提供标题与级别（`DB-5`），`id` 才是这条判据的实例 id（`DB-5` / `DB-7:attach-xxxxxxxx`）。
 * 抽出来是为了让「备份之后新增的附件」走**同一套**比较 —— 另写一套早晚会松。
 */
const evaluateAttachment = ({ baseId, id, sha, db, observed, note = '' }) => {
  const hex = String(sha).toLowerCase()
  if (db.available !== true) return { ...unmeasured(baseId, hex, `主库读不到，无法核对附件${note}`), id }
  const row = (db.fileObjects ?? []).find((item) => String(item.sha256).toLowerCase() === hex)
  if (!row) return { ...fail(baseId, hex, 'file_objects 里没有这一行', `附件行丢了${note}`), id }
  const object = observed.objects?.[hex]
  if (!object) {
    return {
      ...fail(baseId, hex, '库里有一行、盘上未找到原件', `storage_path=${row.storagePath ?? 'null'}（原件字节是「还在不在」的唯一证据，只看库行不算）${note}`),
      id,
    }
  }
  if (object.actualSha256 === hex) return { ...pass(baseId, hex, object.actualSha256, `原件重算 sha256 相同（${row.storagePath}）${note}`), id }
  return { ...fail(baseId, hex, object.actualSha256 ?? '重算失败', `原件字节被改过或拉取失败：${truncate(object.note ?? '', 160)}${note}`), id }
}

/**
 * 期望 vs 观测 → 判据列表。**只对给了期望的项产判据**，但「量不到」永远不会被当成通过：
 * 只要给了期望而观测侧 unavailable，就产 `not-measured`。
 *
 * 观测侧形状见 {@link emptyObservation}。任何一条比较都是 exact（`===` / 计数相等），
 * 没有 `> 0`、没有「包含即通过」、没有「条数对了就算正文对」。
 */
export const evaluate = (expectations = {}, observed = {}) => {
  const checks = []
  const db = observed.db ?? { available: false, reason: '未读取主库' }
  const oldApk = observed.apks?.old ?? null
  const newApk = observed.apks?.candidate ?? null
  const expectedCert = observed.expectedCertSha256 ?? null

  // ── 包身份 ──
  if (oldApk || newApk) {
    const identityOk = Boolean(oldApk?.packageName && oldApk?.versionCode && oldApk?.versionName && oldApk?.certSha256)
    checks.push(
      identityOk
        ? pass('ID-1', '包名/versionCode/versionName/签名指纹齐全', asJson({ packageName: oldApk?.packageName, versionCode: oldApk?.versionCode, versionName: oldApk?.versionName, certSha256: oldApk?.certSha256 }), '旧包身份来自 aapt2 + apksigner')
        : unmeasured('ID-1', '包名/versionCode/versionName/签名指纹齐全', `旧包身份读不全：${truncate(oldApk?.reason ?? '缺 aapt2 / apksigner 或 APK 不存在', 200)}`),
    )
  }
  if (oldApk && newApk && oldApk.packageName && newApk.packageName) {
    checks.push(
      oldApk.packageName === newApk.packageName
        ? pass('ID-2', oldApk.packageName, newApk.packageName, '同包名')
        : fail('ID-2', oldApk.packageName, newApk.packageName, '包名不同 ⇒ 覆盖安装不可能保留数据（会变成两个 App）'),
    )
  }
  if (oldApk?.certSha256 && newApk?.certSha256) {
    checks.push(
      oldApk.certSha256 === newApk.certSha256
        ? pass('ID-3', oldApk.certSha256, newApk.certSha256, '同签名指纹')
        : fail('ID-3', oldApk.certSha256, newApk.certSha256, '签名不同 ⇒ 系统会拒装（INSTALL_FAILED_UPDATE_INCOMPATIBLE）'),
    )
  }
  if (oldApk?.versionCode && newApk?.versionCode) {
    checks.push(
      Number(newApk.versionCode) > Number(oldApk.versionCode)
        ? pass('ID-4', `> ${oldApk.versionCode}`, String(newApk.versionCode), 'versionCode 递增')
        : fail('ID-4', `> ${oldApk.versionCode}`, String(newApk.versionCode), '候选包 versionCode 未超过旧包 ⇒ 不是升级'),
    )
  }
  if (expectedCert) {
    const both = [oldApk, newApk]
    if (both.some((apk) => !apk?.certSha256)) {
      checks.push(unmeasured('ID-5', expectedCert, '有一侧签名指纹没量到（apksigner 不可用或 APK 缺失）'))
    } else {
      const same = both.every((apk) => apk.certSha256 === expectedCert)
      checks.push(same ? pass('ID-5', expectedCert, asJson(both.map((apk) => apk.certSha256)), '两侧都等于已发布证书指纹') : fail('ID-5', expectedCert, asJson(both.map((apk) => apk.certSha256)), '签名指纹与 config/appIdentity.json 不一致'))
    }
  }

  // ── 安装 ──
  if (expectations.firstInstallTime !== undefined && observed.device) {
    const before = expectations.firstInstallTime
    const after = observed.device.firstInstallTime ?? null
    if (!after) {
      checks.push(unmeasured('IN-1', before, '设备没报 firstInstallTime（dumpsys package 里没这一行）'))
    } else {
      checks.push(
        before === after
          ? pass('IN-1', before, after, 'firstInstallTime 未变 ⇒ 没有卸载重装')
          : fail('IN-1', before, after, 'firstInstallTime 变了 ⇒ 中途发生过卸载/清数据，本用例的「覆盖升级」前提不成立'),
      )
    }
  }
  if (expectations.versionCode !== undefined && observed.device) {
    const actual = observed.device.versionCode ?? null
    checks.push(
      String(actual) === String(expectations.versionCode)
        ? pass('IN-2', String(expectations.versionCode), String(actual), '设备上生效的是候选包')
        : fail('IN-2', String(expectations.versionCode), String(actual), '设备上生效的 versionCode 与候选包不一致'),
    )
  }

  // ── 数据层 ──
  const needsDb =
    expectations.sessions !== undefined ||
    (expectations.messages ?? []).length > 0 ||
    (expectations.attachments ?? []).length > 0 ||
    (expectations.branches ?? []).length > 0 ||
    expectations.baseline !== undefined
  if (needsDb || observationsHasDbExpectation(expectations)) {
    if (db.available !== true) {
      checks.push(unmeasured('DB-1', 'run-as + sqlite3 读主库成功', `主库读不到：${truncate(db.reason ?? '未知原因', 240)}`))
    } else {
      checks.push(pass('DB-1', 'run-as + sqlite3 读主库成功', `${db.sessions?.length ?? 0} 会话 / ${db.messages?.length ?? 0} 消息 / ${db.fileObjects?.length ?? 0} 附件行`, db.path ?? ''))
    }
  }

  if (expectations.sessions !== undefined) {
    const expected = Number(expectations.sessions)
    if (db.available !== true) {
      checks.push(unmeasured('DB-2', expected, '主库读不到，无法核对会话数量'))
    } else {
      const actual = db.sessions.length
      checks.push(actual === expected ? pass('DB-2', expected, actual, '会话数量逐条相等') : fail('DB-2', expected, actual, '会话数量不一致（多出来通常是重复导入，少了通常是没读到旧库/建了空库）'))
    }
  }

  for (const item of expectations.messages ?? []) {
    const text = typeof item === 'string' ? item : item.text
    const times = typeof item === 'string' ? 1 : Number(item.times ?? 1)
    const id = typeof item === 'string' ? 'DB-3' : `DB-3:${truncate(item.label ?? text, 24)}`
    if (db.available !== true) {
      checks.push({ ...unmeasured('DB-3', `${times} 次「${truncate(text, 60)}」`, '主库读不到，无法核对消息原文'), id })
      continue
    }
    const actual = db.messages.filter((row) => row.content === text).length
    checks.push({
      ...(actual === times
        ? pass('DB-3', `${times} 次「${truncate(text, 60)}」`, `${actual} 次`, '正文逐字相等（exact match）')
        : fail('DB-3', `${times} 次「${truncate(text, 60)}」`, `${actual} 次`, '消息原文次数不符（重复导入常见于「次数偏大」）')),
      id,
    })
  }

  for (const branch of expectations.branches ?? []) {
    const { child, parent } = branch
    if (db.available !== true) {
      checks.push(unmeasured('DB-4', `${child} → ${parent}`, '主库读不到，无法核对分支关系'))
      continue
    }
    const childRow = db.sessions.find((row) => row.title === child)
    const parentRow = db.sessions.find((row) => row.title === parent)
    if (!childRow) {
      checks.push(fail('DB-4', `${child} → ${parent}`, '子会话不存在', '分支会话没保留下来'))
      continue
    }
    if (!parentRow) {
      checks.push(fail('DB-4', `${child} → ${parent}`, '父会话不存在', '父会话丢了，分支成孤儿'))
      continue
    }
    const linked = childRow.branchOfSessionId === parentRow.id
    checks.push(
      linked
        ? pass('DB-4', `${child}（branch_of_session_id）→ ${parent.id}`, childRow.branchOfSessionId, '分支列指向父会话')
        : fail('DB-4', `${parentRow.id}`, String(childRow.branchOfSessionId ?? 'null'), '分支列没有指向父会话（payload 里可能还在，但结构化列丢了）'),
    )
  }

  for (const sha of expectations.attachments ?? []) {
    const hex = String(sha).toLowerCase()
    const matched = db.available === true ? (db.fileObjects ?? []).find((item) => String(item.sha256).toLowerCase() === hex) : null
    const epochNote = matched && expectations.postBackupAttachments?.includes(hex) ? '（这条属于「备份之后新增」）' : ''
    checks.push(evaluateAttachment({ baseId: 'DB-5', id: 'DB-5', sha: hex, db, observed, note: epochNote }))
  }

  if (expectations.baseline !== undefined) {
    const baseline = expectations.baseline
    if (db.available !== true) {
      checks.push(unmeasured('DB-6', `会话 ${baseline.sessions?.length ?? 0} / 消息 ${baseline.messages?.length ?? 0}`, '主库读不到，无法与基线比对'))
    } else if (!baseline || baseline.available !== true) {
      checks.push(unmeasured('DB-6', '升级前基线读数', `基线没取到：${truncate(baseline?.reason ?? '未执行 snapshot', 160)}`))
    } else {
      const missingSessions = (baseline.sessions ?? []).filter((row) => !db.sessions.some((now) => now.id === row.id)).map((row) => row.title ?? row.id)
      const missingMessages = (baseline.messages ?? []).filter((row) => !db.messages.some((now) => now.sessionId === row.sessionId && now.content === row.content))
      if (missingSessions.length === 0 && missingMessages.length === 0) {
        checks.push(pass('DB-6', `${baseline.sessions.length} 会话 / ${baseline.messages.length} 消息全部仍在`, '全部仍在', '基线里的每个会话 id 与每条消息正文都还能在库里找到'))
      } else {
        checks.push(fail('DB-6', '基线全部仍在', `缺 ${missingSessions.length} 会话 / ${missingMessages.length} 消息`, `缺的会话：${truncate(missingSessions.join(', '), 160)}`))
      }
    }
  }

  // ── 「备份之后新增」：DB-7（区分「完整迁移」与「只恢复到旧备份」的唯一硬判据） ──
  //
  // 为什么单列一条而不是并进 DB-3 / DB-5：DB-3 / DB-5 只管「这条数据在不在」，
  // 而「只恢复旧备份」**同样**能让备份时点之前的数据全部通过 —— 两条路在那些判据上完全同形。
  // 唯一能把它们分开的，就是「备份落盘之后才写进去的那条消息 / 那个附件」还在不在。
  // 因此这里不做任何「降级为 OBS」或「条数对就算过」的宽容：正文逐字、附件字节重算，一条都不许糊。
  if (expectations.postBackup) {
    for (const item of expectations.postBackup.messages ?? []) {
      const text = typeof item === 'string' ? item : item.text
      const times = typeof item === 'string' ? 1 : Number(item.times ?? 1)
      const label = typeof item === 'string' ? truncate(item, 16) : (item.label ?? truncate(text, 16))
      const id = `DB-7:msg-${label}`
      if (db.available !== true) {
        checks.push({ ...unmeasured('DB-7', `${times} 次「${truncate(text, 60)}」（备份之后新增）`, '主库读不到，无法核对「备份之后新增」的消息'), id })
        continue
      }
      const actual = (db.messages ?? []).filter((row) => row.content === text).length
      checks.push({
        ...(actual === times
          ? pass('DB-7', `${times} 次「${truncate(text, 60)}」（备份之后新增）`, `${actual} 次`, '备份之后新增的消息在库里，正文逐字相等 ⇒ 这一条不可能是「只恢复旧备份」的结果')
          : fail('DB-7', `${times} 次「${truncate(text, 60)}」（备份之后新增）`, `${actual} 次`, '备份之后新增的消息不在（或次数不符）⇒ 只恢复到了旧备份，不能算完整迁移')),
        id,
      })
    }
    for (const sha of expectations.postBackup.attachments ?? []) {
      const hex = String(sha).toLowerCase()
      checks.push(evaluateAttachment({
        baseId: 'DB-7',
        id: `DB-7:attach-${hex.slice(0, 8)}`,
        sha: hex,
        db,
        observed,
        note: '（这条属于「备份之后新增」：只在完整迁移里才该出现）',
      }))
    }
  }

  // ── 同 id 冲突：DB-8 ──
  //
  // 判的是「两份内容**分别**落在**不同**的 session_id 下，且各出现一次」。
  // 只数会话数（DB-2）救不了这个场景：按 id 覆盖之后会话数会变少，但那句「本来就少一个」
  // 永远说得通。所以必须指名道姓地要求两条不同正文各活一份。
  if (expectations.idConflict) {
    const expectedSessions = Number(expectations.idConflict.sessions ?? 2)
    const keepBoth = expectations.idConflict.keepBoth ?? []
    if (db.available !== true) {
      checks.push(unmeasured('DB-8', `同 id 冲突保留 ${expectedSessions} 份`, '主库读不到，无法核对同 id 冲突'))
    } else {
      const carriers = keepBoth.map((text) => ({ text, rows: (db.messages ?? []).filter((row) => row.content === text) }))
      const missing = carriers.filter((carrier) => carrier.rows.length !== 1)
      const sessionIds = carriers.map((carrier) => carrier.rows[0]?.sessionId ?? null)
      if (missing.length > 0) {
        checks.push(fail('DB-8', `两条内容各 1 份（共 ${expectedSessions} 份会话）`, missing.map((carrier) => `${truncate(carrier.text, 40)}×${carrier.rows.length}`).join(' / '), '有一份内容不在（同 id 被覆盖后另一份就消失了）；条数对不代表两份都在'))
      } else if (new Set(sessionIds).size !== carriers.length) {
        checks.push(fail('DB-8', '两条内容在不同 session_id 下', asJson(sessionIds), '两份内容落在同一个会话里 ⇒ 被按 id 合并成了一条，另一份丢了'))
      } else if ((db.sessions ?? []).length !== expectedSessions) {
        checks.push(fail('DB-8', `会话 ${expectedSessions} 份`, (db.sessions ?? []).length, '会话份数不符（多出来通常是重复导入，少了通常是按 id 覆盖）'))
      } else {
        checks.push(pass('DB-8', `两条内容在不同 session_id 下、共 ${expectedSessions} 份会话`, asJson(sessionIds), '同 id 冲突的两份都保留了'))
      }
    }
  }

  // ── 备份时间线：BK-1 / BK-2 ──
  //
  // 这两条是 DB-7 的**前提**：DB-7 要证明「备份之后新增的数据还在」，就必须先证明
  // 「确实有一份备份，且它的时点早于那条数据」。顺序反了（先写数据再等备份），
  // 数据会被包进备份里，DB-7 就失去区分力 —— 那时它通过也说明不了任何事。
  if (expectations.backup) {
    const dir = expectations.backup.dir ?? LEGACY_TARGET.backupDir
    const minGapMs = Number(expectations.backup.minGapMs ?? 0)
    const postText = expectations.backup.postBackupMessage ?? ''
    const backup = observed.backup

    if (!backup || backup.available !== true) {
      const why = truncate(backup?.reason ?? `未读取 ${dir}`, 200)
      checks.push(unmeasured('BK-1', `备份 mtimeMs ≤ 「备份之后新增」消息 created_at − ${minGapMs}ms`, `备份读数不可用：${why}`))
      checks.push(unmeasured('BK-2', '清单 sha256 = 盘上 zip 重算 sha256', `备份读数不可用：${why}`))
    } else {
      checks.push(
        backup.manifestSha256 && backup.zipSha256 && backup.manifestSha256 === backup.zipSha256
          ? pass('BK-2', '清单 sha256 = 盘上 zip 重算 sha256', backup.zipSha256, `清单文件 ${backup.manifestPath ?? '?'}`)
          : unmeasured('BK-2', '清单 sha256 = 盘上 zip 重算 sha256', `清单里没有可比对的 sha256（或被加密容器包住）：${truncate(backup.manifestReason ?? '清单不可解析', 200)}`),
      )
      const postRow = db.available === true && postText.length > 0 ? (db.messages ?? []).find((row) => row.content === postText) : null
      const createdAt = postRow?.createdAt
      if (db.available !== true) {
        checks.push(unmeasured('BK-1', `备份 mtimeMs ≤ post 消息 created_at − ${minGapMs}ms`, '主库读不到，拿不到那条消息的 created_at'))
      } else if (!postRow) {
        checks.push(unmeasured('BK-1', `备份 mtimeMs ≤ post 消息 created_at − ${minGapMs}ms`, `主库里找不到「备份之后新增」那条消息（${truncate(postText, 60)}），无从比较先后`))
      } else if (createdAt === null || createdAt === undefined) {
        checks.push(unmeasured('BK-1', `备份 mtimeMs ≤ post 消息 created_at − ${minGapMs}ms`, 'messages.created_at 没读到（本机 sqlite3 或列名不符），无法比较先后'))
      } else if (backup.mtimeMs === null || backup.mtimeMs === undefined) {
        checks.push(unmeasured('BK-1', `备份 mtimeMs ≤ post 消息 created_at − ${minGapMs}ms`, '备份文件的 mtimeMs 没读到'))
      } else {
        checks.push(
          Number(backup.mtimeMs) + minGapMs <= Number(createdAt)
            ? pass('BK-1', `≤ ${Number(createdAt) - minGapMs}`, String(backup.mtimeMs), '备份确实落在那条消息之前 ⇒ DB-7 的「备份之后」成立')
            : fail('BK-1', `≤ ${Number(createdAt) - minGapMs}`, String(backup.mtimeMs), '备份时点不早于「备份之后新增」那条消息 ⇒ 播种顺序错了，本轮的 DB-7 不能作为区分证据'),
        )
      }
    }
  }

  // ── 重启后 ──
  if (observed.afterRestart !== undefined) {
    const recheck = evaluateRestartChecks(expectations, observed, db)
    checks.push(...recheck)
  }

  // ── 标记 ──
  if (expectations.freshInstallMarker !== undefined) {
    const expected = expectations.freshInstallMarker
    const actual = observed.markers?.freshInstall ?? 'unreadable'
    if (actual === 'unreadable') {
      checks.push(unmeasured('MK-1', expected, '读不到标记（非 debuggable 包 / SecureStore 格式变更 / 未提供通道）'))
    } else {
      checks.push(actual === expected ? pass('MK-1', expected, actual, '「全新安装」标记状态符合期望') : fail('MK-1', expected, actual, '「全新安装」标记状态不符'))
    }
  }
  if (expectations.migrationMarker !== undefined) {
    const expected = expectations.migrationMarker
    const actual = observed.markers?.migration ?? 'unreadable'
    if (actual === 'unreadable') {
      checks.push(unmeasured('MK-2', expected, '读不到迁移完成标记'))
    } else {
      checks.push(actual === expected ? pass('MK-2', expected, actual, '迁移完成标记状态符合期望') : fail('MK-2', expected, actual, '迁移完成标记状态不符'))
    }
  }
  if (expectations.negativeControl !== undefined) {
    const verdict = observed.negativeControl
    if (!verdict) {
      checks.push(unmeasured('NEG-1', '错误目录 → unknown', '负控没跑（缺少 --negative-dir 或设备只读通道不可用）'))
    } else if (verdict.state === 'unknown' && verdict.mayWriteFreshInstall !== true) {
      checks.push(pass('NEG-1', 'unknown 且不许写「全新安装」', asJson(verdict), `原因：${verdict.reason}`))
    } else {
      checks.push(fail('NEG-1', 'unknown 且不许写「全新安装」', asJson(verdict), '读取器在错误目录上给出了非 unknown 结论 ⇒ 会把「看不到」说成「没有旧数据」'))
    }
  }

  // ── 旧壳 origin：OR-1 ──
  //
  // 旧数据在「旧壳那个 origin」的 IndexedDB 里；换一个 origin 打开，看到的是另一个空库 ——
  // 于是「什么都没读到」会被当成「用户没有旧数据」。所以 origin 必须是**配置项**并逐次核对，
  // 不能写死在代码里，也不能靠「大概是那个地址」蒙。
  if (expectations.origin) {
    const expectedOrigin = expectations.origin.expectedOrigin
    const token = originToWebviewToken(expectedOrigin)
    const origin = observed.origin
    if (!token) {
      checks.push(
        unmeasured(
          'OR-1',
          '旧壳 origin 可推导出 IDB 目录 token',
          `origin 配置值不可解析：${truncate(String(expectedOrigin ?? '未提供'), 120)}（用 --expect-origin 或配置项 ${LEGACY_TARGET.originConfigKey} 给值）`,
        ),
      )
    } else if (!origin || origin.available !== true) {
      checks.push(unmeasured('OR-1', `${token}.indexeddb（旧壳 origin 的 IDB 目录）`, `设备侧目录读不到：${truncate(origin?.reason ?? '未读取', 200)}`))
    } else {
      const matched = (origin.entries ?? []).filter((entry) => String(entry).startsWith(`${token}.indexeddb`))
      checks.push(
        matched.length > 0
          ? pass('OR-1', `${token}.indexeddb*`, matched.join(', '), `在 ${origin.dir ?? '?'} 下找到旧壳 origin 的库目录`)
          : fail(
              'OR-1',
              `${token}.indexeddb*`,
              `${(origin.entries ?? []).length} 个条目都不匹配`,
              `旧壳 origin token=${token}；目录 ${origin.dir ?? '?'} 里没有它 ⇒ 读取器用的是另一个 origin（或旧数据不在这里），此时「看不到旧库」不能解释成「没有旧数据」`,
            ),
      )
    }
  }

  return checks
}

const observationsHasDbExpectation = (expectations) =>
  expectations.sessions !== undefined ||
  (expectations.messages ?? []).length > 0 ||
  (expectations.attachments ?? []).length > 0 ||
  (expectations.branches ?? []).length > 0 ||
  expectations.baseline !== undefined ||
  expectations.postBackup !== undefined ||
  expectations.idConflict !== undefined

// ───────────────────────────── 纯逻辑：「完整迁移」还是「只恢复了备份」 ─────────────────────────────

/**
 * 迁移完整性的两种结论，**必须分开记**。
 *
 *   · `full-migration`（完整迁移）：旧库全部数据（含**最后一次备份之后新增**的消息与附件）都进了主库；
 *   · `backup-restore-only`（**备份恢复**）：备份时点之前的数据都在，备份之后新增的缺 ——
 *     这只说明「旧版那份自动备份被找回来了」，**不是**「旧库被完整迁移」。
 *
 * 为什么它不能由 `aggregate` 顺手给出：`aggregate` 只知道「有没有判据失败」，
 * 它无法区分「失败的是备份之后新增的那条」（= 只恢复了备份）与「备份之前的数据也丢了」
 * （= 连备份恢复都不算）。把这两件事混成一句「未通过」，放行清单就没法分两行写。
 */
export const COMPLETENESS = Object.freeze({
  FULL: 'full-migration',
  BACKUP_ONLY: 'backup-restore-only',
  INCONCLUSIVE: 'inconclusive',
})

/**
 * 判据列表 → 完整性结论。**只有一条路能得出 `full-migration`：DB-7 存在且全部 pass。**
 *
 * 判 `backup-restore-only` 也要证据：必须 DB-7 明确 FAIL（不是「量不到」），
 * 且「备份时点之前」的判据（DB-2/DB-3/DB-5/DB-4/DB-6、BK-1/BK-2、IN-1/IN-2）全都 pass。
 * 任何一条量不到都退回 `inconclusive` —— 「不知道」永远不许升级成「备份恢复通过」。
 */
export const classifyCompleteness = (checks = []) => {
  const base = (id) => String(id ?? '').split(':')[0]
  const hard = (checks ?? []).filter((check) => CHECK_KIND[base(check.id)] !== 'obs')
  const post = hard.filter((check) => base(check.id) === 'DB-7')
  const pre = hard.filter(
    (check) => base(check.id) !== 'DB-7' && ['DB-', 'BK-', 'IN-', 'ID-'].some((prefix) => base(check.id).startsWith(prefix)),
  )

  if (post.length === 0) {
    return {
      completeness: COMPLETENESS.INCONCLUSIVE,
      reason: 'no-post-backup-criterion',
      detail: '没有执行「备份之后新增」（DB-7）这条判据 ⇒ 无法区分完整迁移与只恢复备份；这种记录只能记「未测」',
    }
  }

  const postFailed = post.filter((check) => check.status === CHECK_STATUS.FAIL)
  const postUnmeasured = post.filter((check) => check.status === CHECK_STATUS.NOT_MEASURED)

  if (postFailed.length > 0) {
    const preNotPassed = pre.filter((check) => check.status !== CHECK_STATUS.PASS)
    if (pre.length > 0 && preNotPassed.length === 0) {
      return {
        completeness: COMPLETENESS.BACKUP_ONLY,
        reason: 'post-backup-data-missing',
        detail: `备份时点之前的数据都在，但「最后一次备份之后新增」的 ${postFailed.length} 条判据失败 ⇒ 只恢复到了旧备份；结论只能写「备份恢复通过」，**不能**写「完整迁移通过」`,
        failed: postFailed.map((check) => check.id),
      }
    }
    return {
      completeness: COMPLETENESS.INCONCLUSIVE,
      reason: 'both-epochs-compromised',
      detail: `备份之后新增的判据失败，同时备份时点之前的 ${preNotPassed.length} 条判据也不成立/量不到 ⇒ 连「备份恢复通过」都说不出口`,
      failed: [...postFailed, ...preNotPassed].map((check) => check.id),
    }
  }

  if (postUnmeasured.length > 0) {
    return {
      completeness: COMPLETENESS.INCONCLUSIVE,
      reason: 'post-backup-not-measured',
      detail: `「备份之后新增」的 ${postUnmeasured.length} 条判据量不到（常见原因：发布包不可 run-as）⇒ 不知道，不许当成通过`,
      unmeasured: postUnmeasured.map((check) => check.id),
    }
  }

  return {
    completeness: COMPLETENESS.FULL,
    reason: 'post-backup-data-present',
    detail: `「最后一次备份之后新增」的 ${post.length} 条判据全部通过 ⇒ 这份数据不可能是「只恢复旧备份」的结果`,
  }
}


/**
 * 重启后的三条判据：
 *   · RS-1 把重启后的读数重新过一遍 DB-2/DB-3/DB-5（复用 evaluate 的同一套比较，不另写一套）；
 *   · RS-2 比对「重启前快照」与「重启后读数」的**行数完全相等** —— 只 `>=` 会让「重复导入」溜过去。
 */
const evaluateRestartChecks = (expectations, observed, db) => {
  const checks = []
  const before = observed.beforeRestart
  const after = observed.afterRestart

  if (before?.available !== true || after?.available !== true) {
    checks.push(unmeasured('RS-1', '重启后 DB-2/DB-3/DB-5 仍成立', `重启后主库读不到：${truncate(after?.reason ?? before?.reason ?? '未知', 200)}`))
    checks.push(unmeasured('RS-2', '重启前后行数完全相等', '有一侧主库读不到'))
    return checks
  }

  const recomputed = evaluate(
    { sessions: expectations.sessions, messages: expectations.messages, attachments: expectations.attachments },
    { ...observed, db: after, afterRestart: undefined },
  ).filter((check) => check.status === CHECK_STATUS.FAIL || check.status === CHECK_STATUS.NOT_MEASURED)

  if (recomputed.length === 0) {
    checks.push(pass('RS-1', 'DB-2/DB-3/DB-5 仍成立', '仍成立', 'force-stop 后重新启动，读数与升级后首次核对一致'))
  } else {
    checks.push(
      fail('RS-1', 'DB-2/DB-3/DB-5 仍成立', `有 ${recomputed.length} 条不成立`, recomputed.map((check) => `${check.id}:${check.detail}`).join(' | ')),
    )
  }

  const counts = (snapshot) => ({ sessions: snapshot.sessions.length, messages: snapshot.messages.length, fileObjects: snapshot.fileObjects.length })
  const beforeCounts = counts(before)
  const afterCounts = counts(after)
  const identical =
    beforeCounts.sessions === afterCounts.sessions &&
    beforeCounts.messages === afterCounts.messages &&
    beforeCounts.fileObjects === afterCounts.fileObjects
  checks.push(
    identical
      ? pass('RS-2', asJson(beforeCounts), asJson(afterCounts), '行数完全相等 ⇒ 重启没有重复导入')
      : fail('RS-2', asJson(beforeCounts), asJson(afterCounts), '行数变了：重启触发了重复导入或额外写入'),
  )
  return checks
}

/** 判据列表 → 结论。`fail` 优先于 `not-measured`（知道错了比不知道更严重）。 */
export const aggregate = (checks = []) => {
  const hard = checks.filter((check) => CHECK_KIND[check.id.split(':')[0]] !== 'obs')
  const failures = hard.filter((check) => check.status === CHECK_STATUS.FAIL)
  const unmeasuredChecks = hard.filter((check) => check.status === CHECK_STATUS.NOT_MEASURED)
  if (failures.length > 0) return { verdict: 'fail', exitCode: EXIT.FAIL, failures, unmeasured: unmeasuredChecks }
  if (unmeasuredChecks.length > 0) return { verdict: 'not-measured', exitCode: EXIT.NOT_MEASURED, failures, unmeasured: unmeasuredChecks }
  if (hard.length === 0) return { verdict: 'not-measured', exitCode: EXIT.NOT_MEASURED, failures, unmeasured: [], note: '没有任何硬判据被执行' }
  return { verdict: 'pass', exitCode: EXIT.OK, failures, unmeasured: [] }
}

// ───────────────────────────── 参数解析 ─────────────────────────────

export const USAGE = `用法：node scripts/drill-android-upgrade.mjs <command> [options]

命令：
  plan                      列出四条用例与每条用例的判据清单（不碰设备，exit 0）
  identity                  记录旧包/候选包身份（包名 / versionName / versionCode / 签名指纹 / 文件 sha256）
  install  --slot <s>       覆盖安装：--slot old|via|candidate（一律 \`install -r\`，不卸载不清数据）
  uninstall                 卸载（**只给「确实新装」用例用**，必须带 --i-know-this-clears-app-data）
  launch                    冷启动应用并记录 pid
  snapshot --label <l>      取一次数据层基线读数（升级前用）
  seed                      打印【人工点】步骤 + 播种后的校验命令（不假装自动完成）
  verify                    核对：把 --expect-* 的期望值与设备读数逐条比对
  probe                     旧库目录探测（负控用：给错目录时必须得到 unknown）
  origin                    核对旧壳 origin 对应的 IndexedDB 目录（origin 取自配置，脚本里不写死）
  report                    读 --out 下的 drill.json，打人读摘要并按结论退出
  run --case <id>           按用例规格串起上面的阶段；需要人工的阶段会停下并打印步骤
  self-test                 判据引擎负控自检（不需要设备；证明它不会把错的说成对的）

用例 id（--case）：
  older-direct     vc50（2.0.2）直升：覆盖安装 + 「最后一次自动备份之后新增」的消息与附件（DB-7）
  via-203          经过 2.0.3 的用户（A/B 都在，重复启动不重复导入）
  interrupt        迁移中断三处强杀 + 磁盘不足
  fresh-negative   确实新装 + 错误目录负控
  id-conflict      同 id 冲突（旧库与主库同 id、内容不同，要求保留两份）

通用选项：
  --serial <s>            目标设备序列号（默认取环境变量 ANDROID_SERIAL，否则 fc987824）
  --package <name>        被测包名（默认读 config/appIdentity.json 的 applicationId）
  --old-apk <file>        旧正式版 APK
  --via-apk <file>        中间版（2.0.3）APK，仅 via-203 用
  --apk <file>            候选（待发布）APK
  --fixture <id>          用固定数据集给期望值（vc50-post-backup / via-203 / id-conflict；等于给一整套 --expect-*）
  --expect-origin <url>   旧壳 WebView origin（**配置项**：也可用环境变量 JINGLUO_LEGACY_ORIGIN
                          或 config/appIdentity.json 的 legacyWebviewOrigin；脚本里不出现地址字面量）
  --out <dir>             证据与 drill.json 落盘目录（默认 <系统临时目录>/jingluo-upgrade-drill/<时间戳>）
  --adb <file>            adb 可执行文件（默认由 ADB / ANDROID_HOME 探测）
  --aapt2 <file>          aapt2（默认在 <SDK>/build-tools/* 里找最新）
  --apksigner <file>      apksigner（同上；Windows 上是 apksigner.bat）
  --sqlite <file>         本机 sqlite3（默认 PATH 上的 sqlite3）
  --channel <auto|db|ui>  证据通道；auto = 先试 db，不行退 ui（ui 只能给 OBS）
  --json                  stdout 只输出 JSON（人读摘要走 stderr）

核对选项（verify）：
  --expect-sessions <n>                    会话总数必须是 n
  --expect-message <text>                  指定消息原文必须恰好出现 1 次（可重复）
  --expect-message-times <n>               上面那条的期望次数（默认 1）
  --expect-attachment-sha256 <hex>         指定附件 sha256 必须在库里且原件字节一致（可重复）
  --expect-branch <子会话标题>=<父会话标题>  分支会话的分支列必须指向父会话（可重复）
  --expect-fresh-marker <present|absent>   「全新安装」标记的期望状态
  --expect-migration-marker <present|absent>  迁移完成标记的期望状态
  --expect-ui-text <text>                  界面必须出现这段文案（OBS）
  --baseline                               拿 --out 里的升级前基线做 DB-6 比对
  --restart                                force-stop 后重新启动，再核对一遍（RS-1 / RS-2）
  --observe-disk                           记录 /data 可用空间（OBS，磁盘不足用例用）
  --capture-logcat <n>                     抓最近 n 行 logcat 并摘出 [boot]/migration 关键字（OBS）

危险选项（明确同意才生效）：
  --i-know-this-clears-app-data   允许 uninstall / 清数据（只给 fresh-negative 用例）
  --allow-shared-emu              允许操作 emulator-5554（几乎永远不该加）

退出码：0 全部硬判据通过 / 1 有硬判据失败 / 2 用法或环境错误 / 3 有判据量不到或阶段需人工
完整性结论（report / run 会打印，与退出码分开看）：
  full-migration        完整迁移（含「最后一次备份之后新增」的数据）—— 只有 DB-7 全 pass 才敢这么说
  backup-restore-only   备份恢复通过（备份时点之前的都在、备份之后新增的缺）—— **不等于**完整迁移
  inconclusive          不知道（DB-7 没跑或量不到）
`

const VALUE_FLAGS = new Set([
  'serial',
  'package',
  'old-apk',
  'via-apk',
  'apk',
  'out',
  'adb',
  'aapt2',
  'apksigner',
  'sqlite',
  'channel',
  'case',
  'slot',
  'label',
  'point',
  'data-dir',
  'expected-dir',
  'expect-sessions',
  'expect-message',
  'expect-message-times',
  'expect-attachment-sha256',
  'expect-branch',
  'expect-fresh-marker',
  'expect-migration-marker',
  'expect-ui-text',
  'expect-origin',
  'fixture',
  'capture-logcat',
])
const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'baseline',
  'restart',
  'observe-disk',
  'i-know-this-clears-app-data',
  'allow-shared-emu',
  'negative',
])

/** 解析 argv。重复型选项（--expect-message 等）收成数组，其余收成单值。未登记选项报用法错误。 */
export const parseArgs = (argv = []) => {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : null
  const options = {}
  const repeatable = new Set(['expect-message', 'expect-attachment-sha256', 'expect-branch', 'expect-ui-text'])
  const errors = []
  for (let index = command ? 1 : 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      errors.push(`无法识别的参数：${token}`)
      continue
    }
    const name = token.slice(2)
    if (BOOLEAN_FLAGS.has(name)) {
      options[name] = true
      continue
    }
    if (!VALUE_FLAGS.has(name)) {
      errors.push(`未知选项：--${name}`)
      continue
    }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      errors.push(`选项 --${name} 缺值`)
      continue
    }
    index += 1
    if (repeatable.has(name)) {
      options[name] = [...(options[name] ?? []), value]
    } else {
      options[name] = value
    }
  }
  return { command, options, errors }
}

// ───────────────────────────── 计划（plan 与人读摘要共用） ─────────────────────────────

export const buildPlan = () => ({
  tool: { name: 'drill-android-upgrade', schemaVersion: 2 },
  checks: CHECKS.map((check) => ({ ...check })),
  cases: CASES.map((item) => ({
    id: item.id,
    title: item.title,
    needs: item.needs,
    fixture: item.fixture ?? null,
    phases: item.phases.map((phase) => ({ ...phase })),
    criteria: item.criteria,
  })),
  // 同 id 冲突用例单独放（理由见 SUPPLEMENTAL_CASES 的注释）：`cases` 那份列表是既有验收基线钉住的。
  supplementalCases: SUPPLEMENTAL_CASES.map((item) => ({
    id: item.id,
    title: item.title,
    needs: item.needs,
    fixture: item.fixture ?? null,
    phases: item.phases.map((phase) => ({ ...phase })),
    criteria: item.criteria,
  })),
  interruptPoints: INTERRUPT_POINTS.map((point) => ({ ...point })),
  fixtures: FIXTURE_IDS.map((id) => ({ id, title: FIXTURES[id].title, table: fixtureExpectedValueTable(id) })),
  completeness: { ...COMPLETENESS, note: '备份恢复通过(backup-restore-only) 与 完整迁移通过(full-migration) 是两行结论，不许合并' },
  exitCodes: { ...EXIT },
  evidenceChannels: {
    db: 'run-as + sqlite3 读 files/SQLite/jingluo-main.db（需要 debuggable 构建）—— 唯一能支撑硬判据的通道',
    ui: 'uiautomator dump 可见文本 —— 只做 OBS，虚拟化列表下「看不到 ≠ 不存在」',
    backup: `旧版原生自动备份 ${LEGACY_TARGET.backupDir}（.zip + 清单，原子写 .part）—— BK-1/BK-2 用它证明「确实有一份更早的备份」`,
    origin: `旧壳 WebView origin（配置项 ${LEGACY_TARGET.originConfigKey}）→ IDB 目录 token —— OR-1 用它证明旧数据在哪个 origin 下`,
  },
})

// ───────────────────────────── 本机工具探测 ─────────────────────────────

const isFile = (file) => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** 在 <SDK>/build-tools/<version> 里找最新的 aapt2 / apksigner。找不到返回 null（调用方报 not-measured）。 */
const findBuildTool = (sdkRoot, names) => {
  if (!sdkRoot) return null
  const buildTools = path.join(sdkRoot, 'build-tools')
  let versions = []
  try {
    versions = fs.readdirSync(buildTools).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).reverse()
  } catch {
    return null
  }
  for (const version of versions) {
    for (const name of names) {
      const candidate = path.join(buildTools, version, name)
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

/**
 * SDK 根从哪来（顺序固定，**都不写死本机路径**）：
 *   1. `ANDROID_HOME` / `ANDROID_SDK_ROOT` 环境变量；
 *   2. `android/local.properties` 的 `sdk.dir`（构建机上的既有事实，且这份文件不进仓库）；
 *   3. 已解析出的 adb 路径上两级（`<SDK>/platform-tools/adb.exe` → `<SDK>`）。
 */
const resolveSdkRoot = (adbPath) => {
  const fromEnv = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  if (fromEnv) return fromEnv
  try {
    const properties = fs.readFileSync(path.join(ROOT, 'android', 'local.properties'), 'utf8')
    const sdkDir = /^\s*sdk\.dir\s*=\s*(.+)$/m.exec(properties)?.[1]?.trim()
    // local.properties 是 Java properties：`D\:\android-sdk` 里的冒号与反斜杠都是转义写法，先还原
    if (sdkDir) return sdkDir.replace(/\\:/g, ':').replace(/\\\\/g, '\\')
  } catch {
    // 没有 local.properties 就往下走，不猜本机路径
  }
  if (adbPath) {
    const parent = path.dirname(path.dirname(adbPath))
    if (isFile(path.join(parent, 'platform-tools', path.basename(adbPath)))) return parent
  }
  return null
}

const resolveTool = (explicit, envKey, candidates, adbPath) => {
  if (explicit) return isFile(explicit) ? explicit : null
  const fromEnv = process.env[envKey]
  if (fromEnv && isFile(fromEnv)) return fromEnv
  const found = findBuildTool(resolveSdkRoot(adbPath), candidates)
  return found ?? null
}

/**
 * 跑一个「工具」（aapt2 / apksigner）。
 * Windows 上 `apksigner` 是 `apksigner.bat`：Node 18+ 起 `spawnSync` 直接执行 `.bat` 会 `EINVAL`，
 * 必须经 `cmd.exe /c`。路径加引号再拼，避免 SDK 路径里有空格时被拆成两个参数。
 */
const runTool = (exe, args, opts = {}) => {
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(exe)) {
    const line = [exe, ...args].map((part) => `"${part}"`).join(' ')
    return run(line, [], { shell: true, ...opts })
  }
  return run(exe, args, opts)
}

const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

// ───────────────────────────── APK 身份 ─────────────────────────────

/**
 * 读一个 APK 的身份。四个字段缺一不可；任何一个读不到就把 `reason` 写清楚（调用方据此报 not-measured），
 * **绝不**用「大概是这样」补齐。
 */
export const readApkIdentity = (file, tools = {}) => {
  if (!file) return { ok: false, reason: '未提供 APK 路径', path: null }
  if (!isFile(file)) return { ok: false, reason: `APK 不存在：${file}`, path: file }
  const aapt2 = tools.aapt2 ?? resolveTool(null, 'AAPT2', ['aapt2.exe', 'aapt2'], tools.adbPath)
  const apksigner = tools.apksigner ?? resolveTool(null, 'APKSIGNER', ['apksigner.bat', 'apksigner'], tools.adbPath)

  const identity = { ok: false, path: file, size: fs.statSync(file).size, fileSha256: sha256File(file), packageName: null, versionCode: null, versionName: null, certSha256: null, reason: null }

  if (!aapt2) {
    identity.reason = '找不到 aapt2（--aapt2 或 <SDK>/build-tools/*），包名与版本号无法读出'
  } else {
    const dumped = runTool(aapt2, ['dump', 'badging', file], { timeoutMs: 120_000 })
    const line = dumped.out.split(/\r?\n/).find((row) => row.startsWith("package: name=")) ?? ''
    const pkg = /name='([^']+)'/.exec(line)?.[1] ?? null
    const code = /versionCode='([^']+)'/.exec(line)?.[1] ?? null
    const name = /versionName='([^']*)'/.exec(line)?.[1] ?? null
    identity.packageName = pkg
    identity.versionCode = code === null ? null : Number(code)
    identity.versionName = name
    if (!pkg || !code) identity.reason = `aapt2 dump badging 没给出包名/versionCode：${truncate(dumped.out, 200)}`
  }

  if (!apksigner) {
    identity.reason = `${identity.reason ?? ''}${identity.reason ? '；' : ''}找不到 apksigner（--apksigner 或 <SDK>/build-tools/*），签名指纹无法读出`.trim()
  } else {
    const verified = runTool(apksigner, ['verify', '--print-certs', file], { timeoutMs: 120_000 })
    const digest = /SHA-256 digest:\s*([0-9a-f]{64})/i.exec(verified.out)?.[1] ?? null
    identity.certSha256 = digest === null ? null : digest.toLowerCase()
    if (!digest) {
      identity.reason = `${identity.reason ?? ''}${identity.reason ? '；' : ''}apksigner 没给出证书 SHA-256：${truncate(verified.out, 200)}`.trim()
    }
  }

  identity.ok = Boolean(identity.packageName && identity.versionCode && identity.versionName && identity.certSha256)
  if (identity.ok) identity.reason = null
  return identity
}

// ───────────────────────────── 设备侧 ─────────────────────────────

const readAppIdentity = () => {
  try {
    const raw = fs.readFileSync(path.join(ROOT, 'config', 'appIdentity.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return { applicationId: parsed.applicationId ?? null, expectedCertSha256: parsed.expectedCertSha256 ?? null }
  } catch (error) {
    return { applicationId: null, expectedCertSha256: null, error: String(error?.message ?? error) }
  }
}

const shell = (ctx, command, opts = {}) => adbCommand(ctx.adbPath, ctx.serial, ['shell', command], opts)

const deviceInfo = (ctx) => {
  const pkg = ctx.packageName
  const dumped = shell(ctx, `dumpsys package ${pkg}`)
  const text = dumped.out
  return {
    serial: ctx.serial,
    state: ctx.deviceState,
    model: shell(ctx, 'getprop ro.product.model').out.trim() || 'unknown',
    android: shell(ctx, 'getprop ro.build.version.release').out.trim() || 'unknown',
    packageName: pkg,
    versionCode: /versionCode=(\d+)/.exec(text)?.[1] ?? null,
    versionName: /versionName=([^\s]+)/.exec(text)?.[1] ?? null,
    firstInstallTime: /firstInstallTime=([^\r\n]+)/.exec(text)?.[1]?.trim() ?? null,
    lastUpdateTime: /lastUpdateTime=([^\r\n]+)/.exec(text)?.[1]?.trim() ?? null,
    debuggable: /flags=\[[^\]]*DEBUGGABLE[^\]]*\]/.test(text) || /DEBUGGABLE/.test(text),
  }
}

const installApk = (ctx, slot, apkPath) => {
  if (!apkPath) return { status: PHASE_STATUS.NOT_EXECUTED, detail: `--slot ${slot} 未给 APK 路径` }
  if (!isFile(apkPath)) return { status: PHASE_STATUS.NOT_EXECUTED, detail: `APK 不存在：${apkPath}` }
  const result = adbCommand(ctx.adbPath, ctx.serial, ['install', '-r', apkPath], { timeoutMs: 600_000 })
  return {
    status: result.ok ? PHASE_STATUS.PASS : PHASE_STATUS.FAIL,
    detail: truncate(result.out.trim(), 600),
    command: `install -r ${path.basename(apkPath)}`,
  }
}

const launchApp = (ctx) => {
  const stopped = shell(ctx, `am force-stop ${ctx.packageName}`)
  const started = shell(ctx, `monkey -p ${ctx.packageName} -c android.intent.category.LAUNCHER 1`)
  const pid = shell(ctx, `pidof ${ctx.packageName}`).out.trim()
  return {
    status: pid.length > 0 ? PHASE_STATUS.PASS : PHASE_STATUS.NOT_EXECUTED,
    detail: pid.length > 0 ? `pid=${pid}` : `启动后没有 pidof 输出（force-stop 输出 ${truncate(stopped.out, 120)}；monkey 输出 ${truncate(started.out, 200)}）`,
  }
}

const captureUi = (ctx) => {
  const dumped = shell(ctx, 'uiautomator dump /sdcard/drill-ui.xml', { timeoutMs: 120_000 })
  if (!dumped.ok) return { ok: false, raw: '', detail: truncate(dumped.out, 200) }
  const xml = shell(ctx, 'cat /sdcard/drill-ui.xml', { timeoutMs: 60_000 })
  return { ok: xml.ok, raw: xml.out, detail: xml.ok ? '' : truncate(xml.out, 200) }
}

const captureLogcat = (ctx, lines) => {
  const result = adbCommand(ctx.adbPath, ctx.serial, ['logcat', '-d', '-t', String(lines)], { timeoutMs: 120_000 })
  const rows = result.out.split(/\r?\n/).filter((row) => /\[boot\]|migration|migrat|sqlite|SQLite|ENOSPC/i.test(row))
  return { ok: result.ok, rows, detail: result.ok ? '' : truncate(result.out, 200) }
}

const diskFree = (ctx) => shell(ctx, 'df /data', { timeoutMs: 60_000 }).out.trim()

// ───────────────────────────── 数据层（db 通道） ─────────────────────────────

const DB_REL_PATH = 'files/SQLite/jingluo-main.db'

/**
 * 用 `exec-out run-as` 把主库（含 -wal/-shm）拉到本机。失败就如实返回原因。
 *
 * **两个必须校验的点（都来自实测）**：
 *   1. `adb exec-out` 不传递远端退出码，`run-as` 的报错（`run-as: package not debuggable`）
 *      会作为 **stdout 内容**返回且 `status === 0`。不校验就会把这段英文当成库文件读 ——
 *      随后 sqlite3 报 `file is not a database`，很容易被误读成「库坏了」。
 *      所以先 `run-as ls` 探路，再校验 SQLite 魔数（`SQLite format 3\0`）。
 *   2. 校验失败一律返回 `ok:false` + 原因，绝不返回半份数据。
 */
const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'binary')

const pullDatabase = (ctx, outDir) => {
  const target = path.join(outDir, 'jingluo-main.db')
  const probeListing = shell(ctx, `run-as ${ctx.packageName} ls -l files/SQLite`, { timeoutMs: 60_000 })
  const listingText = probeListing.out.trim()
  if (/run-as:/i.test(listingText) || /not debuggable/i.test(listingText)) {
    return { ok: false, reason: `run-as 不可用（发布包不 debuggable 时的预期结果）：${truncate(listingText, 200)}` }
  }
  if (!probeListing.ok) {
    return { ok: false, reason: `run-as ls files/SQLite 失败：${truncate(listingText, 200)}` }
  }
  if (!/jingluo-main\.db/.test(listingText)) {
    return { ok: false, reason: `设备上没有 ${DB_REL_PATH}（files/SQLite 列表：${truncate(listingText, 200)}）` }
  }

  const main = runBuffer(ctx.adbPath, ['-s', ctx.serial, 'exec-out', `run-as ${ctx.packageName} cat ${DB_REL_PATH}`], { timeoutMs: 300_000 })
  const head = main.buffer.subarray(0, SQLITE_MAGIC.length)
  if (!main.ok || main.buffer.length < 100 || !head.equals(SQLITE_MAGIC)) {
    return { ok: false, reason: `拉回来的主库不是 SQLite 文件（前 ${SQLITE_MAGIC.length} 字节对不上魔数）：${truncate(main.buffer.subarray(0, 64).toString('utf8'), 120)}` }
  }
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(target, main.buffer)
  for (const suffix of ['-wal', '-shm']) {
    if (!listingText.includes(`jingluo-main.db${suffix}`)) continue
    const extra = runBuffer(ctx.adbPath, ['-s', ctx.serial, 'exec-out', `run-as ${ctx.packageName} cat ${DB_REL_PATH}${suffix}`], { timeoutMs: 300_000 })
    if (extra.ok && extra.buffer.length > 0) fs.writeFileSync(`${target}${suffix}`, extra.buffer)
  }
  return { ok: true, path: target }
}

/** 用本机 sqlite3 查库。`-json` 不可用时退化为解析不了的错误 —— 不猜、不「尽力而为」。 */
const querySqlite = (sqlitePath, dbPath, sql) => {
  const result = run(sqlitePath, ['-json', dbPath, sql], { timeoutMs: 120_000 })
  if (!result.ok) return { ok: false, reason: `sqlite3 查询失败：${truncate(result.out, 300)}` }
  const text = result.out.trim()
  if (text.length === 0) return { ok: true, rows: [] }
  try {
    return { ok: true, rows: JSON.parse(text) }
  } catch (error) {
    return { ok: false, reason: `sqlite3 输出不是 JSON（可能是老版本 sqlite3 不支持 -json）：${truncate(text, 200)}` }
  }
}

const readDatabase = (ctx, outDir) => {
  const sqlite = ctx.sqlitePath
  if (!sqlite) return { available: false, reason: '本机没有 sqlite3（--sqlite 或 PATH），数据层硬判据无法执行' }
  const pulled = pullDatabase(ctx, outDir)
  if (!pulled.ok) return { available: false, reason: pulled.reason }

  const sessions = querySqlite(sqlite, pulled.path, 'SELECT id, title, branch_of_session_id FROM sessions')
  if (!sessions.ok) return { available: false, reason: sessions.reason }
  const messages = querySqlite(sqlite, pulled.path, 'SELECT session_id, id, role, content FROM messages')
  if (!messages.ok) return { available: false, reason: messages.reason }
  const fileObjects = querySqlite(sqlite, pulled.path, 'SELECT attachment_id, sha256, byte_length, storage_path FROM file_objects')
  if (!fileObjects.ok) return { available: false, reason: fileObjects.reason }

  // `created_at` 单独查一次、**失败只降级不致命**：BK-1 要拿它和备份时点比先后，
  // 但「读不到时间戳」不该把 DB-1..DB-6 一起拖成不可用（那是把一条判据的缺口放大成整轮不可测）。
  const createdAtRows = querySqlite(sqlite, pulled.path, 'SELECT id, session_id, created_at FROM messages')
  const createdAtOf = (() => {
    if (!createdAtRows.ok) return new Map()
    const map = new Map()
    for (const row of createdAtRows.rows) map.set(`${row.session_id}\u0000${row.id}`, Number(row.created_at))
    return map
  })()

  return {
    available: true,
    path: pulled.path,
    createdAtAvailable: createdAtRows.ok,
    sessions: sessions.rows.map((row) => ({ id: row.id, title: row.title, branchOfSessionId: row.branch_of_session_id ?? null })),
    messages: messages.rows.map((row) => ({
      sessionId: row.session_id,
      id: row.id,
      role: row.role,
      content: row.content ?? null,
      createdAt: createdAtOf.has(`${row.session_id}\u0000${row.id}`) ? createdAtOf.get(`${row.session_id}\u0000${row.id}`) : null,
    })),
    fileObjects: fileObjects.rows.map((row) => ({ attachmentId: row.attachment_id, sha256: row.sha256, byteLength: row.byte_length, storagePath: row.storage_path ?? null })),
  }
}

/**
 * 在设备上找到并校验一个内容寻址原件：先按 `storage_path` 直读，再按 `objects/<scope>/<xx>/<sha>` 兜底搜索；
 * 拉回本机后**重算 sha256**（只信字节，不信文件名）。
 */
const verifyObject = (ctx, sha) => {
  const hex = String(sha).toLowerCase()
  const candidates = []
  const found = shell(ctx, `run-as ${ctx.packageName} sh -c 'ls files/objects/*/${hex.slice(0, 2)}/${hex} 2>/dev/null'`, { timeoutMs: 60_000 })
  for (const row of found.out.split(/\r?\n/)) {
    const trimmed = row.trim()
    if (trimmed.length > 0) candidates.push(trimmed)
  }
  if (candidates.length === 0) {
    const fallback = shell(ctx, `run-as ${ctx.packageName} sh -c 'find files/objects -name ${hex} 2>/dev/null'`, { timeoutMs: 120_000 })
    for (const row of fallback.out.split(/\r?\n/)) {
      const trimmed = row.trim()
      if (trimmed.length > 0) candidates.push(trimmed)
    }
  }
  if (candidates.length === 0) return null
  const pulled = runBuffer(ctx.adbPath, ['-s', ctx.serial, 'exec-out', `run-as ${ctx.packageName} cat '${candidates[0]}'`], { timeoutMs: 300_000 })
  if (!pulled.ok) return { actualSha256: null, note: `拉取原件失败：${truncate(pulled.out, 160)}`, path: candidates[0] }
  const actual = createHash('sha256').update(pulled.buffer).digest('hex')
  return { actualSha256: actual, note: actual === hex ? 'ok' : 'hash-mismatch', path: candidates[0], byteLength: pulled.buffer.length }
}

/** 标记状态：SecureStore 的 prefs 里只看键在不在（值本身是 Keystore 加密的，不解密、不假装读到明文）。 */
const readMarkers = (ctx) => {
  const prefs = shell(ctx, `run-as ${ctx.packageName} sh -c 'cat shared_prefs/SecureStore.xml 2>/dev/null'`, { timeoutMs: 60_000 })
  // `run-as` 的报错会混在输出里（见 pullDatabase 的注释）：看到它就只能说「读不到」，不能说「没有标记」
  if (/run-as:/i.test(prefs.out) || !prefs.ok || prefs.out.trim().length === 0) {
    return { freshInstall: 'unreadable', migration: 'unreadable', detail: '读不到 shared_prefs/SecureStore.xml（发布包不可 run-as 或该文件不存在）' }
  }
  const text = prefs.out
  const fresh = /jingluo\.first-run\.fresh-install\.v1/.test(text) ? 'present' : 'absent'
  const migration = /jingluo\.legacy-migration\.marker\.v1/.test(text) ? 'present' : 'absent'
  return { freshInstall: fresh, migration, detail: '按 SecureStore prefs 里的键名判断（不解密值）' }
}

/** 旧库目录探测（负控用）。只用 run-as 列目录，不新建任何东西。 */
const probeLegacyDir = (ctx, { targetDir, expectedDir }) => {
  if (!targetDir) return { state: 'unknown', reason: 'dir-missing', mayWriteFreshInstall: false }
  const listed = shell(ctx, `run-as ${ctx.packageName} ls -a '${targetDir}'`, { timeoutMs: 60_000 })
  if (!listed.ok || /run-as:|not debuggable/i.test(listed.out)) {
    return classifyLegacyProbe({ targetDir, expectedDir, error: truncate(listed.out, 160) })
  }
  const entries = listed.out.split(/\r?\n/).map((row) => row.trim()).filter((row) => row.length > 0)
  const idbPresent = entries.some((entry) => /^IndexedDB$|\.leveldb$/i.test(entry))
  const mainDb = shell(ctx, `run-as ${ctx.packageName} ls ${DB_REL_PATH}`, { timeoutMs: 60_000 })
  const mainDbPresent = mainDb.ok && !/No such file/i.test(mainDb.out)
  return classifyLegacyProbe({ targetDir, expectedDir, listed: true, idbPresent, idbReadable: idbPresent ? true : undefined, mainDbPresent })
}

/**
 * 读旧版**原生自动备份**（`files/backups`）：挑最新一组 `b-<ms>.zip` + `b-<ms>.manifest.json`。
 *
 * 为什么要读它：DB-7 说「备份之后新增的数据还在」，前提是**确实有一份更早的备份**。
 * 没有备份 → 那批数据无论怎么丢都跟「只恢复备份」无关，DB-7 的失败也会被误读成别的原因。
 *
 * 读数只有三样，且都不许编：
 *   · `mtimeMs`：`stat -c %Y` 的秒级时间 ×1000（不假装毫秒精度）；
 *   · `manifestSha256`：清单里声明的 sha256（清单被加密/形状不符 → 只记原因，不猜）；
 *   · `zipSha256`：把 zip 拉回来**现算**的 sha256（BK-2 用它和清单对）。
 *
 * 任何一步失败都返回 `available:false` + 原因 —— 「读不到备份」就是「不知道备份时点」，
 * 绝不当成「没有备份」，也绝不当成「备份早于数据」。
 */
const readBackups = (ctx) => {
  const dir = LEGACY_TARGET.backupDir
  const listing = shell(ctx, `run-as ${ctx.packageName} sh -c 'ls -1 ${dir} 2>/dev/null'`, { timeoutMs: 60_000 })
  if (/run-as:|not debuggable/i.test(listing.out)) return { available: false, reason: `run-as 不可用：${truncate(listing.out, 200)}` }
  if (!listing.ok) return { available: false, reason: `列 ${dir} 失败：${truncate(listing.out, 200)}` }
  const entries = listing.out.split(/\r?\n/).map((row) => row.trim()).filter((row) => row.length > 0)
  const zips = entries.filter((entry) => /^b-\d+\.zip$/.test(entry)).sort()
  if (zips.length === 0) return { available: false, reason: `${dir} 下没有 b-<ms>.zip（目录里 ${entries.length} 个条目；半截 .part 不算备份）` }

  const zipName = zips[zips.length - 1]
  const base = zipName.replace(/\.zip$/, '')
  const manifestName = `${base}${LEGACY_TARGET.backupManifestSuffix}`
  const stat = shell(ctx, `run-as ${ctx.packageName} sh -c 'stat -c %Y ${dir}/${zipName} 2>/dev/null'`, { timeoutMs: 60_000 })
  const seconds = /^\d+$/.test(stat.out.trim()) ? Number(stat.out.trim()) : null

  let manifestSha256 = null
  let manifestReason = null
  const manifestRaw = shell(ctx, `run-as ${ctx.packageName} sh -c 'cat ${dir}/${manifestName} 2>/dev/null'`, { timeoutMs: 60_000 })
  const manifestText = manifestRaw.out.trim()
  if (manifestText.length === 0) {
    manifestReason = `清单 ${manifestName} 读不到（空 / 不存在）`
  } else {
    try {
      const parsed = JSON.parse(manifestText)
      manifestSha256 = parsed.sha256 ?? parsed.zipSha256 ?? parsed.archive?.sha256 ?? parsed.backup?.sha256 ?? null
      if (typeof manifestSha256 !== 'string') {
        manifestSha256 = null
        manifestReason = '清单里没有 sha256 字段（形状与预期不同）'
      }
    } catch {
      manifestReason = '清单不是 JSON 明文（可能已被加密容器包住）—— 不解密、不猜'
    }
  }

  const pulled = runBuffer(ctx.adbPath, ['-s', ctx.serial, 'exec-out', `run-as ${ctx.packageName} cat ${dir}/${zipName}`], { timeoutMs: 300_000 })
  const zipSha256 = pulled.ok && pulled.buffer.length > 0 ? createHash('sha256').update(pulled.buffer).digest('hex') : null

  return {
    available: true,
    dir,
    zipName,
    manifestName,
    mtimeMs: seconds === null ? null : seconds * 1000,
    mtimeSeconds: seconds,
    manifestSha256,
    manifestReason,
    zipSha256,
    zipBytes: pulled.ok ? pulled.buffer.length : null,
  }
}

/**
 * 列旧壳 WebView 数据目录的几种已知布局，把条目并起来（OR-1 用它找 `<token>.indexeddb*`）。
 *
 * 只要有**一个**布局能列出来，就算「读到了」，空目录也如实报空 —— 那才是「这个 origin 下没有库」
 * 这个结论；而全部布局都列不出来时只能说「读不到」，不许说「没有」。
 */
const readOriginDirs = (ctx) => {
  const collected = []
  const errors = []
  let anyListed = false
  for (const layout of LEGACY_IDB_DIR_LAYOUTS) {
    const listed = shell(ctx, `run-as ${ctx.packageName} sh -c 'ls -1 ${layout} 2>/dev/null'`, { timeoutMs: 60_000 })
    if (/run-as:|not debuggable/i.test(listed.out)) {
      errors.push(`${layout}: run-as 不可用`)
      continue
    }
    if (!listed.ok) {
      errors.push(`${layout}: ${truncate(listed.out, 120)}`)
      continue
    }
    anyListed = true
    const rows = listed.out.split(/\r?\n/).map((row) => row.trim()).filter((row) => row.length > 0)
    if (rows.length > 0) collected.push({ dir: layout, entries: rows })
  }
  if (!anyListed) return { available: false, reason: `一个布局都没列出来：${truncate(errors.join(' | '), 240)}` }
  return {
    available: true,
    dir: collected.map((item) => item.dir).join(' + ') || LEGACY_IDB_DIR_LAYOUTS.join(' / '),
    entries: collected.flatMap((item) => item.entries),
  }
}

// ───────────────────────────── 上下文 ─────────────────────────────
const makeContext = (options, outDir) => {
  const identity = readAppIdentity()
  const adbProbe = options.adb ? { path: options.adb, source: '--adb' } : resolveAdb()
  const serial = options.serial ?? process.env.ANDROID_SERIAL ?? 'fc987824'
  const state = adbProbe.path ? deviceState(adbProbe.path, serial) : { ok: false, state: 'no-adb', raw: 'resolveAdb() 返回 null' }
  return {
    adbPath: adbProbe.path,
    adbSource: adbProbe.source,
    serial,
    deviceState: state.state,
    deviceOk: Boolean(adbProbe.path) && state.ok,
    packageName: options.package ?? identity.applicationId,
    expectedCertSha256: identity.expectedCertSha256,
    identityError: identity.error ?? null,
    sqlitePath: options.sqlite ?? findOnPath('sqlite3'),
    aapt2: options.aapt2 ?? resolveTool(null, 'AAPT2', ['aapt2.exe', 'aapt2'], adbProbe.path),
    apksigner: options.apksigner ?? resolveTool(null, 'APKSIGNER', ['apksigner.bat', 'apksigner'], adbProbe.path),
    outDir,
  }
}

const findOnPath = (name) => {
  const probe = run(process.platform === 'win32' ? 'where' : 'which', [name], { timeoutMs: 20_000 })
  if (!probe.ok) return null
  const first = probe.out.split(/\r?\n/).map((row) => row.trim()).find((row) => row.length > 0)
  return first ?? null
}

const defaultOutDir = () => {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return path.join(os.tmpdir(), 'jingluo-upgrade-drill', stamp)
}

// ───────────────────────────── 台账（drill.json） ─────────────────────────────

const LEDGER_FILE = 'drill.json'

const readLedger = (outDir) => {
  const file = path.join(outDir, LEDGER_FILE)
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { tool: buildPlan().tool, createdAt: new Date().toISOString(), phases: [], checks: [], apks: {}, baseline: null, notes: [] }
  }
}

const writeLedger = (outDir, ledger) => writeJson(path.join(outDir, LEDGER_FILE), ledger)

const appendPhase = (ledger, entry) => {
  ledger.phases = [...(ledger.phases ?? []), { at: new Date().toISOString(), ...entry }]
  return ledger
}

// ───────────────────────────── 人读摘要 ─────────────────────────────

const statusMark = {
  [CHECK_STATUS.PASS]: 'PASS',
  [CHECK_STATUS.FAIL]: 'FAIL',
  [CHECK_STATUS.NOT_MEASURED]: 'NOT_MEASURED',
  [PHASE_STATUS.NOT_EXECUTED]: 'NOT_EXECUTED',
  [PHASE_STATUS.HUMAN_REQUIRED]: 'HUMAN_REQUIRED',
}

export const renderSummary = (ledger) => {
  const lines = []
  lines.push(`台账累计结论：${(ledger.verdict ?? 'not-measured').toUpperCase()}（${ledger.caseId ?? '未指定用例'}；含本目录里此前各阶段的判据）`)
  const completeness = ledger.completeness ?? classifyCompleteness(ledger.checks ?? [])
  lines.push(`迁移完整性：${completeness.completeness} —— ${completeness.detail ?? completeness.reason ?? ''}`)
  if (completeness.completeness === COMPLETENESS.BACKUP_ONLY) {
    lines.push('  ⚠ 这只算「备份恢复通过」：备份时点之前的数据都在，但「最后一次备份之后新增」的不在。不得对外声称「完整迁移通过」。')
  }
  if (ledger.device) lines.push(`设备：${ledger.device.serial}（${ledger.device.state}）${ledger.device.model ?? ''} Android ${ledger.device.android ?? '?'}  包：${ledger.device.packageName ?? '?'} vc=${ledger.device.versionCode ?? '?'}`)
  if (ledger.apks?.old || ledger.apks?.candidate) {
    for (const slot of ['old', 'via', 'candidate']) {
      const apk = ledger.apks?.[slot]
      if (!apk) continue
      lines.push(`  ${slot.padEnd(9)} ${apk.path ?? '-'}  pkg=${apk.packageName ?? '?'} vc=${apk.versionCode ?? '?'} vn=${apk.versionName ?? '?'} cert=${(apk.certSha256 ?? '?').slice(0, 16)}…`)
    }
  }
  lines.push('')
  lines.push('判据：')
  for (const check of ledger.checks ?? []) {
    const mark = statusMark[check.status] ?? check.status
    lines.push(`  [${mark.padEnd(12)}] ${check.id.padEnd(10)} ${check.title ?? ''}`)
    if (check.status !== CHECK_STATUS.PASS) {
      lines.push(`      期望：${truncate(asJson(check.expected), 240)}`)
      lines.push(`      实际：${truncate(asJson(check.actual), 240)}`)
      if (check.detail) lines.push(`      说明：${truncate(check.detail, 300)}`)
    }
  }
  const stages = ledger.phases ?? []
  if (stages.length > 0) {
    lines.push('')
    lines.push('阶段：')
    for (const stage of stages) lines.push(`  [${(statusMark[stage.status] ?? stage.status).padEnd(14)}] ${stage.phase}${stage.slot ? `(${stage.slot})` : ''}  ${truncate(stage.detail ?? '', 240)}`)
  }
  if ((ledger.notes ?? []).length > 0) {
    lines.push('')
    lines.push('备注：')
    for (const note of ledger.notes) lines.push(`  · ${note}`)
  }
  lines.push('')
  lines.push(`证据文件：${path.join(ledger.outDir ?? '', LEDGER_FILE)}`)
  return lines.join('\n')
}

// ───────────────────────────── 命令实现 ─────────────────────────────

const emit = (options, payload, summary) => {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    if (summary) process.stderr.write(`${summary}\n`)
  } else {
    if (summary) process.stdout.write(`${summary}\n`)
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  }
}

/** 修剪观测里不该进台账的内容（UI dump / logcat 只留摘要），避免把用户正文写进证据文件。 */
const trimObservation = (observed) => ({
  ...observed,
  ui: observed.ui ? { ok: observed.ui.ok, length: (observed.ui.raw ?? '').length, detail: observed.ui.detail } : undefined,
  logcat: observed.logcat ? { ok: observed.logcat.ok, rows: (observed.logcat.rows ?? []).length } : undefined,
})

const cmdPlan = (options) => {
  const plan = buildPlan()
  const summary = [
    '四条正式用例（详情见 docs/UPGRADE-DRILL.md）：',
    ...plan.cases.map((item) => `  · ${item.id.padEnd(15)} ${item.title}`),
    `补充用例：${plan.supplementalCases.map((item) => item.id).join(' / ')}`,
    '',
    `迁移中断的强杀点：${plan.interruptPoints.map((point) => point.id).join(' / ')}`,
    `判据 ${plan.checks.length} 条（hard ${plan.checks.filter((check) => check.kind === 'hard').length} / obs ${plan.checks.filter((check) => check.kind === 'obs').length}）`,
    `固定数据集（fixture）：${plan.fixtures.map((item) => item.id).join(' / ')}`,
    `完整性结论：${Object.values(COMPLETENESS).join(' / ')}（备份恢复通过 ≠ 完整迁移通过）`,
    `退出码：0 全通过 / 1 有失败 / 2 用法错误 / 3 有量不到或需人工`,
  ].join('\n')
  emit(options, plan, summary)
  return EXIT.OK
}

const cmdIdentity = (options, ctx, ledger) => {
  const oldApk = readApkIdentity(options['old-apk'], { aapt2: ctx.aapt2, apksigner: ctx.apksigner })
  const viaApk = options['via-apk'] ? readApkIdentity(options['via-apk'], { aapt2: ctx.aapt2, apksigner: ctx.apksigner }) : null
  const candidateApk = options.apk ? readApkIdentity(options.apk, { aapt2: ctx.aapt2, apksigner: ctx.apksigner }) : null

  ledger.apks = { old: oldApk, ...(viaApk ? { via: viaApk } : {}), candidate: candidateApk }
  const observed = { apks: ledger.apks, expectedCertSha256: ctx.expectedCertSha256 }
  const expectations = {}
  const checks = evaluate(expectations, observed).filter((check) => ['ID-1', 'ID-2', 'ID-3', 'ID-4', 'ID-5'].includes(check.id))
  ledger.checks = [...(ledger.checks ?? []).filter((check) => !['ID-1', 'ID-2', 'ID-3', 'ID-4', 'ID-5'].includes(check.id)), ...checks]
  appendPhase(ledger, {
    phase: 'identity',
    status: checks.some((check) => check.status === CHECK_STATUS.FAIL)
      ? PHASE_STATUS.FAIL
      : checks.some((check) => check.status === CHECK_STATUS.NOT_MEASURED) || checks.length === 0
        ? PHASE_STATUS.NOT_EXECUTED
        : PHASE_STATUS.PASS,
    detail: checks.map((check) => `${check.id}:${check.status}`).join(' '),
  })
  return checks
}

const cmdInstall = (options, ctx, ledger) => {
  const slot = options.slot
  const apk = slot === 'old' ? options['old-apk'] : slot === 'via' ? options['via-apk'] : options.apk
  const before = ctx.deviceOk ? deviceInfo(ctx) : null
  if (!before) {
    appendPhase(ledger, { phase: 'install', slot: slot ?? '?', status: PHASE_STATUS.NOT_EXECUTED, detail: `设备 ${ctx.serial} 不在线（state=${ctx.deviceState}）` })
    return { status: PHASE_STATUS.NOT_EXECUTED }
  }
  const result = installApk(ctx, slot, apk)
  const after = deviceInfo(ctx)
  ledger.installBaseline = ledger.installBaseline ?? { firstInstallTime: before.firstInstallTime, versionCode: before.versionCode, versionName: before.versionName }
  ledger.device = after
  appendPhase(ledger, {
    phase: 'install',
    slot: slot ?? '?',
    status: result.status,
    detail: `${result.command ?? ''} → ${result.detail ?? ''}；firstInstallTime ${before.firstInstallTime ?? '?'} → ${after.firstInstallTime ?? '?'}；vc ${before.versionCode ?? '?'} → ${after.versionCode ?? '?'}`,
  })
  return result
}

const cmdUninstall = (options, ctx, ledger) => {
  if (!options['i-know-this-clears-app-data']) {
    appendPhase(ledger, { phase: 'uninstall', status: PHASE_STATUS.NOT_EXECUTED, detail: '拒绝执行：卸载会清掉设备上的全部会话数据，必须显式给 --i-know-this-clears-app-data' })
    return { status: PHASE_STATUS.NOT_EXECUTED }
  }
  const result = adbCommand(ctx.adbPath, ctx.serial, ['uninstall', ctx.packageName], { timeoutMs: 180_000 })
  appendPhase(ledger, { phase: 'uninstall', status: result.ok ? PHASE_STATUS.PASS : PHASE_STATUS.FAIL, detail: truncate(result.out, 300) })
  return { status: result.ok ? PHASE_STATUS.PASS : PHASE_STATUS.FAIL }
}

const cmdLaunch = (options, ctx, ledger) => {
  if (!ctx.deviceOk) {
    appendPhase(ledger, { phase: 'launch', status: PHASE_STATUS.NOT_EXECUTED, detail: `设备 ${ctx.serial} 不在线（state=${ctx.deviceState}）` })
    return { status: PHASE_STATUS.NOT_EXECUTED }
  }
  const result = launchApp(ctx)
  ledger.device = deviceInfo(ctx)
  appendPhase(ledger, { phase: 'launch', status: result.status, detail: result.detail })
  return result
}

const cmdSnapshot = (options, ctx, ledger) => {
  const label = options.label ?? 'before'
  if (!ctx.deviceOk) {
    ledger.baseline = { available: false, reason: `设备不在线（state=${ctx.deviceState}）`, label }
    appendPhase(ledger, { phase: 'snapshot', status: PHASE_STATUS.NOT_EXECUTED, detail: ledger.baseline.reason })
    return ledger.baseline
  }
  const db = readDatabase(ctx, ctx.outDir)
  ledger.baseline = { ...db, label, at: new Date().toISOString() }
  appendPhase(ledger, {
    phase: 'snapshot',
    status: db.available ? PHASE_STATUS.PASS : PHASE_STATUS.NOT_EXECUTED,
    detail: db.available ? `${label}：${db.sessions.length} 会话 / ${db.messages.length} 消息 / ${db.fileObjects.length} 附件行` : db.reason,
  })
  return ledger.baseline
}

const cmdSeed = (options, ctx, ledger) => {
  const pkg = ctx.packageName ?? '<package>'
  const fixtureId = options.fixture
  const fixtureSteps = fixtureId ? fixtureSeedScript(fixtureId) : []
  const steps = [
    ...(fixtureSteps.length > 0 ? fixtureSteps : []),
    '',
    '【人工点】以下步骤必须有人在设备上点，脚本不会代替（点错了会把「没数据」记成「数据丢了」）：',
    '  1. 【人工点】打开应用，新建 3 个会话，标题分别记为 S1 / S2 / S3；',
    '  2. 【人工点】在 S1 里发一条**只有你能复现的原文**（建议带时间戳与随机串），把全文抄下来，作为 --expect-message 的值；',
    '  3. 【人工点】在 S1 里对某条消息「创建分支」，新会话标题记为 S1-B；',
    '  4. 【人工点】在 S2 里发一条带**图片**的消息；在 S3 里发一条带**文件**的消息；',
    '  5. 【人工点】记录两个附件的 sha256（应用内「附件详情」若没有显示，就在升级后用 --expect-attachment-sha256 核对）：',
    `     adb -s ${ctx.serial} exec-out run-as ${pkg} sh -c 'ls -l files/objects/*/*/*' 2>/dev/null | head`,
    '  6. 播种完成后先跑：',
    `     node scripts/drill-android-upgrade.mjs snapshot --label before --serial ${ctx.serial}`,
    '     —— 它会给出会话/消息/附件行的真实读数，作为升级后的 DB-6 基线。',
    '',
    '播种阶段的机器判据：DB-2（会话数量）、DB-3（消息原文次数）、DB-4（分支指向）、DB-5（附件 sha256）。',
    '任何一条现在读不到，升级后也不许声称「保住了」。',
    '',
    '「备份之后新增」这条纪律（用例 1 的全部意义所在）：',
    '  先在旧版里建会话 → **等一次原生自动备份真的落盘**（files/backups 下有 b-<ms>.zip + 清单，',
    '  抄下 mtimeMs）→ 再新增 1 条消息 + 1 个附件 → 然后才覆盖装候选版。',
    '  顺序一颠倒，新增的数据会被包进备份里，DB-7 就再也分不出「完整迁移」与「只恢复旧备份」。',
  ]
  appendPhase(ledger, {
    phase: 'seed',
    status: PHASE_STATUS.HUMAN_REQUIRED,
    detail: fixtureId ? `需要人工按 fixture ${fixtureId} 播种（本脚本不模拟点击结果）` : '需要人工在设备上创建已知内容（本脚本不模拟点击结果）',
  })
  return steps
}

const cmdVerify = (options, ctx, ledger) => {
  const expectations = collectExpectations(options, ledger)
  const observed = { apks: ledger.apks ?? {}, expectedCertSha256: ctx.expectedCertSha256 }

  if (ctx.deviceOk) {
    const device = deviceInfo(ctx)
    ledger.device = device
    observed.device = device
    if (ledger.installBaseline?.firstInstallTime !== undefined) expectations.firstInstallTime = ledger.installBaseline.firstInstallTime
    if (options.apk) {
      const apkIdentity = ledger.apks?.candidate ?? readApkIdentity(options.apk, { aapt2: ctx.aapt2, apksigner: ctx.apksigner })
      ledger.apks = { ...(ledger.apks ?? {}), candidate: apkIdentity }
      observed.apks = ledger.apks
      if (apkIdentity?.versionCode) expectations.versionCode = apkIdentity.versionCode
    }

    const channel = options.channel ?? 'auto'
    const db = channel === 'ui' ? { available: false, reason: '按 --channel ui 跳过主库读取（UI 通道只给 OBS）' } : readDatabase(ctx, ctx.outDir)
    observed.db = db
    if (db.available) {
      observed.objects = {}
      for (const sha of expectations.attachments ?? []) {
        const object = verifyObject(ctx, sha)
        if (object) observed.objects[String(sha).toLowerCase()] = object
      }
      observed.markers = readMarkers(ctx)
    } else {
      observed.markers = readMarkers(ctx)
    }

    if (expectations.backup) observed.backup = readBackups(ctx)
    if (expectations.origin) observed.origin = readOriginDirs(ctx)

    if (options['observe-disk']) {
      const df = diskFree(ctx)
      ledger.checks = [...(ledger.checks ?? []), { id: 'DK-1', title: CHECK_TITLE['DK-1'], kind: 'obs', status: CHECK_STATUS.PASS, expected: '记录 /data 可用空间', actual: truncate(df, 200), detail: 'OBS：磁盘不足用例的前置证据' }]
    }
    const logcatLines = options['capture-logcat'] ? Number(options['capture-logcat']) : 0
    if (logcatLines > 0) {
      const logcat = captureLogcat(ctx, logcatLines)
      ledger.checks = [...(ledger.checks ?? []), { id: 'LG-1', title: CHECK_TITLE['LG-1'], kind: 'obs', status: logcat.ok ? CHECK_STATUS.PASS : CHECK_STATUS.NOT_MEASURED, expected: `最近 ${logcatLines} 行里的 [boot]/migration 关键字`, actual: `${logcat.rows.length} 行`, detail: truncate(logcat.rows.slice(0, 8).join('\n'), 600) }]
    }
    const ui = captureUi(ctx)
    if (ui.ok) {
      const visibleSessions = (ui.raw.match(/resource-id="[^"]*(session|conversation)/gi) ?? []).length
      ledger.checks = [...(ledger.checks ?? []), { id: 'UI-1', title: CHECK_TITLE['UI-1'], kind: 'obs', status: CHECK_STATUS.PASS, expected: '可见会话行数（只作 OBS）', actual: visibleSessions, detail: '虚拟化列表：可见数 ≠ 总数，不能当 DB-2 的代用品' }]
      for (const text of options['expect-ui-text'] ?? []) {
        const seen = ui.raw.includes(text)
        ledger.checks = [...(ledger.checks ?? []), { id: `UI-2:${truncate(text, 20)}`, title: CHECK_TITLE['UI-2'], kind: 'obs', status: seen ? CHECK_STATUS.PASS : CHECK_STATUS.NOT_MEASURED, expected: `界面出现「${truncate(text, 40)}」`, actual: seen ? '出现' : '未出现', detail: seen ? 'OBS' : 'OBS：可见文本里没有，可能是滚出了视口' }]
      }
    }

    if (options.restart) {
      observed.beforeRestart = db.available ? db : null
      const stopped = shell(ctx, `am force-stop ${ctx.packageName}`)
      const relaunched = launchApp(ctx)
      const after = readDatabase(ctx, path.join(ctx.outDir, 'after-restart'))
      observed.afterRestart = after
      appendPhase(ledger, {
        phase: 'restart',
        status: relaunched.status === PHASE_STATUS.PASS && after.available ? PHASE_STATUS.PASS : PHASE_STATUS.NOT_EXECUTED,
        detail: `force-stop：${truncate(stopped.out, 120)}；重启：${truncate(relaunched.detail, 160)}；重启后主库：${after.available ? '可读' : truncate(after.reason, 160)}`,
      })
    }
  } else {
    observed.db = { available: false, reason: `设备 ${ctx.serial} 不在线（state=${ctx.deviceState}）` }
    appendPhase(ledger, { phase: 'verify', status: PHASE_STATUS.NOT_EXECUTED, detail: observed.db.reason })
  }

  const checks = evaluate(expectations, observed)
  ledger.expectations = expectations
  ledger.checks = [...(ledger.checks ?? []).filter((check) => !checks.some((fresh) => fresh.id === check.id)), ...checks]
  ledger.observation = trimObservation(observed)
  appendPhase(ledger, { phase: 'verify', status: checks.some((check) => check.status === CHECK_STATUS.FAIL) ? PHASE_STATUS.FAIL : checks.some((check) => check.status === CHECK_STATUS.NOT_MEASURED) ? PHASE_STATUS.NOT_EXECUTED : PHASE_STATUS.PASS, detail: checks.map((check) => `${check.id}:${check.status}`).join(' ') })
  return checks
}

const cmdProbe = (options, ctx, ledger) => {
  const expectedDir = options['expected-dir'] ?? `app_webview/Default/IndexedDB`
  const targetDir = options['data-dir'] ?? expectedDir
  const negative = options.negative === true
  const effectiveTarget = negative ? `${targetDir}.neg-control` : targetDir
  let verdict
  if (!ctx.deviceOk) {
    verdict = { state: 'unknown', reason: `设备不在线（state=${ctx.deviceState}）`, mayWriteFreshInstall: false }
  } else {
    verdict = probeLegacyDir(ctx, { targetDir: effectiveTarget, expectedDir })
  }
  ledger.negativeControl = verdict
  const checks = evaluate({ negativeControl: true }, { negativeControl: verdict })
  ledger.checks = [...(ledger.checks ?? []).filter((check) => check.id !== 'NEG-1'), ...checks]
  appendPhase(ledger, { phase: 'probe', status: checks[0]?.status === CHECK_STATUS.PASS ? PHASE_STATUS.PASS : PHASE_STATUS.NOT_EXECUTED, detail: `${effectiveTarget} → ${verdict.state}（${verdict.reason}）` })
  return { verdict, checks }
}

/**
 * `origin` 命令：核对「旧壳 origin 对应的 IndexedDB 目录」是否存在（OR-1）。
 *
 * origin 的值来自配置（`--expect-origin` / 环境变量 / `config/appIdentity.json` 的
 * `legacyWebviewOrigin`），本脚本不含任何具体地址字面量。
 */
const cmdOrigin = (options, ctx, ledger) => {
  const expectedOrigin = originFromSources(options)
  const token = originToWebviewToken(expectedOrigin)
  const observed = { origin: ctx.deviceOk ? readOriginDirs(ctx) : { available: false, reason: `设备 ${ctx.serial} 不在线（state=${ctx.deviceState}）` } }
  const checks = evaluate({ origin: { expectedOrigin } }, observed)
  ledger.origin = { expectedOrigin, token, observation: observed.origin }
  ledger.checks = [...(ledger.checks ?? []).filter((check) => check.id !== 'OR-1'), ...checks]
  appendPhase(ledger, {
    phase: 'origin',
    status: checks[0]?.status === CHECK_STATUS.PASS ? PHASE_STATUS.PASS : checks[0]?.status === CHECK_STATUS.FAIL ? PHASE_STATUS.FAIL : PHASE_STATUS.NOT_EXECUTED,
    detail: `origin（配置值）→ token ${token ?? '不可解析'}；${observed.origin.available ? `${(observed.origin.entries ?? []).length} 个条目` : truncate(observed.origin.reason, 160)}`,
  })
  return checks
}

/**
 * 把命令行选项 + fixture 期望合成 `expectations`。
 *
 * 顺序固定：**先 fixture，再显式选项覆盖**。这样 `--fixture vc50-post-backup` 一条就能跑完整用例，
 * 而临时想多看/少看一条判据时用 `--expect-*` 覆盖它，不需要改 fixture（更不需要改脚本）。
 */
const collectExpectations = (options, ledger) => {
  const expectations = {}

  const fixtureId = options.fixture
  if (fixtureId) {
    const fromFixture = fixtureExpectations(fixtureId, { origin: originFromSources(options) })
    if (fromFixture) Object.assign(expectations, fromFixture)
  }

  if (options['expect-sessions'] !== undefined) expectations.sessions = Number(options['expect-sessions'])
  if ((options['expect-message'] ?? []).length > 0) {
    const times = options['expect-message-times'] === undefined ? 1 : Number(options['expect-message-times'])
    expectations.messages = (options['expect-message'] ?? []).map((text) => ({ text, times }))
  }
  if ((options['expect-attachment-sha256'] ?? []).length > 0) expectations.attachments = options['expect-attachment-sha256']
  if ((options['expect-branch'] ?? []).length > 0) {
    expectations.branches = (options['expect-branch'] ?? []).map((pair) => {
      const [child, parent] = String(pair).split('=')
      return { child, parent }
    })
  }
  if (options['expect-fresh-marker']) expectations.freshInstallMarker = options['expect-fresh-marker']
  if (options['expect-migration-marker']) expectations.migrationMarker = options['expect-migration-marker']
  if (options.negative === true) expectations.negativeControl = true
  if (options.baseline) expectations.baseline = ledger.baseline

  // origin 走配置来源，不走字面量（见 originFromSources）：显式给了才判 OR-1。
  const origin = originFromSources(options)
  if (origin) expectations.origin = { expectedOrigin: origin }
  else if (!expectations.origin) delete expectations.origin

  return expectations
}

/**
 * 旧壳 origin 的三个来源，**都不写死值**（脚本里不出现任何具体地址）：
 *   1. `--expect-origin <url>`；
 *   2. 环境变量 `JINGLUO_LEGACY_ORIGIN`；
 *   3. 仓库配置 `config/appIdentity.json` 的 `legacyWebviewOrigin`（有才读）。
 * 都没有就返回 `null` —— 调用方据此报 `not-measured`，而不是拿一个默认地址蒙。
 */
const originFromSources = (options = {}) => {
  if (typeof options['expect-origin'] === 'string' && options['expect-origin'].length > 0) return options['expect-origin']
  const fromEnv = process.env.JINGLUO_LEGACY_ORIGIN
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const identity = readAppIdentity()
  return typeof identity?.[LEGACY_TARGET.originConfigKey] === 'string' ? identity[LEGACY_TARGET.originConfigKey] : null
}

const cmdReport = (options, ctx, ledger) => {
  const verdict = aggregate(ledger.checks ?? [])
  ledger.completeness = classifyCompleteness(ledger.checks ?? [])
  const summary = renderSummary(ledger)
  ledger.verdict = verdict.verdict
  ledger.exitCode = verdict.exitCode
  emit(options, { verdict: verdict.verdict, exitCode: verdict.exitCode, completeness: ledger.completeness, failures: verdict.failures, unmeasured: verdict.unmeasured }, summary)
  return verdict.exitCode
}

const cmdSelfTest = (options) => {
  const cases = []

  const expect = (label, expectations, observed, predicate) => {
    const checks = evaluate(expectations, observed)
    const verdict = aggregate(checks)
    cases.push({ label, verdict: verdict.verdict, exitCode: verdict.exitCode, ok: predicate(verdict, checks) })
  }

  const dbWith = ({ sessions = [], messages = [], fileObjects = [] }) => ({ available: true, sessions, messages, fileObjects, path: 'memory' })

  expect('条数对、正文对 → PASS', { sessions: 1, messages: [{ text: '你好', times: 1 }] }, { db: dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: '你好' }] }) }, (verdict) => verdict.verdict === 'pass')

  // 负控 1：条数对了但正文不对 —— 必须 FAIL（不许「只数条数」）
  expect('条数对、正文错 → FAIL', { sessions: 1, messages: [{ text: '你好', times: 1 }] }, { db: dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: '你好呀' }] }) }, (verdict) => verdict.verdict === 'fail')

  // 负控 2：正文对但次数翻倍（重复导入）—— 必须 FAIL
  expect('正文对、次数翻倍 → FAIL', { messages: [{ text: '你好', times: 1 }] }, { db: dbWith({ messages: [{ sessionId: 's1', content: '你好' }, { sessionId: 's1', content: '你好' }] }) }, (verdict) => verdict.verdict === 'fail')

  // 负控 3：库读不到 —— 必须 NOT_MEASURED（不是 PASS、也不是 FAIL）
  expect('库读不到 → NOT_MEASURED', { sessions: 3 }, { db: { available: false, reason: 'run-as: package not debuggable' } }, (verdict) => verdict.verdict === 'not-measured')

  // 负控 4：附件库里有行、盘上没有原件 —— 必须 FAIL
  expect('附件行在、原件缺 → FAIL', { attachments: ['a'.repeat(64)] }, { db: dbWith({ fileObjects: [{ attachmentId: 'x', sha256: 'a'.repeat(64) }] }) }, (verdict) => verdict.verdict === 'fail')

  // 负控 5：错误目录的探测结论必须是 unknown，且不许写「全新安装」
  const wrongDir = classifyLegacyProbe({ targetDir: 'app_webview/Default/IndexedDB.neg-control', expectedDir: 'app_webview/Default/IndexedDB', listed: true, idbPresent: false, mainDbPresent: false })
  cases.push({ label: '错误目录 → unknown 且禁止写标记', verdict: wrongDir.state, exitCode: wrongDir.mayWriteFreshInstall ? EXIT.FAIL : EXIT.OK, ok: wrongDir.state === 'unknown' && wrongDir.mayWriteFreshInstall === false })
  cases.push({ label: '正确目录 + 真新装 → fresh 且允许写标记', verdict: classifyLegacyProbe({ targetDir: '/d/i', expectedDir: '/d/i', listed: true, idbPresent: false, mainDbPresent: false }).state, exitCode: EXIT.OK, ok: classifyLegacyProbe({ targetDir: '/d/i', expectedDir: '/d/i', listed: true, idbPresent: false, mainDbPresent: false }).mayWriteFreshInstall === true })
  cases.push({ label: '正确目录 + 旧库在但读不开 → unknown', verdict: classifyLegacyProbe({ targetDir: '/d/i', expectedDir: '/d/i', listed: true, idbPresent: true, idbReadable: false }).state, exitCode: EXIT.OK, ok: classifyLegacyProbe({ targetDir: '/d/i', expectedDir: '/d/i', listed: true, idbPresent: true, idbReadable: false }).state === 'unknown' })
  cases.push({ label: 'listdir 失败 → unknown（不是「没有」）', verdict: classifyLegacyProbe({ targetDir: '/d/i', expectedDir: '/d/i', error: 'EACCES' }).state, exitCode: EXIT.OK, ok: classifyLegacyProbe({ targetDir: '/d/i', expectedDir: '/d/i', error: 'EACCES' }).state === 'unknown' })

  // 负控 6：重启前后行数不等（重复导入）→ RS-2 必须 FAIL
  const before = dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: 'X' }] })
  const after = dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: 'X' }, { sessionId: 's1', content: 'X' }] })
  expect('重启后行数变多 → FAIL(RS-2)', { sessions: 1 }, { db: before, beforeRestart: before, afterRestart: after }, (verdict, checks) => checks.some((check) => check.id === 'RS-2' && check.status === CHECK_STATUS.FAIL))

  // ── 「备份之后新增」这条判据的负控（本轮新加，是整套验收的核心） ──
  const postText = '备份之后新增的那条'
  const preText = '备份之前就有的那条'
  const preDb = dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: preText, createdAt: 1000 }] })
  const bothDb = dbWith({
    sessions: [{ id: 's1', title: 'S1' }],
    messages: [
      { sessionId: 's1', content: preText, createdAt: 1000 },
      { sessionId: 's1', content: postText, createdAt: 9000 },
    ],
  })

  // 备份之后新增的也在 → DB-7 pass，完整性 = full-migration
  const fullChecks = evaluate({ messages: [{ text: preText, times: 1 }], postBackup: { messages: [{ text: postText, times: 1 }] } }, { db: bothDb })
  cases.push({
    label: '备份之后新增的都在 → DB-7 pass 且完整性 full-migration',
    verdict: classifyCompleteness(fullChecks).completeness,
    exitCode: EXIT.OK,
    ok: fullChecks.some((check) => String(check.id).startsWith('DB-7') && check.status === CHECK_STATUS.PASS) && classifyCompleteness(fullChecks).completeness === COMPLETENESS.FULL,
  })

  // 只恢复旧备份（备份前数据都在、备份后那条没了）→ DB-7 FAIL，完整性只能是 backup-restore-only
  const backupOnlyChecks = evaluate({ messages: [{ text: preText, times: 1 }], postBackup: { messages: [{ text: postText, times: 1 }] } }, { db: preDb })
  cases.push({
    label: '只恢复旧备份 → DB-7 FAIL 且完整性 backup-restore-only（不许算完整迁移）',
    verdict: classifyCompleteness(backupOnlyChecks).completeness,
    exitCode: EXIT.FAIL,
    ok: backupOnlyChecks.some((check) => String(check.id).startsWith('DB-7') && check.status === CHECK_STATUS.FAIL) && classifyCompleteness(backupOnlyChecks).completeness === COMPLETENESS.BACKUP_ONLY,
  })

  // 主库读不到 → DB-7 not-measured，完整性 inconclusive（「不知道」不许升级成任何通过）
  const unmeasuredChecks = evaluate({ postBackup: { messages: [{ text: postText, times: 1 }] } }, { db: { available: false, reason: 'not debuggable' } })
  cases.push({
    label: '库读不到 → 完整性 inconclusive（不许说成备份恢复通过）',
    verdict: classifyCompleteness(unmeasuredChecks).completeness,
    exitCode: EXIT.NOT_MEASURED,
    ok: classifyCompleteness(unmeasuredChecks).completeness === COMPLETENESS.INCONCLUSIVE,
  })

  // 根本没测 DB-7 → 完整性 inconclusive
  cases.push({
    label: '没跑 DB-7 → 完整性 inconclusive',
    verdict: classifyCompleteness([{ id: 'DB-2', status: CHECK_STATUS.PASS }]).completeness,
    exitCode: EXIT.NOT_MEASURED,
    ok: classifyCompleteness([{ id: 'DB-2', status: CHECK_STATUS.PASS }]).completeness === COMPLETENESS.INCONCLUSIVE,
  })

  // 备份时点落在「备份之后新增」那条之后 → BK-1 FAIL（播种顺序错了，DB-7 不能当证据）
  const lateBackup = evaluate(
    { messages: [{ text: postText, times: 1 }], backup: { dir: LEGACY_TARGET.backupDir, postBackupMessage: postText, minGapMs: 1000 } },
    { db: bothDb, backup: { available: true, mtimeMs: 9000, manifestSha256: 'f'.repeat(64), zipSha256: 'f'.repeat(64) } },
  )
  cases.push({
    label: '备份时点晚于新增消息 → BK-1 FAIL',
    verdict: lateBackup.find((check) => check.id === 'BK-1')?.status,
    exitCode: EXIT.FAIL,
    ok: lateBackup.some((check) => check.id === 'BK-1' && check.status === CHECK_STATUS.FAIL),
  })

  // 同 id 冲突被按 id 覆盖（两份落进同一个会话）→ DB-8 FAIL
  const mergedDb = dbWith({
    sessions: [{ id: 's1', title: 'X' }],
    messages: [
      { sessionId: 's1', content: '甲' },
      { sessionId: 's1', content: '乙' },
    ],
  })
  const conflict = { idConflict: { sessions: 2, keepBoth: ['甲', '乙'] } }
  cases.push({
    label: '同 id 冲突两份落在同一会话 → DB-8 FAIL',
    verdict: evaluate(conflict, { db: mergedDb }).find((check) => check.id === 'DB-8')?.status,
    exitCode: EXIT.FAIL,
    ok: evaluate(conflict, { db: mergedDb }).some((check) => check.id === 'DB-8' && check.status === CHECK_STATUS.FAIL),
  })
  const keptDb = dbWith({
    sessions: [{ id: 's1', title: 'X' }, { id: 's1~2', title: 'X' }],
    messages: [
      { sessionId: 's1', content: '甲' },
      { sessionId: 's1~2', content: '乙' },
    ],
  })
  cases.push({
    label: '同 id 冲突保留两份（不同 session_id）→ DB-8 pass',
    verdict: evaluate(conflict, { db: keptDb }).find((check) => check.id === 'DB-8')?.status,
    exitCode: EXIT.OK,
    ok: evaluate(conflict, { db: keptDb }).some((check) => check.id === 'DB-8' && check.status === CHECK_STATUS.PASS),
  })

  // origin 配置推导不出 token → OR-1 not-measured（不许拿一个默认地址蒙）
  cases.push({
    label: 'origin 不可解析 → OR-1 not-measured',
    verdict: evaluate({ origin: { expectedOrigin: '' } }, { origin: { available: true, entries: [] } }).find((check) => check.id === 'OR-1')?.status,
    exitCode: EXIT.NOT_MEASURED,
    ok: evaluate({ origin: { expectedOrigin: '' } }, { origin: { available: true, entries: [] } }).some((check) => check.id === 'OR-1' && check.status === CHECK_STATUS.NOT_MEASURED),
  })
  // 目录里没有该 origin 的库 → OR-1 FAIL（不能把「看到空」解释成「没有旧数据」）
  // 这里刻意用非 http(s) 的 scheme：本文件不许出现 http(s) 地址字面量（origin 是配置项），
  // 而 token 推导与「条目是否匹配」这两件事与 scheme 是什么无关。
  const originMiss = evaluate({ origin: { expectedOrigin: 'app://legacy-shell' } }, { origin: { available: true, dir: 'app_webview/Default/IndexedDB', entries: ['https_other_0.indexeddb.leveldb'] } })
  cases.push({
    label: '旧壳 origin 的 IDB 目录不存在 → OR-1 FAIL',
    verdict: originMiss.find((check) => check.id === 'OR-1')?.status,
    exitCode: EXIT.FAIL,
    ok: originMiss.some((check) => check.id === 'OR-1' && check.status === CHECK_STATUS.FAIL),
  })

  const failures = cases.filter((item) => !item.ok)
  const summary = [
    '判据引擎负控自检（证明它不会把错的说成对的）：',
    ...cases.map((item) => `  [${item.ok ? 'OK  ' : 'BAD '}] ${item.label} → ${item.verdict}`),
    failures.length === 0 ? '全部行为符合预期' : `${failures.length} 条行为不符合预期`,
  ].join('\n')
  emit(options, { ok: failures.length === 0, cases }, summary)
  return failures.length === 0 ? EXIT.OK : EXIT.FAIL
}

/** 按用例规格串阶段。需要人工的阶段**停下**并打印步骤，然后以 exit 3 收尾（不假装跑完）。 */
const cmdRun = (options, ctx, ledger) => {
  const spec = ALL_CASES.find((item) => item.id === options.case)
  if (!spec) {
    process.stderr.write(`未知用例：--case ${options.case ?? '(空)'}；可选：${ALL_CASES.map((item) => item.id).join(' / ')}\n`)
    return EXIT.USAGE
  }
  // 用例自带 fixture 时，`--fixture` 默认取它（命令行显式给的优先）。
  const effective = { ...options, fixture: options.fixture ?? spec.fixture ?? undefined }
  ledger.caseId = spec.id
  ledger.criteria = spec.criteria
  if (effective.fixture) ledger.fixture = effective.fixture
  const transcript = []
  let humanStop = null

  for (const step of spec.phases) {
    if (humanStop) break
    if (step.human) {
      const steps = cmdSeed(effective, ctx, ledger)
      transcript.push(`阶段 ${step.phase}（${step.note ?? ''}）需要人工执行，已停下：\n${steps.join('\n')}`)
      humanStop = step
      break
    }
    if (step.phase === 'identity') {
      if (!options['old-apk'] && !options.apk) {
        appendPhase(ledger, { phase: 'identity', status: PHASE_STATUS.NOT_EXECUTED, detail: '未给 --old-apk / --apk，身份阶段跳过' })
        continue
      }
      cmdIdentity(options, ctx, ledger)
      continue
    }
    if (step.phase === 'install') {
      const result = cmdInstall({ ...options, slot: step.slot }, ctx, ledger)
      if (result.status === PHASE_STATUS.NOT_EXECUTED) {
        transcript.push(`阶段 install(${step.slot}) 未执行：${result.detail ?? ''}`)
        humanStop = { phase: 'install', reason: result.detail }
        break
      }
      continue
    }
    if (step.phase === 'launch') {
      cmdLaunch(options, ctx, ledger)
      continue
    }
    if (step.phase === 'snapshot') {
      cmdSnapshot({ ...options, label: step.label }, ctx, ledger)
      continue
    }
    if (step.phase === 'interrupt') {
      const point = INTERRUPT_POINTS.find((item) => item.id === step.point)
      appendPhase(ledger, { phase: 'interrupt', status: PHASE_STATUS.HUMAN_REQUIRED, detail: `强杀点 ${step.point}：${point?.title ?? ''}。观察口径：${point?.observe ?? ''}` })
      transcript.push(`阶段 interrupt(${step.point}) 需要人工：${point?.title ?? ''}\n  观察口径：${point?.observe ?? ''}\n  做法见 docs/UPGRADE-DRILL.md 的「用例 3」`)
      humanStop = { phase: 'interrupt', reason: step.point }
      break
    }
    if (step.phase === 'backup') {
      appendPhase(ledger, {
        phase: 'backup',
        status: PHASE_STATUS.HUMAN_REQUIRED,
        detail: `要在旧版里触发/等到一次原生自动备份落盘（${LEGACY_TARGET.backupDir} 下出现 b-<ms>.zip + 清单，抄下 mtimeMs），再继续新增数据：${step.note ?? ''}`,
      })
      transcript.push(
        `阶段 backup 需要人工：${step.note ?? ''}\n  1) 让旧版写一次自动备份（默认开、最小间隔 24h）；\n  2) 确认 ${LEGACY_TARGET.backupDir} 下有 b-<ms>.zip 与 b-<ms>.manifest.json（半截 .part 不算）；\n  3) 抄下备份文件 mtimeMs —— BK-1 拿它和「备份之后新增」那条消息的 created_at 比先后；\n  4) **先完成这一步，再做下一步的新增**，顺序一颠倒 DB-7 就失去区分力。`,
      )
      humanStop = { phase: 'backup', reason: step.note }
      break
    }
    if (step.phase === 'verify') {
      const checks = cmdVerify({ ...effective, restart: step.restart === true, negative: false }, ctx, ledger)
      transcript.push(`阶段 verify：${checks.map((check) => `${check.id}:${check.status}`).join(' ') || '没有任何期望项，未产生判据'}`)
      continue
    }
    if (step.phase === 'probe') {
      const result = cmdProbe({ ...options, negative: step.negative === true }, ctx, ledger)
      transcript.push(`阶段 probe：${result.verdict.state}（${result.verdict.reason}）`)
      continue
    }
    if (step.phase === 'uninstall') {
      const result = cmdUninstall(options, ctx, ledger)
      if (result.status === PHASE_STATUS.NOT_EXECUTED) {
        transcript.push('阶段 uninstall 未执行：需要显式 --i-know-this-clears-app-data（本用例会清掉设备上的全部会话数据）')
        humanStop = { phase: 'uninstall' }
        break
      }
      continue
    }
    appendPhase(ledger, { phase: step.phase, status: PHASE_STATUS.NOT_EXECUTED, detail: '本版本脚本未实现该阶段' })
  }

  const verdict = aggregate(ledger.checks ?? [])
  ledger.completeness = classifyCompleteness(ledger.checks ?? [])
  ledger.verdict = humanStop ? 'not-measured' : verdict.verdict
  ledger.exitCode = humanStop ? EXIT.NOT_MEASURED : verdict.exitCode
  if (humanStop) ledger.notes = [...(ledger.notes ?? []), `停在需要人工的阶段：${humanStop.phase}${humanStop.reason ? `（${humanStop.reason}）` : ''}`]
  ledger.runTranscript = transcript
  const summary = `${renderSummary(ledger)}\n\n运行记录：\n${transcript.map((line) => `  ${line}`).join('\n')}`
  emit(options, { verdict: ledger.verdict, exitCode: ledger.exitCode, caseId: spec.id, criteria: spec.criteria, fixture: ledger.fixture ?? null, completeness: ledger.completeness, checks: ledger.checks, phases: ledger.phases, transcript }, summary)
  return ledger.exitCode
}

// ───────────────────────────── 入口 ─────────────────────────────

const COMMANDS = new Set(['plan', 'identity', 'install', 'uninstall', 'launch', 'snapshot', 'seed', 'verify', 'probe', 'origin', 'report', 'run', 'self-test'])

const main = async () => {
  const { command, options, errors } = parseArgs(process.argv.slice(2))

  if (options.help === true || command === null) {
    process.stdout.write(USAGE)
    return options.help === true ? EXIT.OK : EXIT.USAGE
  }
  if (errors.length > 0) {
    process.stderr.write(`${errors.join('\n')}\n\n${USAGE}`)
    return EXIT.USAGE
  }
  if (!COMMANDS.has(command)) {
    process.stderr.write(`未知命令：${command}\n\n${USAGE}`)
    return EXIT.USAGE
  }
  if (command === 'self-test') return cmdSelfTest(options)
  if (command === 'plan') return cmdPlan(options)

  const outDir = path.resolve(options.out ?? defaultOutDir())
  const ctx = makeContext(options, outDir)
  const ledger = readLedger(outDir)
  ledger.outDir = outDir
  if (options.case) ledger.caseId = options.case

  let exitCode = EXIT.OK
  try {
    if (command === 'identity') {
      const checks = cmdIdentity(options, ctx, ledger)
      exitCode = aggregate(checks).exitCode
    } else if (command === 'install') {
      if (!options.slot) {
        process.stderr.write('install 需要 --slot old|via|candidate\n')
        return EXIT.USAGE
      }
      const result = cmdInstall(options, ctx, ledger)
      exitCode = result.status === PHASE_STATUS.PASS ? EXIT.OK : result.status === PHASE_STATUS.FAIL ? EXIT.FAIL : EXIT.NOT_MEASURED
    } else if (command === 'uninstall') {
      const result = cmdUninstall(options, ctx, ledger)
      exitCode = result.status === PHASE_STATUS.PASS ? EXIT.OK : result.status === PHASE_STATUS.FAIL ? EXIT.FAIL : EXIT.NOT_MEASURED
    } else if (command === 'launch') {
      const result = cmdLaunch(options, ctx, ledger)
      exitCode = result.status === PHASE_STATUS.PASS ? EXIT.OK : EXIT.NOT_MEASURED
    } else if (command === 'snapshot') {
      const baseline = cmdSnapshot(options, ctx, ledger)
      exitCode = baseline.available ? EXIT.OK : EXIT.NOT_MEASURED
    } else if (command === 'seed') {
      const steps = cmdSeed(options, ctx, ledger)
      emit(options, { phase: 'seed', status: PHASE_STATUS.HUMAN_REQUIRED, steps }, steps.join('\n'))
      exitCode = EXIT.NOT_MEASURED
    } else if (command === 'verify') {
      const checks = cmdVerify(options, ctx, ledger)
      exitCode = aggregate(checks).exitCode
    } else if (command === 'probe') {
      const result = cmdProbe(options, ctx, ledger)
      exitCode = aggregate(result.checks).exitCode
    } else if (command === 'origin') {
      const checks = cmdOrigin(options, ctx, ledger)
      exitCode = aggregate(checks).exitCode
    } else if (command === 'report') {
      exitCode = cmdReport(options, ctx, ledger)
    } else if (command === 'run') {
      exitCode = cmdRun(options, ctx, ledger)
    }
  } finally {
    if (command !== 'run' && command !== 'report') {
      const verdict = aggregate(ledger.checks ?? [])
      ledger.verdict = verdict.verdict
      ledger.exitCode = exitCode
    }
    writeLedger(outDir, ledger)
    if (options.json && !['plan', 'self-test', 'run', 'report'].includes(command)) {
      // 单阶段命令也要给机器可读结果（否则调用方只能去读 drill.json）
      process.stdout.write(
        `${JSON.stringify({ command, exitCode, verdict: ledger.verdict, apks: ledger.apks, device: ledger.device, baseline: ledger.baseline, checks: ledger.checks, phases: ledger.phases, outDir }, null, 2)}\n`,
      )
    }
    if (!options.json && command !== 'plan' && command !== 'self-test') {
      process.stderr.write(`\n--- 人读摘要 ---\n${renderSummary(ledger)}\n`)
    }
  }
  return exitCode
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`drill-android-upgrade 崩了：${error?.stack ?? error}\n`)
      process.exit(EXIT.USAGE)
    },
  )
}
