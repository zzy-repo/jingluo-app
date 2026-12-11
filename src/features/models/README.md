# F04 models（模型来源 / 探测 / 选择 / 能力矩阵）

逻辑模块：目录 + 公开 `index.ts`。**不含 UI，不碰 DOM / idb / 网络实现**，全部经端口注入。

## owner（负责人）

W8-07。渠道常量与能力矩阵的真源在 `services/api/providers.ts`，本文件只记录「谁是事实的所有者」——
两边口径冲突时以本文件 + 05 §4 F04 行为准，改一边必须同步另一边。

## 公开 API

| 用例 | 入口 | 说明 |
| --- | --- | --- |
| 列出来源 | `listSources(deps)` | 来源 + 是否已有凭证 + 能力位名字；**不回传 Key 真值** |
| 探测 | `probe(deps, {sourceId, model?, baseUrl?})` | 只用该来源自己的凭证；缺凭证 → 抛 `credential-missing` |
| 选择 | `select(deps, {sourceId, model?, baseUrl?})` | 校验事实 → 解析目标 → 落库（唯一一份当前选择） |
| 能力矩阵 | `resolveCapabilities(deps, sourceId)` + `capabilityOf` | 原样回传目录里的矩阵；缺键 = 不支持 |

错误码：`source-unknown` / `credential-missing` / `field-not-allowed` / `field-required`（`ModelsError.code`）。

W13-03 追加的三块纯领域逻辑（`domain/`，无 UI、无网络、无时钟）：

| 能力 | 入口 | 说明 |
| --- | --- | --- |
| 托管 Key 对齐 | `planAlign` + `managedKeyReducer` + `managedKeyView` | 内置服务的 Key 由服务端下发：状态里只有后 4 位（`keyTail`），`showKeyField` 恒为 `false`；失败先自动重试一次，仍失败落到 `retryable-failed`（可见可重试） |
| 三行手风琴 | `accordionReducer` + `subPageOf` + `rowsView` | 内置 / 第三方 / DeepSeek 官方三行，点行才进子页；草稿按行保存，切源不丢数据；`showKeySection('builtin')` 恒 `false` |
| 协议自动适配 | `detectProtocol`（五档）+ `probePolicy` + `commitProbeResult` + `applyProtocolChange` | 主机含 `anthropic` → 模型 `claude*` → 上次缓存 → 既有配置 → 兜底 OpenAI 兼容；发送链路零网络，只有进第三方子页才探一次（≤3s、同址一次），失败不改配置不落缓存 |

## 数据归属（谁拥有哪个事实）

| 事实 | 归属 | 本模块的角色 |
| --- | --- | --- |
| 渠道清单、协议、鉴权方式、能力位 `caps` | `src/services/api/providers.ts`（`ProviderSpec`） | **只读**，经 `ProviderCatalogPort` 传入；不复制任何常量 |
| 端点 / 身份 / 兼容基线 | `config/endpoints.json`、`config/appIdentity.json`、`config/compat.json` | 只读，同样经目录端口透传 |
| API Key 真值 | 平台安全存储适配层（`SecureStore` 那一条线） | 经 `CredentialsPort` **按来源分槽**读写；模块内不缓存、不外传 |
| **当前选择（来源 + 地址 + 模型）** | **本模块**（`SelectionStorePort`） | 唯一所有者。F10 settings 不得再存一份 |
| 「某来源是否可用」的判定规则 | 本模块 | 规则在这里，事实在外面 |

D06 的落地方式：本模块**没有任何渠道常量**——没有渠道名清单、没有 `caps` 字面表、没有默认模型名。
唯一例外是纯策略型的判定（`locked` 时拒绝自填），它读的是目录给的事实，不是自己抄的副本。

## 依赖白名单

- **零**外部 import：本目录只用自身文件（`domain/*` / `ports/*` / `application/*` 由 `index.ts` 内部引用）。
  渠道事实、凭证、探测通道、当前选择的存储**全部经端口注入** —— 所以这里连 `services/api/providers.ts`
  的 import 都不存在（D06 靠这个成立，用例有源码级扫描断言）。

禁止：import `services/api/providers.ts` 抄渠道常量、`services/chat/db.ts`、`store.ts`、`idb`、
`@capacitor/*`、直接 `fetch` 探测、`src/app/**`、`src/components/**`、任何其他 feature 的深层路径。

## 端口

- `ProviderCatalogPort.list/get` —— 目录（真源见上表）
- `CredentialsPort.read/write/erase(sourceId)` —— 槽位就是来源 id，从签名上堵死「一把 Key 走天下」
- `ProbeTransportPort.probe` —— 一次探测请求（协议/鉴权由目录给，交通输层构造）
- `SelectionStorePort.read/save` —— 当前选择

`ports/fake.ts` 是**用例用**的内存实现（不接生产）：按来源分槽，串槽会表现成 `credential-missing`。

## 测试映射

`tests/unit/w8-07-feat-models-settings-memory.test.mjs`：

- 凭证不串槽：只给来源 A 存 Key，`probe(B)` 必须抛 `credential-missing`；`probe(A)` 成功后
  传输层收到的 `secret` 必须是 A 的，且返回对象里不含 Key。
- 能力矩阵不复制：源码扫描断言本目录内没有渠道名 / `caps` 字面表（负向对照喂一段违规样例必须被报出）。
- 未知来源 / 内置钉死来源自填 → 明确拒绝，而不是兜底成默认来源。

`tests/unit/w13-03-managed-key.test.mjs`（W13-03）：托管 Key 三种现场（下发成功 / 取回已存在 / 重试一次后仍失败）、
旧状态「有 Key 缺下发标记」零网络解开、五档协议判定穷举、探测策略（发送链路不探 / 同址只探一次 / 失败不落缓存）、
切源不丢数据与协议变化搬槽位。

## 已知边界

- 探测的「成功」语义只到「传输层没报错」；具体错误分类（401/余额/审核）属于传输层与
  `services/api/errors.ts` 的职责，本模块不重新解释。
- 目录端口的生产实现（把 `ProviderSpec` 映射成 `SourceFacts`）需要基础设施层接线，
  不在本包 write scope 内，见 `W8-07-REPORT.md` 的「跨 WP 依赖」。
