/**
 * W11-07 —— 移动端「会话抽屉 / 设置屏」的端口形状与「未接线」判定。
 *
 * 为什么这两个屏幕的端口集中定义在这里，而不是让页面自己 import 具体实现：
 *   · D02/D05：页面（Presentation）只认识合同，实现（expo-sqlite / SecureStore / fetch）由
 *     `apps/mobile/src/shell/**` 装配。页面里出现一个具体实现，就等于把「平台分支」散进了 UI。
 *   · 屏幕需要的动作**都还没有端口实现**：SQLite FTS 搜索、墓碑落盘后端、附件字节回收、
 *     诊断采集、应用内更新、卡密兑换网关……P4 才接线。所以这一层的第一个职责是
 *     「如实回答现在缺什么」，而不是假装能调。
 *
 * 失败关闭（WP-BRIEF 第 4 条）在这里落到两条机械规则：
 *   1. 端口缺任何一个 ⇒ 对应区块 `wired:false` + `未接线：缺少 <名字>`，操作入口 disabled；
 *   2. 动作被调用但没有端口 ⇒ 返回 `{ ok:false, code:'unwired' }`，**不**静默成功、**不**返回
 *      「空列表 / 0 条 / 已是最新」这类看起来正常的假结果（那正是最坏的一种降级）。
 *
 * 本文件零 import 副作用：只做类型与纯函数，不含 idb / @capacitor / 任何网络客户端。
 */

/** 区块未就绪时界面要显示的那个词。全屏唯一，避免每个区块自己编一句「暂不可用」。 */
export const UNWIRED_LABEL = '未接线'
/** 未就绪区块的说明前缀；后面紧跟缺了哪几个端口（写名字，不写「未知错误」）。 */
export const UNWIRED_PREFIX = `${UNWIRED_LABEL}：缺少 `

/** 端口齐全性判定结果。`missing` 是**全部**缺失项，逐个报只会让人修一个跑一次。 */
export type BlockAvailability = {
  readonly wired: boolean
  readonly missing: readonly string[]
}

/**
 * 端口齐全性判定。口径是「能调用」：`undefined` / `null` 都算缺（一个 `{}` 空对象比缺端口更坏，
 * 它让界面正常渲染、直到用户点下去才 TypeError —— 那种情况归各动作自己的合同检查）。
 */
export const blockAvailability = (requirements: Readonly<Record<string, unknown>>): BlockAvailability => {
  const missing: string[] = []
  for (const key of Object.keys(requirements)) {
    const value = requirements[key]
    if (value === undefined || value === null) {
      missing.push(key)
    }
  }
  return { wired: missing.length === 0, missing }
}

/** 未接线说明文案；端口齐全时返回空串（界面据此决定要不要画那行提示）。 */
export const unwiredDetail = (missing: readonly string[]): string =>
  missing.length === 0 ? '' : `${UNWIRED_PREFIX}${missing.join(' / ')}`

/** 动作被拒的统一形状。`code` 是机器可读的，界面据此给一句能行动的话。 */
export type ScreenRefusalCode =
  /** 端口没接：不许「点了没反应」，也不许假装成功 */
  | 'unwired'
  /** 端口接了但这次调用失败（存储 / 网关 / 安装器） */
  | 'failed'
  /** 调用前置条件不满足（空标题、未知 scope、缺幂等键…） */
  | 'rejected'

export type ScreenOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ScreenRefusalCode; readonly detail: string }

export const screenOk = <T>(value: T): ScreenOutcome<T> => ({ ok: true, value })
export const screenRefuse = <T = never>(
  code: ScreenRefusalCode,
  detail: string
): ScreenOutcome<T> => ({ ok: false, code, detail })

// ───────────────────────── 会话抽屉的端口 ─────────────────────────

/**
 * 全文搜索端口（真实现 = SQLite FTS5）。
 *
 * 为什么返回 id 列表而不是自己解析查询：查询语法（前缀 / 引号 / 分词）是存储侧的知识，
 * 放一份到界面就会与服务端 / 移动端 FTS 的规则分叉。**端口不存在就显示「未接线」**，
 * 绝不退回「本地 substring 过滤」—— 那种降级会让用户以为全文搜索生效了，而大库里它一条也搜不到。
 */
export type SessionSearchHit = {
  readonly sessionId: string
  readonly messageId: string | null
  readonly snippet: string
}

export type SessionSearchPort = {
  search(query: string, options?: { readonly limit?: number }): Promise<readonly string[]>
  searchPage?(query: string, limit: number, offset: number): Promise<readonly SessionSearchHit[]>
}

/**
 * 墓碑落盘端口（W10-04 `tombstoneStore.recordTombstones` 的形状）。
 *
 * 语义不在实现侧：**写什么**（对象引用、`reason`、`collected`）由本层按
 * `src/services/chat/protection/deletionContract.ts` 的合同算好，端口只负责落盘。
 * 这样「删会话写墓碑」是一条可断言的规则。
 */
export type TombstoneWritePort = {
  append(tombstones: readonly unknown[]): Promise<readonly unknown[]>
}

/** 会话引用了哪些原件（文件 / 资源）。删之前要拿到它，否则闭包回收算不出来。 */
export type SessionAttachmentRefsPort = {
  refsOf(
    sessionId: string
  ): Promise<{ readonly fileIds: readonly string[]; readonly assetIds: readonly string[] }>
}

/**
 * 附件字节回收端口（与墓碑**分开**是刻意的）：
 * 墓碑挡的是「恢复把已删内容装回来」，挡不住 `files` 表里那份真实字节（W8-14 §2）。
 * 删会话必须两条都走；只写墓碑不回收，就是留着孤儿字节。
 */
export type AttachmentReclaimPort = {
  reclaim(input: {
    readonly sessionId: string
    readonly scopeId: string
    readonly fileIds: readonly string[]
    readonly assetIds: readonly string[]
  }): Promise<{ readonly removedFiles: readonly string[]; readonly removedAssets: readonly string[] }>
}

/**
 * 当前账号 scope。墓碑必须写明归属：未知 scope 时**不许删**（不猜默认账号），
 * 否则 A 的删除会记成 B 的，或者 B 的备份把 A 的正文装回来（W8-14 scopeIsolation）。
 */
export type AccountScopePort = {
  currentScopeId(): Promise<string | null>
}

// ───────────────────────── 设置屏的端口 ─────────────────────────

/**
 * 验签失败的错误 `kind` 集合。真源 = `apps/mobile/src/infrastructure/platform/appUpdatePort.ts`
 * 的 `AppUpdateErrorKind`；这里只抄两个「必须停用更新」的码，不抄整个枚举（少一份会漂移的清单）。
 *
 * 为什么是「停用」而不是「失败」：验签不过说明拿到的包不是我们签的（或缺验签实现），
 * 这时按钮上再写「有新版本可更新」就是让用户去装一个来路不明的包。
 */
export const SIGNATURE_FAILURE_KINDS: readonly string[] = ['signature-invalid', 'signature-required']

/** 验签不过时的状态文案（不是「可更新」）。 */
export const UPDATE_DISABLED_LABEL = '更新已停用'

/** 从一个抛出物里取出 `kind`（`AppUpdateError` 带它；其它错误没有就是 undefined）。 */
export const errorKind = (error: unknown): string | null => {
  if (typeof error === 'object' && error !== null) {
    const kind = (error as { kind?: unknown }).kind
    if (typeof kind === 'string') {
      return kind
    }
  }
  return null
}

/** 任意抛出物压成一句可显示的话（不吞掉非 Error 的抛出物）。 */
export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
