/**
 * W8-14：多账号 scope 隔离（B14 / 10 §5.6 的账户隔离面）。
 *
 * 为什么需要它：备份、恢复点、加解密缓存都落在「同一台设备」上，而账号可以切换、可以注销。
 * 少了这一层会出现三种真实失效：
 *   1. 账号 A 写下的归档被账号 B 看见 / 恢复 → 越权读取（B14）；
 *   2. 切账号时 A 的长任务（写备份、生成归档）还在跑，把 A 的字节写进 B 的键位 → 数据串味；
 *   3. 归档没有 scope 声明或读不出来时「随便挑一个」→ 把别人的数据当自己的恢复进来。
 *
 * 三件东西对应上面三条：
 *   - {@link createScopedArchive}：读写都必须落在当前活动 scope 上，跨 scope 直接抛错；
 *   - {@link createScopeController}：切账号 = epoch+1 且取消旧任务，旧任务再写就抛 `scope-cancelled`；
 *   - {@link assertScopeMatches} / {@link normalizeScopeId}：scope 未知（缺字段 / 空串 / 非字符串）
 *     一律拒绝，**绝不回落成某个默认账号**。
 *
 * 本模块不碰存储、不读时钟：物理分区由注入的端口负责，本层只负责「这段读写属于谁」的判定。
 */

/** 物理键里 scope 与名字的分隔符。写进物理键，因此两个账号的同名对象必然是两份字节。 */
export const SCOPED_KEY_SEPARATOR = '::'

/** 名字里不允许出现的字符：分隔符与路径分隔符（否则可以伪造另一个 scope 的物理键）。 */
const FORBIDDEN_NAME_CHARS: readonly string[] = [':', '/', '\\']

export type ScopeIsolationCode =
  /** 当前活动 scope 未知，或请求方给的 scope 为空 / 非字符串。 */
  | 'scope-unknown'
  /** 请求方给的 scope 与当前活动 scope 不一致：跨账号访问。 */
  | 'scope-mismatch'
  /** 任务所属的 scope 代已经过期（切过账号），不得继续写。 */
  | 'scope-cancelled'
  /** 键名非法（含分隔符 / 路径分隔符）：试图伪造别的分区的键。 */
  | 'scope-key-invalid'

export class ScopeIsolationError extends Error {
  readonly code: ScopeIsolationCode

  constructor(code: ScopeIsolationCode, detail: string) {
    super(`scope isolation (${code}): ${detail}`)
    this.name = 'ScopeIsolationError'
    this.code = code
  }
}

/**
 * scope 的规范化：只有「非空字符串」才算已知账号。
 * 返回 `null` 表示**判定不了** —— 调用方必须据此拒绝，不能填默认值。
 */
export const normalizeScopeId = (raw: unknown): string | null => {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

const requireScope = (raw: unknown, what: string): string => {
  const scope = normalizeScopeId(raw)
  if (scope === null) {
    throw new ScopeIsolationError('scope-unknown', `${what} does not identify an account scope`)
  }
  if (FORBIDDEN_NAME_CHARS.some((ch) => scope.includes(ch))) {
    throw new ScopeIsolationError('scope-key-invalid', `${what} contains a reserved character`)
  }
  return scope
}

const requireName = (raw: unknown): string => {
  if (typeof raw !== 'string') {
    throw new ScopeIsolationError('scope-key-invalid', 'storage key must be a string')
  }
  const name = raw.trim()
  if (name === '') {
    throw new ScopeIsolationError('scope-key-invalid', 'storage key must not be empty')
  }
  if (FORBIDDEN_NAME_CHARS.some((ch) => name.includes(ch))) {
    // 例：在当前 scope 下写 `acct-B/latest.bin`，若物理键只是字符串拼接就会落到 B 的分区里。
    throw new ScopeIsolationError('scope-key-invalid', 'storage key must not contain separators')
  }
  return name
}

/** 任务标签只用于诊断，不是物理键，因此不套用键名限制（诊断字符串里带冒号很正常）。 */
const requireLabel = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ScopeIsolationError('scope-key-invalid', 'task label must be a non-empty string')
  }
  return raw.trim()
}

