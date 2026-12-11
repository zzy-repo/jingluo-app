/**
 * SecureCredential（W4-G）：把**一个凭据**从旧明文位置搬到 `SecureStorePort` 后面，
 * 并给上层留一个**同步读口**。
 *
 * 为什么不是「直接把端口接到调用点」：`getApiKey()` 在请求路径上每发一次消息都要读一次，
 * 调用方（`api/client.ts`、`ours/*` 传输层、设置页）全是同步的；改成 async 会外溢到几十个调用点，
 * 而且失败语义会变成「读不到就当没配」。所以这里是「**同步内存镜像 + 异步持久化**」：
 * `read()` 永远同步，介质里的值是镜像的来源。
 *
 * 三条硬口径（对应 W4-G 验收）：
 *
 * 1. **可重入**：`migrate()` 可以跑任意多次（含并发），第二次起只是重新确认一遍 ——
 *    结果一致、不重复写、不复活明文。
 * 2. **失败关闭**：迁移任何一步失败都**不动**旧值。旧明文原样留在原处，`read()` 继续读它，
 *    用户不会「Key 丢了」；失败经 {@link CredentialMigrationResult} 如实上报（不静默吞掉）。
 *    唯一允许清明文的前提是「介质读回来确认过了」。
 * 3. **介质诚实**：{@link SecureBackend.protection} 是 `'plain-storage'` 时，介质本身**不比
 *    localStorage 强** —— Web 适配器就是把值写到同一个 localStorage 的另一个 key，Android 今天
 *    也没有 Keystore 适配器（见 `secureStoreSelection.ts` 的文件头）。这种情况下本模块不假装加固：
 *    它照旧写一份**明文本地镜像**（旧读点 / 回退旧版本还能读到），并把这件事在
 *    {@link SecureCredential.mirrorsPlaintext} 上如实暴露出来。只有介质换成 OS 托管
 *    （Keystore / Keychain）之后，「明文不再落盘」才真的成立。
 */
import {
  assertSecureKey,
  classifyStorageFault,
  type SecureStoreErrorKind,
  type SecureStorePort,
} from './secureStore.js'

/** 旧明文的读写面（Web / Android 上就是 localStorage）。实现必须自己吞掉存储异常。 */
export interface LegacyTextStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/**
 * 介质自身的保护级别：
 * - `plain-storage`：与旧明文存储同一档（WebView localStorage / 内存 fake）——今天的全部现实情况；
 * - `os-protected`：由 OS 托管（Android Keystore / iOS Keychain）——本机没有实现，见 w4-g 报告。
 */
export type SecureProtection = 'plain-storage' | 'os-protected'

export interface SecureBackend {
  port: SecureStorePort
  protection: SecureProtection
  /** 介质名，只用于状态展示与报告，**不参与任何判定** */
  name: string
}

export type CredentialMigrationStatus =
  /** 还没跑过 */
  | 'idle'
  /** 把旧明文写进介质、并清掉了明文残留 */
  | 'migrated'
  /** 明文还在、介质里已经是同一个值：只补清明文 */
  | 'already-migrated'
  /** 没有明文可迁，介质里有值：镜像从介质恢复 */
  | 'hydrated'
  /** 两头都没有 */
  | 'empty'
  /** 失败关闭：旧值原样留着，见 kind */
  | 'failed'
  /** 迁移过程中有更新的写入：本次结论作废，以新写入为准 */
  | 'superseded'

/** 迁移失败的分类：端口的 kind，外加「写进去了但读不回来」 */
export type CredentialFailureKind = SecureStoreErrorKind | 'verify-mismatch'

export interface CredentialMigrationResult {
  status: CredentialMigrationStatus
  kind?: CredentialFailureKind
  error?: unknown
  /** true = 旧明文还在原处（我们没动它）。这不是副作用，是「失败关闭」的证据。 */
  legacyRetained?: boolean
}

export type SecureCredentialOptions = {
  backend: SecureBackend
  /** 介质里的逻辑 key（与旧明文的 key 是两个名字：一个是新位置，一个是迁移来源 / 兼容镜像） */
  secureKey: string
  /** 旧明文位置（Web / Android 上是 localStorage 的 key） */
  legacyKey: string
  /** 旧明文面；null = 这个宿主没有旧值可迁 */
  legacy: LegacyTextStore | null
  /** 每次写入 / 迁移的结论都回调一次（用于诊断登记；回调自身抛错不影响主流程） */
  onResult?: (result: CredentialMigrationResult) => void
}

export interface SecureCredential {
  /**
   * 同步读。介质不比明文强时明文本地镜像优先（= 改动前的语义「存储里是什么就读到什么」），
   * 否则内存镜像优先；两者都没有返回空串。
   */
  read(): string
  /** 同步写：镜像与本 tick 可见的镜像副本立刻生效，介质异步落地；空串 = 清除 */
  write(value: string): void
  /** 一次性迁移（可重入、失败关闭） */
  migrate(): Promise<CredentialMigrationResult>
  /** 最近一次结论（初始 `idle`） */
  last(): CredentialMigrationResult
  backend(): SecureBackend
  /** 明文本地镜像是否还在写（= 介质不比明文强）。界面 / 报告必须如实读它，不许当加固讲。 */
  mirrorsPlaintext(): boolean
  /** 等最后一次写入落地（失败已在 onResult 报过，这里不再抛） */
  flush(): Promise<void>
}

