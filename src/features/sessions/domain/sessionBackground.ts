/**
 * 每会话独立聊天背景的**优先级计划**（纯函数）。
 *
 * 上游口径（`appAssets` 里按固定 key 存背景，图片缺失要降级不崩）：
 * 生效顺序是 **会话级设置 > 全局设置 > 默认背景**；某一档指向的原件不在本机时，
 * 退到下一档能用的那份，而不是画一块空白或者抛错。
 *
 * 为什么只产出「计划」而不是直接取图片：本模块不 import 存储 —— 哪张图在不在本机是
 * F08 的事实（`appAssets`），由调用方用一个 `hasAsset` 判定函数告诉这里。
 * 于是「三级回落」与「缺原件降级」都能在裸 Node 里断言，不需要 IndexedDB / SQLite。
 *
 * 为什么缺原件不是错误：换设备、清缓存、导入时只搬了元数据，都会让「设置里选的那张图」
 * 暂时取不到。这时用户要的是「还能看见背景」，不是一条报错。真正会抛错的是
 * 「读设置」本身失败（那属于调用方的事，不在这里降级成默认）。
 */

export type BackgroundTier = 'session' | 'global' | 'default'

/** 背景引用：指向 `appAssets` 里的一条记录。只有 assetId，不携带字节（字节归 F08）。 */
export type BackgroundAsset = { readonly assetId: string }

export type BackgroundSettings = {
  /** 会话级设置（该会话单独选的背景） */
  readonly session?: BackgroundAsset | null
  /** 全局设置（所有会话的默认选择） */
  readonly global?: BackgroundAsset | null
  /** 内置默认背景（打包在应用里的那张，通常一定能取到） */
  readonly default?: BackgroundAsset | null
}

export type BackgroundPlan = {
  /** 最终生效的档位；`assetId === null` 时只有 `default` 一种可能 */
  readonly tier: BackgroundTier
  /** 该用的那张背景；`null` = 连默认背景都没得用（界面按纯色兜底） */
  readonly assetId: string | null
  /** 因缺原件被跳过的 assetId（按尝试顺序），供界面/诊断说明「为什么不是我选的那张」 */
  readonly missingAssetIds: readonly string[]
  /** 是否发生了「缺原件降级」（不是指「用户没设过会话级」这种正常回落） */
  readonly degraded: boolean
}

const TIERS: readonly BackgroundTier[] = ['session', 'global', 'default']

const assetIdOf = (asset: BackgroundAsset | null | undefined): string | null =>
  typeof asset?.assetId === 'string' && asset.assetId !== '' ? asset.assetId : null

/**
 * 算该用哪张背景 / 缺原件时降级到哪一档。
 *
 * `hasAsset` 抛错按「原件不可用」处理：本函数承诺**永不抛**（背景是展示层的事实，
 * 不能让一次背景判定把整个会话界面打挂）。
 */
export const planSessionBackground = (
  settings: BackgroundSettings,
  hasAsset: (assetId: string) => boolean
): BackgroundPlan => {
  const configured: { tier: BackgroundTier; assetId: string }[] = []
  for (const tier of TIERS) {
    const assetId = assetIdOf(settings[tier])
    if (assetId !== null) {
      configured.push({ tier, assetId })
    }
  }

  const missingAssetIds: string[] = []
  for (const candidate of configured) {
    let available = false
    try {
      available = hasAsset(candidate.assetId) === true
    } catch {
      available = false
    }
    if (available) {
      const first = configured[0] as { tier: BackgroundTier; assetId: string }
      return {
        tier: candidate.tier,
        assetId: candidate.assetId,
        missingAssetIds,
        // 降级的定义：用的不是「第一顺位有配置值」的那一档。用户根本没设会话级时不算降级。
        degraded: candidate.tier !== first.tier,
      }
    }
    missingAssetIds.push(candidate.assetId)
  }

  return {
    // 一档都用不了 → 落到内置默认（没有 assetId 的纯色/内置图），并如实报告缺了哪几张。
    tier: 'default',
    assetId: null,
    missingAssetIds,
    degraded: configured.length > 0,
  }
}
