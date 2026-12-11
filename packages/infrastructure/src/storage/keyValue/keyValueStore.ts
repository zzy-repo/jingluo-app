/**
 * 跨平台键值持久化**契约**（本轮新增，收敛「localStorage 被当成全平台唯一真源」与「缺实现静默降级内存」）。
 *
 * 三条约定（缺一条这个契约就没有意义）：
 *   1. **平台无关**：域层（`src/features/**`）只依赖本文件里的类型，不 import 任何平台 API
 *      （不出现 `localStorage` / `expo-sqlite` / `AsyncStorage`）。实现由装配层注入。
 *   2. **明确失败**：`set` / `remove` 写不进去就 **throw**，不许吞掉再当成功。
 *      浏览器配额满、隐私模式禁用存储、磁盘只读 —— 这三种失败必须让调用方看得见，
 *      否则就是「用户以为存了，刷新后没了」。
 *   3. **可注入且缺不得**：装配层决定用哪个实现；**拿不到实现时启动即抛**
 *      （`StorageUnavailableError`），不允许「悄悄退回内存闭包」——
 *      内存闭包在 Web 上表现为「刷新即丢」，而这正是本轮要修的那类缺陷（#139 / #145-4 / #123）。
 *
 * 与既有抽象的关系：`apps/mobile/src/shell/adapters/storage.ts` 里的 `StorageLike` 是**同步**三方法，
 * 服务于「公告已读账 / 更新渠道」这类同进程同步读写；本契约是**异步**四方法（多一个 `keys()`），
 * 给需要枚举与真持久层的场景用。两者不合并：一个同步一个异步，合并会把同步调用点全改成 async。
 */
import type { SqliteDriverPort } from '../sqlite/driver.js'

/** 键值持久化的唯一契约面 */
export type KeyValueStore = {
  /** 读不到（键不存在）返回 `null`；**不把「读失败」伪装成 `null`**（读失败要 throw） */
  get(key: string): Promise<string | null>
  /** 写入；失败必须 throw（`StorageWriteError`） */
  set(key: string, value: string): Promise<void>
  /** 删除；键本就不存在不算失败 */
  remove(key: string): Promise<void>
  /** 枚举全部键（用于导出 / 迁移 / 诊断） */
  keys(): Promise<string[]>
}

/** 装配层拿不到任何持久化实现时抛这个（**不是**退回内存） */
export class StorageUnavailableError extends Error {
  readonly owner: string
  constructor(owner: string, detail?: string) {
    super(
      detail === undefined
        ? `持久化端口未装配：${owner}（既没有注入驱动也没有注入存储实现；不允许静默退回内存）`
        : `持久化端口未装配：${owner} —— ${detail}（不允许静默退回内存）`,
    )
    this.name = 'StorageUnavailableError'
    this.owner = owner
  }
}

/** 写入失败（配额满 / 隐私模式 / 只读盘 / SQL 错误）统一包成这个，保留原始错误 */
export class StorageWriteError extends Error {
  readonly key: string
  /** 原始异常（不叫 `cause`：`Error.cause` 是基类成员，同名要 override，这里刻意另起名） */
  readonly rawCause: unknown
  constructor(key: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`写入失败：${key} —— ${reason}`)
    this.name = 'StorageWriteError'
    this.key = key
    this.rawCause = cause
  }
}

/**
 * 装配点的**唯一**取用方式：拿到 `null` / `undefined` 就抛，绝不返回替身。
 * 这样「少接一根线」在启动那一刻就红，而不是等用户刷新后数据凭空消失。
 */
export const requireKeyValueStore = (
  store: KeyValueStore | null | undefined,
  owner: string,
): KeyValueStore => {
  if (store === null || store === undefined) {
    throw new StorageUnavailableError(owner)
  }
  return store
}

/** 供两个平台实现共用的写入包装：任何异常都转成 `StorageWriteError` 再抛（不吞） */
export const guardWrite = async (key: string, work: () => Promise<void>): Promise<void> => {
  try {
    await work()
  } catch (error) {
    throw new StorageWriteError(key, error)
  }
}

/**
 * 只在**装配层**用的驱动联合：Web 给 `localStorage` 面，原生给 sqlite 驱动。
 * 两个都不给 = 装配缺线 → `StorageUnavailableError`（见 `apps/mobile/src/shell/adapters/keyValueStoreRuntime.ts`）。
 */
export type KeyValueStoreBacking =
  | { readonly kind: 'web'; readonly area: WebStorageArea }
  | { readonly kind: 'sqlite'; readonly driver: SqliteDriverPort }

/** 宿主 Web Storage 的形状（`localStorage` 天然满足；本文件不取全局） */
export type WebStorageArea = {
  readonly length: number
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key(index: number): string | null
}