export const createSecureCredential = (options: SecureCredentialOptions): SecureCredential => {
  const { backend, legacy } = options
  const secureKey = assertSecureKey(options.secureKey)
  const legacyKey = assertSecureKey(options.legacyKey)
  const { port } = backend
  const mirrors = backend.protection === 'plain-storage'

  /** 同步镜像：null = 还没从介质读到 / 还没写过（此时 read() 回落读旧明文） */
  let cache: string | null = null
  /** 写入自增号：迁移途中有更新的写入时，迁移不许覆盖它 */
  let writes = 0
  let lastResult: CredentialMigrationResult = { status: 'idle' }
  let lastWrite: Promise<void> = Promise.resolve()

  const readLegacy = (): string | null => {
    if (!legacy) {
      return null
    }
    try {
      return legacy.getItem(legacyKey)
    } catch {
      // 旧介质不可用（无痕 / 配额满）：当作没有旧值，与改动前「读不到就当没配」同一口径
      return null
    }
  }

  const writeLegacy = (value: string | null): void => {
    if (!legacy) {
      return
    }
    try {
      if (value === null) {
        legacy.removeItem(legacyKey)
      } else {
        legacy.setItem(legacyKey, value)
      }
    } catch {
      // 同 readLegacy：旧介质不可用时只在内存里生效
    }
  }

  const settle = (result: CredentialMigrationResult): CredentialMigrationResult => {
    lastResult = result
    if (options.onResult) {
      try {
        options.onResult(result)
      } catch {
        // 回调只负责登记，不是流程的一部分
      }
    }
    return result
  }

  const failure = (
    kind: CredentialFailureKind,
    error: unknown,
    legacyRetained: boolean
  ): CredentialMigrationResult => settle({ status: 'failed', kind, error, legacyRetained })

  /** 写一次介质并回读校验：返回失败结论，或 null 表示「介质确认存下了」 */
  const persist = async (value: string): Promise<CredentialMigrationResult | null> => {
    try {
      if (value === '') {
        await port.remove(secureKey)
        return null
      }
      await port.set(secureKey, value)
      // 回读：介质说成功、却读不回来（故障注入 / 加密坏了）时不能当成功 —— 否则明文会被清掉
      const readBack = await port.get(secureKey)
      return readBack === value ? null : failure('verify-mismatch', undefined, mirrors)
    } catch (error) {
      return failure(classifyStorageFault(error).kind, error, mirrors)
    }
  }

  const write = (value: string): void => {
    cache = value
    writes += 1
    // 镜像**同步**写：同一个 tick 里的旧读点（以及回退旧版本的安装）读到的是同一把 Key。
    // 介质是 OS 托管时不写镜像，并把历史明文残留一并清掉。
    writeLegacy(mirrors && value !== '' ? value : null)
    lastWrite = persist(value).then(() => undefined)
  }

  const migrate = async (): Promise<CredentialMigrationResult> => {
    const stamp = writes
    const plain = readLegacy()
    let stored: string | null = null
    try {
      stored = await port.get(secureKey)
    } catch (error) {
      const kind = classifyStorageFault(error).kind
      // 唯一的自愈分支：介质里的值损坏、而旧明文还在 —— 用旧明文把介质重写一遍就能恢复
      if (!(kind === 'corrupt' && plain !== null && plain !== '')) {
        return failure(kind, error, plain !== null)
      }
      stored = null
    }
    if (writes !== stamp) {
      return settle({ status: 'superseded' })
    }
    if (plain !== null && plain !== '') {
      if (stored !== plain) {
        const fault = await persist(plain)
        if (fault !== null) {
          // 失败关闭：写不进介质就**不动**旧明文，read() 继续读得到，用户不会丢 Key
          return fault
        }
      }
      if (writes !== stamp) {
        return settle({ status: 'superseded' })
      }
      // 介质确认读得回来，才允许清明文残留
      writeLegacy(null)
      cache = plain
      return settle({ status: stored === plain ? 'already-migrated' : 'migrated' })
    }
    if (stored !== null) {
      cache = stored
      return settle({ status: 'hydrated' })
    }
    return settle({ status: 'empty' })
  }

  return {
    /**
     * 同步读。两个来源，按介质强弱决定谁优先：
     * - 介质不比明文强（`mirrors`）：**明文本地镜像优先** —— 这就是改动前的语义
     *   「存储里是什么就读到什么」：老版本回写、导入/迁移直接写键、用户手工改，一律照样生效；
     * - 介质是 OS 托管（`!mirrors`）：内存镜像优先，明文根本不参与（写了也立刻被清）。
     * 两者都没有才是空串。
     */
    read: () => {
      const plain = readLegacy()
      if (mirrors && plain !== null) {
        return plain
      }
      return cache ?? plain ?? ''
    },
    write,
    migrate,
    last: () => lastResult,
    backend: () => backend,
    mirrorsPlaintext: () => mirrors,
    flush: () => lastWrite,
  }
}
