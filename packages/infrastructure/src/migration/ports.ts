/**
 * Phase 4：迁移切片的**端口真源**（boot 与 bridge 共用一份）。
 *
 * ## 为什么两套曾经分裂
 *
 * 这两套迁移是在不同战役里各自长出来的，端口因此各写了一遍：
 *   · `src/services/chat/storage/migration/`（P3-b，F15 启动决策 / journal / 状态文件）——
 *     `Clock` / `IdSource` / `Checksum` 三个端口都由 `packages/contracts/src/migration.ts` 定义，
 *     其中 `Checksum.sha256` 收的是**规范化 JSON 文本**（`sha256(text: string)`）：
 *     它校验的对象是 state 文件与 journal 行，本来就是文本。
 *   · `packages/infrastructure/src/migration/bridge/`（W8-12 / W13-01，IDB → SQLite 桥）——
 *     同名的三个端口在 `bridgeMigration/ports.ts` 里**又声明了一遍**，而且 `Checksum` 收的是
 *     **字节**（`sha256(bytes: Uint8Array)`）：它校验的是附件原件与 `utf8Bytes(canonicalJson(...))`，
 *     原件根本没有「文本」形态。
 *
 * 两边形状一致的两个（`Clock` / `IdSource`）是纯粹的抄写冗余；第三个（`Checksum`）是真差异：
 * 一个按文本、一个按字节。**分裂的代价**不是多写几行，而是同一个 `MigrationDeps` / `BridgeDeps`
 * 里的 `checksum` 字段在两侧语义不同，谁把一套替身喂给另一套，编译能过、运行期却拿字符串去
 * sha256 字节（或反过来），错得静默。
 *
 * ## 现在如何收敛
 *
 * 1. `Clock` / `IdSource` / 其余迁移契约**只保留一份真源**：`@jingluo/contracts/migration`。
 *    boot 侧（`boot/ports.ts`）与 bridge 侧（`bridge/ports.ts`）都从这里取，不再本地重声明，
 *    所以「同一个类型」是 TypeScript 结构同一性意义上的同一份（type-only，运行期零成本）。
 * 2. `Checksum` 的**签名不动**：`@jingluo/contracts/migration` 的 `Checksum` 是文本版，仓库里
 *    已有既有调用方（`src/services/chat/db.ts` 等）按文本版实现；为了让桥接侧能用字节版而改
 *    contracts 的签名，会把那些调用方一起拖进一次无收益的改造，且「同一个名字两种语义」的问题
 *    只会从包里挪到契约包里。因此：
 *      · 文本版继续叫 `Checksum`（= contracts 的那一个，boot 侧使用）；
 *      · 字节版在本文件新增为 **`ByteChecksum`**（bridge 侧使用）；
 *      · `bridge/ports.ts` 保留 `export type Checksum = ByteChecksum` 的历史别名，仅为不打断
 *        既有调用方（`bridge/index.ts` 对外公开过 `Checksum` 这个名字），并就地注明它指的是字节版。
 * 3. 两个名字的**语义差异写进类型**：`Checksum` 收 `string`、`ByteChecksum` 收 `Uint8Array`。
 *    想把文本喂给字节版（或反过来）现在必须当场加一次显式转换，不再能靠「名字一样」蒙过去。
 *
 * 端口只有合同，没有实现；实现见 `boot/idbPorts.ts`（注入 IDBFactory）与各用例里的替身。
 */

/** 迁移契约的唯一真源（Clock / IdSource / Checksum（文本版）/ 存储与快照端口 / 依赖形状）。 */
export * from '@jingluo/contracts/migration'

/**
 * 校验和（**字节版**）：桥接迁移用它校验附件原件与 `utf8Bytes(canonicalJson(...))`。
 *
 * 与 `Checksum`（文本版，来自 `@jingluo/contracts/migration`）的差别只有入参：
 * 字节版不做编码猜测，调用方自己决定「这段文本按什么编码变成字节」（桥接侧统一走
 * `bridge/bytes.ts` 的 `utf8Bytes`，因为对账的口径是「两端逐字节相同」）。
 */
export type ByteChecksum = { sha256(bytes: Uint8Array): Promise<string> }