/** 物理键：`<scope>::<name>`。端口实现用它做分区，两个账号的同名对象因此不可能互相覆盖。 */
export const scopedKey = (scopeId: unknown, name: unknown): string =>
  `${requireScope(scopeId, 'scopeId')}${SCOPED_KEY_SEPARATOR}${requireName(name)}`

/**
 * 判定「这份数据属于当前账号」。
 *
 * 两条都失败关闭：活动 scope 未知 → `scope-unknown`（不知道现在是谁，不能动任何数据）；
 * 归档没声明 scope → 同样 `scope-unknown`（旧备份无从判定，猜一个就是把别人的数据恢复进来）。
 */
export const assertScopeMatches = (
  declaredScope: unknown,
  activeScopeRaw: unknown,
  what = 'archive'
): string => {
  const active = normalizeScopeId(activeScopeRaw)
  if (active === null) {
    throw new ScopeIsolationError('scope-unknown', `active account scope is unknown; refusing to touch ${what}`)
  }
  const declared = normalizeScopeId(declaredScope)
  if (declared === null) {
    throw new ScopeIsolationError('scope-unknown', `${what} does not declare an account scope; refusing to guess`)
  }
  if (declared !== active) {
    throw new ScopeIsolationError('scope-mismatch', `${what} belongs to another account scope`)
  }
  return active
}

export type ScopeSnapshot = { scopeId: string | null; epoch: number }

export type ScopeTaskState = 'pending' | 'finished' | 'cancelled'

/**
 * 一次属于某个账号代的长任务（写备份 / 生成归档）。
 * `assertAlive()` 在每次落盘前后调用：切过账号就抛错，旧任务不许再写。
 */
export type ScopeTask = {
  readonly label: string
  readonly scopeId: string
  readonly epoch: number
  readonly state: ScopeTaskState
  assertAlive(): void
  /** 正常结束（幂等）；被取消的任务不会被这里「复活」。 */
  finish(): void
}

export type ScopeController = {
  /**
   * 切换活动账号：epoch+1 并取消所有未完成任务，返回被取消的数量。
   * 传 `null` 表示登出 / 未知 —— 之后任何 `begin` 都会失败关闭，直到再次给出已知账号。
   */
  activate(scopeId: unknown): { epoch: number; cancelled: number }
  current(): ScopeSnapshot
  /** 未知 scope 下不得起任务：没有账号归属的备份写下去，事后没人知道它属于谁。 */
  begin(label: string): ScopeTask
  pending(): number
}

type TaskRecord = {
  label: string
  scopeId: string
  epoch: number
  state: ScopeTaskState
}

/**
 * 创建 scope 控制器。
 *
 * 为什么用 epoch 而不只比 scopeId：同一个账号也可能要求「重新开始」（重新登录 / 重试）。
 * 只比账号会出现「上一轮遗留的写任务在新一轮里继续写同一份归档」—— 结果是一份新旧混合的备份。
 * epoch 让「任何一次 activate」都把之前未完成的工作判死。
 */
export const createScopeController = (): ScopeController => {
  let activeScope: string | null = null
  let epoch = 0
  const tasks = new Set<TaskRecord>()

  return {
    activate(scopeId: unknown): { epoch: number; cancelled: number } {
      const next = normalizeScopeId(scopeId)
      epoch += 1
      activeScope = next
      let cancelled = 0
      for (const record of tasks) {
        if (record.state === 'pending') {
          record.state = 'cancelled'
          cancelled += 1
        }
      }
      // 已完成 / 已取消的记录都不再需要，清空让集合大小有界。
      tasks.clear()
      return { epoch, cancelled }
    },
    current(): ScopeSnapshot {
      return { scopeId: activeScope, epoch }
    },
    begin(label: string): ScopeTask {
      const scopeId = requireScope(activeScope, 'active scope')
      const record: TaskRecord = { label: requireLabel(label), scopeId, epoch, state: 'pending' }
      tasks.add(record)
      const taskEpoch = record.epoch
      return {
        label: record.label,
        scopeId,
        epoch: taskEpoch,
        get state(): ScopeTaskState {
          return record.state
        },
        assertAlive(): void {
          if (record.state !== 'pending') {
            throw new ScopeIsolationError('scope-cancelled', `task ${record.label} is ${record.state}`)
          }
          if (scopeId !== activeScope || taskEpoch !== epoch) {
            throw new ScopeIsolationError('scope-cancelled', `task ${record.label} belongs to a stale account generation`)
          }
        },
        finish(): void {
          if (record.state === 'pending') {
            record.state = 'finished'
            tasks.delete(record)
          }
        },
      }
    },
    pending(): number {
      let count = 0
      for (const record of tasks) {
        if (record.state === 'pending') {
          count += 1
        }
      }
      return count
    },
  }
}

