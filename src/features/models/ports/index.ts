/**
 * F04 的端口集合。三个「外部事实」全部注入，模块内不 new 任何实现：
 *
 * - `ProviderCatalogPort`：渠道事实（真源 = `src/services/api/providers.ts` 的 spec + `config/`）。
 * - `CredentialsPort`：凭证安全槽（真源 = 平台安全存储适配层）。
 * - `ProbeTransportPort`：探测请求（真源 = 网络传输层）。
 *
 * 为什么不在这里 import 那几个实现：D01 要求跨模块只经公开入口，而 features 反过来依赖
 * services/api 会让「谁依赖谁」翻个面（§2.2 允许 Infrastructure → Feature 端口，不允许反向）。
 * 接线由 shell / 基础设施层完成，本模块因此可以用内存替身完整跑通（见 ports/fake.ts）。
 */
import type { ModelSelection, SourceFacts, SourceId } from '../domain/sourceFacts.js'

export type ProviderCatalogPort = {
  list(): Promise<readonly SourceFacts[]>
  /** 查不到就是 undefined：由 feature 决定报错，端口不替它编一个空来源 */
  get(sourceId: SourceId): Promise<SourceFacts | undefined>
}

/**
 * 凭证端口：**槽位就是来源 id**。
 *
 * 为什么每次读写都要指名来源：改造前所有渠道共用一把 Key（`chat-demo:api-key`），
 * 切渠道时 A 的 Key 会被带到 B 上——这既是串号，也是「用错凭证打错服务」的隐私问题。
 * 把来源放进方法签名，实现方就再也无法用「一个全局槽」蒙混过去。
 */
export type CredentialsPort = {
  read(sourceId: SourceId): Promise<string | null>
  write(sourceId: SourceId, secret: string): Promise<void>
  erase(sourceId: SourceId): Promise<void>
}

export type ProbeRequest = {
  readonly sourceId: SourceId
  readonly baseUrl: string
  readonly model: string
  readonly auth: string
  readonly protocol: string
  /** 该请求只允许带**这一个来源**的凭证；实现方不得跨来源复用 */
  readonly secret: string
}

export type ProbeTransportResult =
  | { readonly ok: true; readonly latencyMs: number }
  | { readonly ok: false; readonly reason: string }

export type ProbeTransportPort = {
  probe(request: ProbeRequest): Promise<ProbeTransportResult>
}

/** 「当前选择」的存放处。只有 models 写它；settings 不得再存一份（F10 契约） */
export type SelectionStorePort = {
  read(): Promise<ModelSelection | null>
  save(selection: ModelSelection): Promise<void>
}

export type ModelsDeps = {
  readonly catalog: ProviderCatalogPort
  readonly credentials: CredentialsPort
  readonly transport: ProbeTransportPort
  readonly selection: SelectionStorePort
  readonly readManagedModelIds?: (sourceId: SourceId) => Promise<readonly string[]>
}
