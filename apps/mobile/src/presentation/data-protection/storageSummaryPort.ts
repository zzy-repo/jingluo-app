/**
 * 「存储空间」卡片的数据口（界面只依赖这份形状，不碰任何底层实现）。
 * 产品规格：docs/product/FILE-STORAGE-UX-SPEC.md §2 卡片三。
 *
 * 实现方：presentation 之外的装配层（storage-card 切片）。
 * 消费方：ProtectionScreen / data-protection 路由。
 */
export interface StorageSummary {
  /** 聊天记录 + 附件在本机占用的字节数（真实读取；读不到时由 port 抛错，不得返回 0 冒充） */
  readonly usedBytes: number
  /** 内容寻址合并重复文件后节省的字节数（=重复引用总字节 - 实际落盘字节，下限 0） */
  readonly dedupeSavedBytes: number
}

export interface ClearTempCacheResult {
  /** 实际释放的字节数（0 = 没有可清理内容） */
  readonly freedBytes: number
}

export interface StorageSummaryPort {
  readSummary(): Promise<StorageSummary>
  /**
   * 只清「可重建缓存 / 无引用临时文件 / 超保留旧备份」，
   * 绝不触碰聊天记录、附件原件、最后有效恢复点（沿用 planSafeReclamation 的红线）。
   */
  clearTempCache(): Promise<ClearTempCacheResult>
}

/** 字节 → 人话（< 1 MB 显示 KB，其余 MB/GB，保留 1 位小数；供 UI 统一使用） */
export function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 KB"
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}