/**
 * 备份 / 缓存的物理存取端口。实现方按 `scopeId` 分目录（或分表）：
 * 本层负责判定「谁可以访问」，端口负责「存到哪个分区」，两者都不许省。
 */
export interface ScopedArchivePort {
  read(scopeId: string, name: string): Promise<Uint8Array | undefined>
  write(scopeId: string, name: string, bytes: Uint8Array): Promise<void>
  remove(scopeId: string, name: string): Promise<void>
  list(scopeId: string): Promise<readonly string[]>
}

export type ScopedArchiveDeps = {
  /** 当前活动 scope（返回未知即视为「不知道现在是谁」）。 */
  activeScope: () => unknown
  /** 可选：登记写任务，切账号时取消。长任务（整代备份）必须给，否则切账号后仍会写到底。 */
  controller?: ScopeController
}

export type ScopedArchive = {
  /** 当前活动 scope；未知时抛 `scope-unknown`。 */
  scopeId(): string
  read(name: string): Promise<Uint8Array | undefined>
  write(name: string, bytes: Uint8Array): Promise<void>
  remove(name: string): Promise<void>
  list(): Promise<readonly string[]>
  /** 显式声明归属的读取入口：跨 scope 一律 `scope-mismatch`（B14 的越权读取面）。 */
  readAs(scopeId: unknown, name: string): Promise<Uint8Array | undefined>
  /** 显式声明归属的删除入口：跨 scope 一律拒绝（否则一个账号能删另一个账号的备份）。 */
  removeAs(scopeId: unknown, name: string): Promise<void>
}

/**
 * 创建按账号隔离的归档视图。
 *
 * 每个方法都先问「现在是谁」再动手：把 scope 判定放在本层而不是散在调用点，
 * 是因为漏一处就等于没有隔离 —— 而漏的那一处通常正好是「越权读取」那条路径。
 */
export const createScopedArchive = (port: ScopedArchivePort, deps: ScopedArchiveDeps): ScopedArchive => {
  const active = (): string => requireScope(deps.activeScope(), 'active scope')

  const writeScoped = async (scopeId: string, name: string, bytes: Uint8Array): Promise<void> => {
    const task = deps.controller?.begin(`write:${name}`)
    try {
      await port.write(scopeId, name, bytes)
      // 写完之后再确认一次归属：写到一半被切账号时，这份字节可能已经落到旧分区，
      // 调用方不能把它当成「当前账号的备份写成功了」。
      task?.assertAlive()
    } finally {
      task?.finish()
    }
  }

  return {
    scopeId(): string {
      return active()
    },
    async read(name: string): Promise<Uint8Array | undefined> {
      const scope = active()
      return port.read(scope, requireName(name))
    },
    async write(name: string, bytes: Uint8Array): Promise<void> {
      const scope = active()
      await writeScoped(scope, requireName(name), bytes)
    },
    async remove(name: string): Promise<void> {
      const scope = active()
      await port.remove(scope, requireName(name))
    },
    async list(): Promise<readonly string[]> {
      const scope = active()
      return [...(await port.list(scope))]
    },
    async readAs(scopeId: unknown, name: string): Promise<Uint8Array | undefined> {
      const scope = assertScopeMatches(scopeId, deps.activeScope(), `archive ${String(name)}`)
      return port.read(scope, requireName(name))
    },
    async removeAs(scopeId: unknown, name: string): Promise<void> {
      const scope = assertScopeMatches(scopeId, deps.activeScope(), `archive ${String(name)}`)
      await port.remove(scope, requireName(name))
    },
  }
}
