import { BRIDGE_TARGET_SCHEMA_VERSION } from '../../migration/bridge/types.js'
import {
  SqliteError,
  type SqlParams,
  type SqlRow,
  type SqliteDriverPort,
  type SqliteRunResult,
  type SqliteStatement,
  type SqliteTransactionScope,
} from './driver.js'
import { createWriteQueue, type WritePriority } from './writeQueue.js'
import {
  WaSqliteOpenError,
  deserializeWaError,
  serializeWaError,
  validateSqlParams,
  type WaSqliteBackend,
  type WaSqliteOpenInfo,
  type WaSqliteRpcCommand,
  type WaSqliteRpcRequest,
  type WaSqliteRpcResponse,
  type WaSqliteVfsKind,
} from './waSqliteProtocol.js'

export type { WaSqliteBackend, WaSqliteOpenInfo, WaSqliteVfsKind } from './waSqliteProtocol.js'
export { WaSqliteOpenError } from './waSqliteProtocol.js'

export const WA_SQLITE_USER_VERSION: number = BRIDGE_TARGET_SCHEMA_VERSION
const DEFAULT_TX_LEASE_MS = 30_000
const FOLLOWER_RPC_TIMEOUT_MS = 15_000

export interface WorkerLike {
  postMessage(message: WaSqliteRpcRequest): void
  addEventListener(type: 'message', listener: (event: { data: WaSqliteRpcResponse }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: WaSqliteRpcResponse }) => void): void
  terminate(): void
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  close(): void
}

export interface NavigatorLocksLike {
  request<T>(
    name: string,
    options: { readonly mode?: 'exclusive' | 'shared'; readonly ifAvailable?: boolean },
    callback: (lock: unknown | null) => Promise<T>,
  ): Promise<T>
}

export interface WaSqliteDriverOptions {
  readonly databaseName: string
  readonly expectInitialized?: boolean
  readonly preferredVfs?: WaSqliteVfsKind
  readonly transactionLeaseMs?: number
  readonly createWorker?: () => WorkerLike
  readonly createBackend?: () => WaSqliteBackend
  readonly locks?: NavigatorLocksLike | null
  readonly createChannel?: (name: string) => BroadcastChannelLike | null
}

export type WaSqliteDriverHandle = SqliteDriverPort & {
  readonly openInfo: WaSqliteOpenInfo
}

const defaultLocks = (): NavigatorLocksLike | null => {
  const nav = (globalThis as { navigator?: { locks?: NavigatorLocksLike } }).navigator
  return nav?.locks && typeof nav.locks.request === 'function' ? nav.locks : null
}

const defaultCreateChannel = (name: string): BroadcastChannelLike | null => {
  const Ctor = (globalThis as { BroadcastChannel?: new (n: string) => BroadcastChannelLike }).BroadcastChannel
  return typeof Ctor === 'function' ? new Ctor(name) : null
}

const defaultCreateWorker = (): WorkerLike => {
  const WorkerCtor = (globalThis as { Worker?: new (url: URL, opts: { type: 'module' }) => WorkerLike }).Worker
  if (typeof WorkerCtor !== 'function') {
    throw new WaSqliteOpenError('open', '当前宿主不支持 Web Worker，且未注入 createBackend')
  }
  return new WorkerCtor(new URL('./waSqliteWorkerRuntime.js', import.meta.url), { type: 'module' })
}

export const createWorkerRpcBackend = (
  spawnWorker: () => WorkerLike,
  tabId: string,
): WaSqliteBackend => {
  const worker = spawnWorker()
  let reqSeq = 0
  let terminated = false
  const inflight = new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()

  const onMessage = (event: { data: WaSqliteRpcResponse }): void => {
    const msg = event.data
    if (!msg || typeof msg.id !== 'string') return
    const pending = inflight.get(msg.id)
    if (!pending) return
    inflight.delete(msg.id)
    if (msg.ok) {
      pending.resolve(msg.value)
    } else {
      pending.reject(deserializeWaError(msg.error))
    }
  }

  worker.addEventListener('message', onMessage)

  const call = <T>(command: WaSqliteRpcCommand): Promise<T> => {
    if (terminated) {
      return Promise.reject(new SqliteError('driver-closed', 'Worker 已终止'))
    }
    reqSeq += 1
    const id = `${tabId}-w-${reqSeq}`
    return new Promise<T>((resolve, reject) => {
      inflight.set(id, { resolve: resolve as (v: unknown) => void, reject })
      worker.postMessage({ id, senderTabId: tabId, command })
    })
  }

  return {
    open: (input) => call<WaSqliteOpenInfo>(input),
    exec: (sql, txToken) => call<null>({ op: 'exec', sql, ...(txToken ? { txToken } : {}) }).then(() => undefined),
    run: (sql, params, txToken) =>
      call<SqliteRunResult>({ op: 'run', sql, params, ...(txToken ? { txToken } : {}) }),
    all: (sql, params, txToken) =>
      call<SqlRow[]>({ op: 'all', sql, params, ...(txToken ? { txToken } : {}) }),
    beginTx: (txToken, leaseMs) => call<null>({ op: 'beginTx', txToken, leaseMs }).then(() => undefined),
    commitTx: (txToken) => call<null>({ op: 'commitTx', txToken }).then(() => undefined),
    rollbackTx: (txToken) => call<null>({ op: 'rollbackTx', txToken }).then(() => undefined),
    async close() {
      if (terminated) return
      try {
        await call<null>({ op: 'close' })
      } finally {
        terminated = true
        worker.removeEventListener('message', onMessage)
        worker.terminate()
        for (const [, waiter] of inflight) {
          waiter.reject(new SqliteError('driver-closed', 'Worker 已关闭'))
        }
        inflight.clear()
      }
    },
  }
}

