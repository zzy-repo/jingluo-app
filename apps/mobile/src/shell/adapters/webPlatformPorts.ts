/**
 * Web 宿主（`expo start --web` / 静态站）的平台端口包。
 *
 * 以前 `app/_layout.tsx` 的 Web 分支直接用 `createFakeLifecyclePort / createFakeCheckoutPort /
 * createFakeAppUpdatePort`。生产路径不许挂测试替身（`p5b-prod-no-fake`，Phase 5 病灶 4），所以这里换成
 * 「真实现，或明确不可用」：
 *   · lifecycle      → Web 真实现（document 可见性；连通性如实报 degraded）；
 *   · clipboardAudio → 调用方传入（Web 走 `navigator.clipboard` / http 下 execCommand 兜底，见 `_layout`）；
 *   · deviceIdentity → 调用方传入（站点 localStorage 里的设备码）；
 *   · checkout       → 明确不可用（Web 没有原生收银台，方法一律抛 CapabilityError，不假装成功）；
 *   · appUpdate      → `installed()` 读构建期注入的版本号（设置页「应用更新」要显示它），`check` / `apply`
 *                      明确不可用（浏览器里没有「安装新包」这回事）。
 */
import { getAppConfig } from '@jingluo/app-config'
import {
  CHAT_DB_BOOTSTRAP_RECEIPT_KEY,
  CHAT_DB_BOOTSTRAP_RECEIPT_SCHEMA,
  CHAT_DB_BOOTSTRAP_RECEIPT_STORE,
  CHAT_DB_OWN_STORES,
  DB_VERSION,
  readChatDbBootstrapReceipt,
  writeChatDbBootstrapReceipt,
} from '@jingluo/infrastructure/storage/idb'

import { createWebLifecyclePort } from '../../infrastructure/platform/lifecyclePortWeb.js'
import { capabilityBlocked } from '@jingluo/contracts/capability'
import type { PlatformPorts } from '../composeRoot.js'
import { createUnavailableCheckoutPort } from './productionPorts.js'

const APP_UPDATE_DETAIL = 'Web 版没有安装新包的能力：只显示当前版本号，检查与安装不可用'

const createWebAppUpdatePort = (): PlatformPorts['appUpdate'] => {
  const blocked = () => capabilityBlocked('not-implemented', APP_UPDATE_DETAIL)
  const refuse = async (): Promise<never> => {
    throw new Error(`appUpdatePort 不可用：${APP_UPDATE_DETAIL}`)
  }
  return {
    capability: blocked,
    // 兜底照基准 `src/services/appUpdate.ts:46-49`：读不到就是空，不写死某个版本号
    installed: async () => {
      const { version, versionCode } = getAppConfig().version
      return { version, versionCode }
    },
    check: refuse,
    apply: refuse,
  }
}

export const createWebPlatformPorts = (input: {
  readonly clipboardAudio: PlatformPorts['clipboardAudio']
  readonly deviceIdentity: PlatformPorts['deviceIdentity']
}): PlatformPorts => ({
  lifecycle: createWebLifecyclePort(),
  clipboardAudio: input.clipboardAudio,
  checkout: createUnavailableCheckoutPort(),
  deviceIdentity: input.deviceIdentity,
  appUpdate: createWebAppUpdatePort(),
})

