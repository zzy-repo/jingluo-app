/**
 * 导出缓存清扫 / 导入副本清理在**真实缓存目录**上的实现。
 * 纯逻辑在 `exportCacheSweep.ts`；本文件只负责把端口函数（`@jingluo/infrastructure/filesystem/native`）
 * 接成 `ExportCacheIo`，表现层不直接 import expo-file-system（AGENTS.md 红线 1）。
 */
import { listCacheFiles, removeCacheFile, removeCacheUri } from '@jingluo/infrastructure/filesystem/native'

import type { ExportCacheIo } from './exportCacheSweep.js'
import { EXPORT_CACHE_NAME_PATTERN, isExportCacheName } from './exportCacheSweep.js'

/** 真实缓存目录上的实现（只列文件名匹配的项，其它缓存文件连 stat 都不读）。 */
export const createNativeExportCacheIo = (): ExportCacheIo => ({
  list: async () =>
    (await listCacheFiles({ nameFilter: EXPORT_CACHE_NAME_PATTERN })).map((file) => ({
      name: file.name,
      byteLength: file.byteLength,
      mtimeMs: file.mtimeMs,
    })),
  remove: async (name) => {
    if (!isExportCacheName(name)) throw new TypeError('invalid export cache file name')
    await removeCacheFile(name)
  },
})

/** 删导入副本（`copyToCacheDirectory` 产生的）：端口只允许缓存目录之下的 uri。 */
export const removeImportCopy = (uri: string): Promise<void> => removeCacheUri(uri)