type BusPacket =
  | { readonly kind: 'rpc-req'; readonly request: WaSqliteRpcRequest }
  | { readonly kind: 'rpc-res'; readonly targetTabId: string; readonly response: WaSqliteRpcResponse }
  | { readonly kind: 'leader-ready'; readonly leaderTabId: string }

export const createMultiTabCoordinatedBackend = (options: {
  readonly databaseName: string
  readonly openCommand: Extract<WaSqliteRpcCommand, { op: 'open' }>
  readonly createLocalBackend: () => WaSqliteBackend
  readonly locks: NavigatorLocksLike | null
  readonly createChannel: (name: string) => BroadcastChannelLike | null
  readonly followerTimeoutMs?: number
}): { readonly backend: WaSqliteBackend; readonly waitInitialOpen: () => Promise<WaSqliteOpenInfo> } => {
  const tabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const lockName = `jingluo:wasqlite:leader:${options.databaseName}`
  const channel = options.createChannel(`jingluo:wasqlite:bus:${options.databaseName}`)
  const timeoutMs = options.followerTimeoutMs ?? FOLLOWER_RPC_TIMEOUT_MS

  if (!options.locks || !channel) {
    const direct = options.createLocalBackend()
    return { backend: direct, waitInitialOpen: () => direct.open(options.openCommand) }
  }

  let localLeaderBackend: WaSqliteBackend | null = null
  let releaseLeaderLock: (() => void) | null = null
  let disposed = false
  let rpcSeq = 0
  let leaderBootPromise: Promise<WaSqliteOpenInfo> | null = null

  const pendingRemote = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()

  const dispatchCommandAsLeader = async (
    backend: WaSqliteBackend,
    cmd: WaSqliteRpcCommand,
  ): Promise<unknown> => {
    switch (cmd.op) {
      case 'open':
        return backend.open(cmd)
      case 'exec':
        return backend.exec(cmd.sql, cmd.txToken)
      case 'run':
        return backend.run(cmd.sql, cmd.params, cmd.txToken)
      case 'all':
        return backend.all(cmd.sql, cmd.params, cmd.txToken)
      case 'beginTx':
        return backend.beginTx(cmd.txToken, cmd.leaseMs)
      case 'commitTx':
        return backend.commitTx(cmd.txToken)
      case 'rollbackTx':
        return backend.rollbackTx(cmd.txToken)
      case 'close':
        return null
    }
  }

  const onBusMessage = (event: { data: unknown }): void => {
    const packet = event.data as BusPacket | null
    if (!packet || typeof packet !== 'object') return

    if (packet.kind === 'rpc-req' && localLeaderBackend !== null) {
      const leader = localLeaderBackend
      const req = packet.request
      void dispatchCommandAsLeader(leader, req.command)
        .then((value) => {
          channel.postMessage({
            kind: 'rpc-res',
            targetTabId: req.senderTabId,
            response: { id: req.id, ok: true, value },
          } satisfies BusPacket)
        })
        .catch((err: unknown) => {
          channel.postMessage({
            kind: 'rpc-res',
            targetTabId: req.senderTabId,
            response: { id: req.id, ok: false, error: serializeWaError(err) },
          } satisfies BusPacket)
        })
      return
    }

    if (packet.kind === 'rpc-res' && packet.targetTabId === tabId) {
      const waiter = pendingRemote.get(packet.response.id)
      if (!waiter) return
      clearTimeout(waiter.timer)
      pendingRemote.delete(packet.response.id)
      if (packet.response.ok) {
        waiter.resolve(packet.response.value)
      } else {
        waiter.reject(deserializeWaError(packet.response.error))
      }
    }
  }

  channel.addEventListener('message', onBusMessage)

  const startLeaderElection = (): void => {
    void options.locks!
      .request(lockName, { mode: 'exclusive' }, async () => {
        if (disposed) return
        const backend = options.createLocalBackend()
        leaderBootPromise = backend.open(options.openCommand)
        try {
          await leaderBootPromise
          localLeaderBackend = backend
          channel.postMessage({ kind: 'leader-ready', leaderTabId: tabId } satisfies BusPacket)
          await new Promise<void>((resolve) => {
            releaseLeaderLock = resolve
            if (disposed) resolve()
          })
        } finally {
          localLeaderBackend = null
          leaderBootPromise = null
          await backend.close().catch(() => undefined)
        }
      })
      .catch(() => undefined)
  }

  startLeaderElection()

  const callViaCoordinator = async <T>(command: WaSqliteRpcCommand, retriesLeft = 2): Promise<T> => {
    if (disposed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
    if (leaderBootPromise !== null && localLeaderBackend === null) {
      await leaderBootPromise
    }
    if (localLeaderBackend !== null) {
      return (await dispatchCommandAsLeader(localLeaderBackend, command)) as T
    }

    rpcSeq += 1
    const id = `${tabId}-rpc-${rpcSeq}`
    try {
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRemote.delete(id)
          reject(new Error('follower-rpc-timeout'))
        }, timeoutMs)
        pendingRemote.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
        channel.postMessage({
          kind: 'rpc-req',
          request: { id, senderTabId: tabId, command },
        } satisfies BusPacket)
      })
    } catch (error) {
      if (retriesLeft > 0 && error instanceof Error && error.message === 'follower-rpc-timeout') {
        return callViaCoordinator<T>(command, retriesLeft - 1)
      }
      throw error
    }
  }

  const backend: WaSqliteBackend = {
    open: (input) => callViaCoordinator<WaSqliteOpenInfo>(input),
    exec: (sql, txToken) =>
      callViaCoordinator<null>({ op: 'exec', sql, ...(txToken ? { txToken } : {}) }).then(() => undefined),
    run: (sql, params, txToken) =>
      callViaCoordinator<SqliteRunResult>({ op: 'run', sql, params, ...(txToken ? { txToken } : {}) }),
    all: (sql, params, txToken) =>
      callViaCoordinator<SqlRow[]>({ op: 'all', sql, params, ...(txToken ? { txToken } : {}) }),
    beginTx: (txToken, leaseMs) =>
      callViaCoordinator<null>({ op: 'beginTx', txToken, leaseMs }).then(() => undefined),
    commitTx: (txToken) => callViaCoordinator<null>({ op: 'commitTx', txToken }).then(() => undefined),
    rollbackTx: (txToken) => callViaCoordinator<null>({ op: 'rollbackTx', txToken }).then(() => undefined),
    async close() {
      if (disposed) return
      disposed = true
      channel.removeEventListener('message', onBusMessage)
      channel.close()
      for (const [, waiter] of pendingRemote) {
        clearTimeout(waiter.timer)
        waiter.reject(new SqliteError('driver-closed', '客户端已关闭'))
      }
      pendingRemote.clear()
      releaseLeaderLock?.()
    },
  }

  return {
    backend,
    waitInitialOpen: () => backend.open(options.openCommand),
  }
}