/**
 * Web 宿主的「旧库不存在」证据（给 `assembleFullMobileEnvironment({ legacySource })`）。
 *
 * 为什么 Web 需要自己拿证据：v1 的启动判定（F15 `classifyLaunch`）对「旧库探测没跑」一律 `state-unknown`
 * 并进安全模式（禁止建空库）——这是对的，因为原生壳覆盖安装时旧 Capacitor 库可能还在。
 *
 * ── 为什么"库名在不在"不够（#171 的 P0 回归）──────────────────────────────────────
 * 旧产品（线上 2.0.2）的库叫 `chat-demo`、`DB_VERSION = 15`，而**本壳自己的会话库用的是同一个名字、
 * 同一个版本**（`packages/infrastructure/src/storage/idb/idbSessionRepository.ts` 的
 * `CHAT_DB_NAME = 'chat-demo'` / `DB_VERSION = 15`，schema 逐字一致，由同一份 `upgradeChatDB` 建）。
 * 于是只看「`chat-demo` 存不存在」会在同一个浏览器的第二次启动时自证其罪：
 *   首访（库不存在）→ `absent` → 主界面；首访期间本壳自己把 `chat-demo@15` 建出来（素材/归档等任何
 *   IDB 读都会 `openDB` 建库）→ **刷新** → 探测看到 `chat-demo` → 判"旧库存在" ⇒ 失败关闭 ⇒ 救援页。
 * 实测（t14 Playwright）：首访 2/2 进主界面，刷新/二次访问 6/6 进救援页。
 *
 * ── 修法：给"这个 chat-demo 是谁建的"留一份**持久化归属回执** ────────────────────────
 * 只在「本壳**正面证明过**本浏览器没有旧库」（`databases()` 列出来了且没有 `chat-demo`）之后，
 * 启动装配成功时往 `chat-demo` 自己里面写一条保留记录（`appAssets` 的 `__jingluo_web_bootstrap__`）。
 * 之后每次启动：
 *   · 没有 `chat-demo`                    → `absent`（正面结论，照旧）；
 *   · 有 `chat-demo` **且带本壳回执**      → `absent`（这个库是本壳建的，里面不可能有旧产品数据）；
 *   · 有 `chat-demo` **但没有回执**        → **失败关闭**（旧库或不确定 —— 回执写不进去、被别人建过、
 *     用户清过库但没清旧库…都属于这一档）。
 *
 * 三条硬口径（缺一条就会把"旧库"洗成"没有旧库"）：
 *   1. **回执只在本壳证明过 absence 之后写**：本次探测的结论不是 `name-absent` 就绝不落盘
 *      （旧库存在时启动会被 F15 拒掉，也走不到写回执这一步）；`stampWebBootstrapReceipt` 自己再判一次。
 *   2. **回执只是"库是谁建的"，不声明"里面没有东西"**：库里已存在旧数据 + 有回执 不成立，
 *      因为回执只能在"本浏览器此前没有 chat-demo"之后写；反过来，回执缺失一律当旧库处理。
 *   3. **回执可被证伪**：回执是写在库里的，库被清掉/被换掉，回执一起消失 ⇒ 下一轮照样拒绝。
 *      浏览器清 localStorage 也不影响它（它不是 localStorage 里的一枚布尔）。
 *
 * Web 壳自己的持久层是另外两个库（`chat-demo-sqlite` 的整库快照、`chat-demo-files` 的字节，
 * 见 `createWebHostPorts`），与旧库互不覆盖。
 */
export const LEGACY_IDB_NAME = 'chat-demo'

/** 本壳自己的会话库版本（= `@jingluo/infrastructure/storage/idb` 的 `DB_VERSION`）。 */
export const OWN_CHAT_DB_VERSION = DB_VERSION

/**
 * 归属回执的存储位置与版本（**真源在包内** `idbSessionRepository.ts`，这里只是 re-export 给
 * 诊断/用例读数用）：回执落在 `chat-demo` 的 `appAssets` 里，保留 key 与用户素材不冲突。
 */
export const BOOTSTRAP_RECEIPT_STORE = CHAT_DB_BOOTSTRAP_RECEIPT_STORE
export const BOOTSTRAP_RECEIPT_KEY = CHAT_DB_BOOTSTRAP_RECEIPT_KEY
export const BOOTSTRAP_RECEIPT_SCHEMA = CHAT_DB_BOOTSTRAP_RECEIPT_SCHEMA

/** 本壳 `upgradeChatDB` 会建的全部对象存储（真源在包内；壳层只做只读 re-export）。 */
export const OWN_CHAT_DB_STORES = CHAT_DB_OWN_STORES