export const createWaSqliteDriver = async (
  options: WaSqliteDriverOptions,
): Promise<WaSqliteDriverHandle> => {
  if (!options.databaseName || options.databaseName.trim() === '') {
    throw new WaSqliteOpenError('open', 'databaseName 不能为空')
  }

  const leaseMs = options.transactionLeaseMs ?? DEFAULT_TX_LEASE_MS
  const openCommand: Extract<WaSqliteRpcCommand, { op: 'open' }> = {
    op: 'open',
    databaseName: options.databaseName,
    targetUserVersion: WA_SQLITE_USER_VERSION,
    ...(options.expectInitialized === undefined ? {} : { expectInitialized: options.expectInitialized }),
    ...(options.preferredVfs === undefined ? {} : { preferredVfs: options.preferredVfs }),
  }

  const createLocalBackend =
    options.createBackend ??
    (() => createWorkerRpcBackend(options.createWorker ?? defaultCreateWorker, `local-${Date.now()}`))

  const useCoordinator =
    options.createBackend === undefined || (options.locks !== undefined && options.locks !== null)

  const coordinated = !useCoordinator
    ? { backend: createLocalBackend(), waitInitialOpen: undefined }
    : createMultiTabCoordinatedBackend({
        databaseName: options.databaseName,
        openCommand,
        createLocalBackend,
        locks: options.locks === undefined ? defaultLocks() : options.locks,
        createChannel: options.createChannel ?? defaultCreateChannel,
      })

  const backend = coordinated.backend
  let openInfo: WaSqliteOpenInfo
  try {
    openInfo = coordinated.waitInitialOpen
      ? await coordinated.waitInitialOpen()
      : await backend.open(openCommand)
  } catch (error) {
    await backend.close().catch(() => undefined)
    throw error
  }

  let closed = false
  let txCounter = 0
  const writeQueue = createWriteQueue()

  const assertOpen = (): void => {
    if (closed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
  }

  const retryBusy = async <T>(op: () => Promise<T>): Promise<T> => {
    const delays = [12, 30, 70, 150]
    for (let attempt = 0; ; attempt += 1) {
      assertOpen()
      try {
        return await op()
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const code = (error as { code?: unknown } | null)?.code
        const transientBusy =
          code === 'busy' ||
          code === 'locked' ||
          /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
        if (!transientBusy || closed || attempt >= delays.length) {
          throw error
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]))
      }
    }
  }

  const buildStatement = (
    sql: string,
    getTxToken: (() => string) | null,
  ): SqliteStatement => {
    const resolveToken = (): string | undefined => {
      assertOpen()
      return getTxToken ? getTxToken() : undefined
    }

    const run = async (params: SqlParams = []): Promise<SqliteRunResult> => {
      const validParams = validateSqlParams(params)
      const token = resolveToken()
      if (token !== undefined) {
        return retryBusy(() => backend.run(sql, validParams, token))
      }
      const release = await writeQueue.acquire('urgent')
      try {
        return await retryBusy(() => backend.run(sql, validParams))
      } finally {
        release()
      }
    }

    const all = async (params: SqlParams = []): Promise<SqlRow[]> => {
      const validParams = validateSqlParams(params)
      const token = resolveToken()
      if (token !== undefined) {
        return retryBusy(() => backend.all(sql, validParams, token))
      }
      const release = await writeQueue.acquire('urgent')
      try {
        return await retryBusy(() => backend.all(sql, validParams))
      } finally {
        release()
      }
    }

    return {
      sql,
      run,
      all,
      get: async (params: SqlParams = []): Promise<SqlRow | undefined> => {
        const rows = await all(params)
        return rows[0]
      },
    }
  }

  const exec: SqliteDriverPort['exec'] = async (sql) => {
    assertOpen()
    const release = await writeQueue.acquire('urgent')
    try {
      await retryBusy(() => backend.exec(sql))
    } finally {
      release()
    }
  }

  const prepare: SqliteDriverPort['prepare'] = async (sql) => {
    assertOpen()
    return buildStatement(sql, null)
  }

  const transaction: SqliteDriverPort['transaction'] = async <T>(
    work: (tx: SqliteTransactionScope) => Promise<T>,
    scheduling: { readonly priority?: WritePriority } = {},
  ): Promise<T> => {
    assertOpen()
    const release = await writeQueue.acquire(scheduling.priority ?? 'urgent')
    try {
      assertOpen()
      txCounter += 1
      const txToken = `tx-${Date.now()}-${txCounter}`
      let active = true
      const requireActiveToken = (): string => {
        if (!active) {
          throw new SqliteError('state-transaction', '事务作用域已结束：禁止在 transaction() 返回后继续调用 tx 句柄')
        }
        return txToken
      }

      const scope: SqliteTransactionScope = {
        exec: async (sql: string) => {
          const token = requireActiveToken()
          await backend.exec(sql, token)
        },
        prepare: async (sql: string) => {
          requireActiveToken()
          return buildStatement(sql, requireActiveToken)
        },
      }

      await backend.beginTx(txToken, leaseMs)
      let result: T
      try {
        result = await work(scope)
      } catch (workError) {
        active = false
        await backend.rollbackTx(txToken).catch(() => undefined)
        throw workError
      }
      active = false
      await backend.commitTx(txToken)
      return result
    } finally {
      release()
    }
  }

  const close: SqliteDriverPort['close'] = async () => {
    if (closed) return
    await writeQueue.close()
    closed = true
    await backend.close()
  }

  return {
    openInfo,
    exec,
    prepare,
    transaction,
    close,
  }
}