/** 探测证据：每一种都是**可归因**的结论，不是一句 `false`（救援页/日志要能说清为什么拒）。 */
export type WebLegacyEvidence =
  /** `databases()` 列出来了且没有 `chat-demo`：旧库不存在（正面结论）。 */
  | 'name-absent'
  /** 有 `chat-demo`，但带本壳的启动回执：这个库就是本壳自己建的（正面结论）。 */
  | 'own-bootstrap-receipt'
  /** 有 `chat-demo`，但没有本壳回执/回执不可读：旧库或不确定（失败关闭）。 */
  | 'name-present-unproven'
  /** 浏览器没有 `indexedDB.databases()`（或没有 IDB）：探测不了（失败关闭）。 */
  | 'probe-unavailable'
  /** `databases()` / `openDB` 抛错：探测失败（失败关闭）。 */
  | 'probe-failed'

export type WebLegacyProbe = {
  readonly absent: boolean
  readonly evidence: WebLegacyEvidence
}

type WebIndexedDbLike = { databases?: () => Promise<readonly { name?: string }[]> } | null | undefined

/**
 * 探测「本浏览器有没有旧库」。返回**可归因**的结论（`evidence`），调用方据此决定是否给
 * `legacySource`（`absent === true` 才给；否则照旧失败关闭）。
 */
export const probeWebLegacyAbsence = async (indexedDb: WebIndexedDbLike): Promise<WebLegacyProbe> => {
  if (indexedDb === null || indexedDb === undefined) {
    return { absent: false, evidence: 'probe-unavailable' }
  }
  if (typeof indexedDb.databases !== 'function') {
    return { absent: false, evidence: 'probe-unavailable' }
  }
  let names: readonly (string | undefined)[]
  try {
    names = (await indexedDb.databases()).map((db) => db.name)
  } catch {
    return { absent: false, evidence: 'probe-failed' }
  }
  if (!names.includes(LEGACY_IDB_NAME)) {
    return { absent: true, evidence: 'name-absent' }
  }
  const receipt = await readChatDbBootstrapReceipt(indexedDb as unknown as IDBFactory)
  return receipt === null
    ? { absent: false, evidence: 'name-present-unproven' }
    : { absent: true, evidence: 'own-bootstrap-receipt' }
}

/**
 * 启动成功后落归属回执。**只有本次探测的结论是 `name-absent` 时才写**：
 * 那是唯一一种"本浏览器此前确实没有旧库"的正面证据；其余结论一律不写（不许把旧库洗成自己的）。
 *
 * 为什么在启动装配成功之后写、而不是探测完立刻写：回执的语义是"本壳已经把这次启动跑到了安全的一步"，
 * 探测结论单独不足以证明启动能继续（加密自检、迁移判定等都可能把启动挡在救援页）。
 *
 * 写入前再核一次库的身份（`OWN_CHAT_DB_STORES` 全在 + `branchOf` 索引在）：只有经本壳 `upgradeChatDB`
 * 建/升的库才可能长成这个形状；不满足就不盖章（宁可在下次启动继续拒绝，也不盖错章）。
 *
 * 返回是否真的写下了回执（写不进去不算成功，调用方不该把它当成"已经安全了"）。
 */
export const stampWebBootstrapReceipt = async (
  indexedDb: WebIndexedDbLike,
  probe: WebLegacyProbe,
  now: () => number = Date.now,
): Promise<boolean> => {
  if (probe.evidence !== 'name-absent') {
    return false
  }
  if (indexedDb === null || indexedDb === undefined) {
    return false
  }
  // 落盘的机械动作（开库 / 建齐 v15 结构 / 核库身份 / 写保留行）全在
  // `@jingluo/infrastructure/storage/idb`（那里是全仓唯一合法触达 `idb` 的位置）。
  // 壳层只负责**判定**：这一轮探测到底证明了什么。`idb` 说明符不许回到本文件 ——
  // `MONO-PLATFORM-ISOLATION` 与 `tests/unit/p6b-platform-isolation.test.mjs` 都盯着这条。
  return writeChatDbBootstrapReceipt(indexedDb as unknown as IDBFactory, now())
}

/** 兼容旧调用方（只要布尔结论）。新代码请用 `probeWebLegacyAbsence` 拿 `evidence` 以便归因。 */
export const detectWebLegacyAbsent = async (indexedDb: WebIndexedDbLike): Promise<boolean> =>
  (await probeWebLegacyAbsence(indexedDb)).absent
