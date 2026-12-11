# 旧版鲸落备份导入 · 性能基准（import-bench）

> 目标：用户反馈「设置页 → 旧版鲸落备份导入太慢」。这份基准把这条链路**切段计时**，让「优化哪一段」
> 有证据。它**只测量、不改任何生产逻辑**：全部文件在 `scripts/perf/import-bench/`，报告在 `docs/perf/`。
>
> **不看懂下面「指标含义」与「结论的边界」两节，就不要拿数字下结论。**

---

## 0. 一句话

同一条导入链路，慢的成因在四类形态里**完全不同**：全新增看「写入 + 回读」，大量已存在看「目标探测（重算既有
原件摘要）+ 回读」，大量小附件看「每条附件的语句条数」，少量大附件看「字节搬运 + 每字节 sha256」。
只测一个总数、或者只压一种形态，一定会得出错误优先级。

---

## 1. 怎么跑

```bash
# 冒烟（20 会话，秒级）
node scripts/perf/import-bench/index.mjs --scale s --shape all-new --samples 1 --warmup 0

# 默认口径：memory 驱动，s + m 两档，四种形态
node scripts/perf/import-bench/index.mjs

# 真库文件（临时目录里的 SQLite 文件，有 journal / fsync，更接近真机；慢）
node scripts/perf/import-bench/index.mjs --driver file

# 压一条「大量」曲线（407MiB 备份，24000 条消息；单次 ~5s，注意内存）
node scripts/perf/import-bench/index.mjs --scale l --shape all-new --samples 1 --warmup 0

# 机器可读
node scripts/perf/import-bench/index.mjs --json out.json          # 写文件，stdout 仍打表格
node scripts/perf/import-bench/index.mjs --json -                 # 只输出 JSON

# 量具标定：探针每条语句要吃掉多少时间（报告里引用 SQL 时间前先跑一次）
node scripts/perf/import-bench/calibrate.mjs

# 自检（形状/计数/二次导入必须全复用）；CI 里更适合跑这条
node scripts/perf/import-bench/index.mjs --self-check
```

参数：

| 参数 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `--scale` | `s` `m` `l` `all` | `s,m` | 样本规模档位，见 §2 |
| `--shape` | `all` `all-new` `mostly-existing` `many-small` `few-large` | `all` | 形态，见 §2 |
| `--driver` | `memory` `file` | `memory` | 目标库；`file` = 临时目录里的真库文件 |
| `--samples` | ≥1 | `3` | 计入统计的执行次数（每遍都用**新的**目标库） |
| `--warmup` | ≥0 | `1` | 热机次数，不计入统计 |
| `--attribution-samples` | ≥1 | `2` | 分段跑法次数；取「分段合计最小的一次」为代表（file 驱动噪声大，见 §5 第 9 条） |
| `--readback-concurrency` | ≥1 | **跟生产（1）** | 只影响**分段跑法**的回读段。生产入口 `manualBackupMerge.ts:59-61` 钉的是**并发 1 + 物理身份解析器**；不给这个参数就照生产传参。给 4 只是诊断用（会把哈希墙钟按并发倍数累加，见 §10.6） |
| `--json` | 路径 / `-` | 无 | 写机器可读报告 |
| `--keep-tmp` | 开关 | 关 | 保留临时目录（样本全是合成数据，可留） |
| `--self-check` | 开关 | 关 | 只跑自检 |

退出码：`0` 跑完 / `1` 某条自检或阶段失败 / `2` 用法错误。

**离线可跑**：只用 Node 内置（`node:sqlite`、`node:crypto`、`node:fs`）＋仓库自己的 `.ts` 源码
（`.js → .ts` 解析由 `tests/helpers/dom-env.mjs` 提供）。本 worktree 没有 `node_modules` 也能跑；
生产归档写入器依赖的 `fflate` 不可用，所以基准自带了一个 STORE-ZIP 写入器（`zip-store.mjs`）。

---

## 2. 样本定义

### 2.1 档位（规模）

| 档位 | 会话 | 每会话消息 | 原件/会话 | 单原件 | 主归档约 |
|---|---|---|---|---|---|
| `s` | 20 | 20 | 1 | 256 KiB | 5 MiB |
| `m` | 100 | 40 | 2 | 256 KiB | 51 MiB |
| `l` | 400 | 60 | 2 | 512 KiB | 407 MiB |

### 2.2 形态

| 形态 | 构造 | 想压的东西 |
|---|---|---|
| `all-new` | 目标库空（`duplicateRatio = 0`） | 全量写入 + 全量回读 |
| `mostly-existing` | **先把同一份备份导一遍**（不计入），再测第二遍（`duplicateRatio = 1`） | 重复导入：探测与回读是否在重算 |
| `many-small` | 每会话 4 个 8 KiB 原件 | 每条附件的固定开销（语句条数、行投影） |
| `few-large` | 每会话 1 个 4 MiB 原件 | 字节搬运与逐字节 sha256 |

`duplicateRatio` 在实现上是「播种前缀归档」：比例 1 = 同一份归档；0<比例<1 = 前 k 条会话；0 = 不播种。
播种**用生产入口真导一遍**，不是手写目标库行——这样「已存在」的现场才和生产一致（含摘要列、附件元数据、
tombstone schema）。

### 2.3 合成数据（不是真实数据）

- 会话标题 `session-0001`、文件名 `sample-s-0001-1.png`、正文是同一段填充文本重复，原件字节是确定性填充。
- 时间戳钉在 `T0 = 1_700_000_000_000`，随机数用固定种子的 mulberry32：**同一组参数生成逐字节相同的归档**，
  可复现、可对比。
- 基准**不读**用户的任何备份；报告（表格与 JSON）里只有计数与字节数，**没有正文、没有文件名**。
- 主归档第一个条目必须是 `manifest.json`、方法必须是 STORE、CRC/尺寸必须对——生产读取端会逐条硬校验
  （`legacyBackupArchive.ts:readLegacyBackupSet`），所以样本走的是**同一套**校验；`--self-check` 会验证这一点。

---

## 3. 阶段口径

生产链路（`apps/mobile/src/shell/adapters/legacyBackupImport*.ts` → `packages/infrastructure/src/migration/bridge/*`）
被切成七段；每段都指向真实导出，不是另写一份等价实现：

| 报告里的阶段 | 生产代码 | 归集方式 |
|---|---|---|
| 读取（选档） | 原生备份目录端口 `list()` / `read()` | 基准的 fs 端口按调用计时（`stages.mjs:createDirPort`） |
| 解包解析 | `legacyBackupArchive.ts:readLegacyBackupSet` | 整段耗时 − 读取（含 ZIP 校验、UTF-8 解码、`JSON.parse`、旧版→本地投影） |
| 源侧摘要 | `exporter.ts:exportLegacySnapshot`（`exporter.ts:345`） | 单独调一次（含 canonical-JSON 逐 store + 每个原件 sha256 + 源指纹） |
| 目标探测 | `sqliteTargetPorts.ts:createSqliteTargetProbePort`（`existingSessions` 223 / `existingFileDigests` 244） | 包一层探针端口计时，调用期间把 SQL 阶段切成 `probe` |
| 写入 | `mergedApply.ts:applyMergedStagedToTarget`（358）→ `targetApply.ts:applyStagedToTarget`（267） | apply 墙钟 − 探测 |
| 目标回读 | `readBack.ts:verifyTargetReadBack`（232） | 包一层读回端口计时（`loadSession` / `loadFileBytes` 分开记） |
| 提交 | `storage/sqlite/driver.ts:runInTransaction`（200）的 BEGIN…COMMIT | 事务墙钟 − 写入 − 回读 |

**端到端**（表格最后一行的「生产入口」）直接调生产入口
`manualBackupMerge.ts:prepareManualBackupMerge`（12）：`prepareMs` = 导出 + 内存 staging + 余量检查，
`mergeMs` = 那一整个事务（探测 + 写入 + 回读 + 提交）。**端到端是权威数字**，分段数字用来解释它。

两遍的关系：`prepareMs` 里也含一次导出（生产入口自己做的），分段里的「源侧摘要」是我们为了单独量它而
**再导了一次**。所以分段合计与端到端不会严格相等，报告里用 `crossCheck` 给出差额百分比。

---

## 4. 指标含义

### 4.1 时间

- `p50 / min / max / mean / stddev`：`--samples` 次**独立执行**（每遍新目标库、需要时重新播种）的分布。
  `p50` 是 nearest-rank（样本少时就是中间那个真实值，不插值）。
- 分段数字（源侧摘要、探测、写入、回读、提交）跑 `--attribution-samples` 次（默认 2），**取「分段合计最小的一次」**
  作为代表，并把各次的合计范围（`stagedSumMinMs`~`stagedSumMaxMs`）一并写进 JSON。它是解释用的点估计，不是分布。

### 4.2 SQL

- `SQL#`：经 driver 端口的语句条数。建库（schema/墓碑表）的语句**已清零**，只有导入本身。
- `SQL ms`：这些语句在 Node 侧真正花的时间。
- `写字节`：绑定进 SQL 的原件字节数（MiB）。**不是文件系统写入量**——真机还有 journal / WAL / fsync 放大。
- 注意：阶段墙钟通常**远大于** `SQL ms`，差额是 JS（canonical-JSON、sha256、行投影、判定）。看到
  「写入 420ms 但 SQL 只有 107ms」不是 SQLite 慢，是代码在算。

### 4.2.1 写入段的进一步拆解（哈希 / SQL / 规范化）

- `attribution.hash`：**所有** `checksum.sha256` 调用的次数、字节数、耗时，按阶段归集
  （`byPhase.export` / `probe` / `apply` / `readback`）。基准把 `checksum` 注入进生产入口，
  所以这里数的是链路自己算的哈希，不是估的。
- `attribution.normalizeMs` = 写入段墙钟 − 该段 SQL 时间 − 该段哈希时间。剩下的是
  canonical-JSON、行投影、合并判定等纯 JS 成本。**再往下拆需要生产钩子**（见 §8）。
- 判读要点：**同一批原件会被哈希多次**——导出一次、探针看已存在时一次、读回再一次。
  「全流程哈希 1202 MiB」对「归档 401 MiB」= 3 倍，这不是 bug，是设计；但它是可优化的设计。

### 4.3 内存

- `rss`：进程常驻；`heapUsed`：JS 堆；`arrayBuffers`：`Buffer` / `Uint8Array` 的外部内存——**归档字节全在这里**。
- 采样口径：阶段边界必采 + 25ms 定时补采，**未强制 GC**。`node:sqlite` 是同步 API，一段长循环里定时器
  根本跑不到，所以这是**下界**，只能当数量级参考，不能当内存基线。
- 口径是**进程级**：`process.memoryUsage()` 量的是整个 Node 进程，前面用例留下的堆与外部内存会影响后面
  （所以表格里排在后面的 `few-large` 的 rss 最高）。`arrayBuffers` 对「归档字节」最敏感，看放大倍率用它，
  看绝对占用用 rss。

### 4.4 交叉校验

`crossCheck.e2eP50Ms` 是端到端（prepare + merge 的 p50），`stagedSumMs` 是七段之和。
**±10% 以内视为口径自洽**；超过 30% 说明分段漏了一段（或某段被前置），先修基准再看数字。

### 4.4.1 代码指纹（`codeSnapshot`）

报告里的 `codeSnapshot.files` 是 8 个被测生产文件的 sha256 前 8 位，`combined` 是合并指纹。
**量具自己的指纹**不在 JSON 里（基准不读自己的源码），跨版本比数时请核对 §10 顶部那行六文件 sha256 ——
量具改过（哪怕只改传参）也必须视为「另一把尺子」，数字不可直接比。
本仓库有多个工作包并行改同一批桥接文件，**指纹不同就说明数字不可比**——先比指纹，再比时间。

### 4.5 合并判定

`merge.sessions.{inserted,reused,copied,skippedTombstoned}` / `merge.attachments.{written,reused,copied}`：
合并计划实际做了什么。基准会断言这些数之和等于样本里的会话数 / 原件数——对不上说明样本或链路有问题，直接报错
（宁可红，不给一份好看但没意义的数据）。

---

## 5. 结论的边界（十一条，别越界）

1. **目标库是 Node 的 `node:sqlite`，不是真机的 `expo-sqlite`。** 驱动实现、线程模型、`fsync` 行为都不同，
   真机数字只能靠真机测；这里证明的是「代码层面的相对开销」，不是「用户要等几秒」。
2. **`--driver memory` 没有磁盘。** 写入与提交在这上面是纯 CPU 成本；真机的提交会明显放大。要看 IO 就加
   `--driver file`，但它仍然不是 Android 的 flash + fsync 路径。
3. **预览（读取/解包）在一次运行里只测一遍**，且是同一份文件反复读，OS 页缓存热了会更快。不要把它当冷启动。
4. **峰值内存是下界**（见 4.3）。`few-large` m 档实测「归档 401MiB ⇒ arrayBuffers 445MiB / rss 1036MiB」（当前工作树，memory 驱动），
   是「归档字节 + 解析后字符串 + 摘要」同时驻留的结果（rss 还是进程级、含前面用例的残留）；真机上还要叠加
   RN 运行时，**不能**据此断言真机内存。
5. **播种时间（`seedMs`）不计入导入**。`mostly-existing` 形态要先导一遍才能构造现场，那 0.6s 是造现场的成本。
6. **不能用单档位外推。** 语句条数与消息数近似线性、字节成本与归档体积近似线性，但常数在真机上完全不同
   （低端机 CPU 慢数倍、IO 更慢）。任何「真机上大约 X 秒」的说法都需要真机证据。
7. **只测成功路径。** 失败回滚、磁盘不足、scope 已擦除（`legacy-import-scope-unavailable`）都不在覆盖内。
8. **UI 不在覆盖内。** 用户感知还包含进度上报、列表渲染、Toast；这些本基准一概不量。
9. **`--driver file` 在 Windows 上噪声很大**：每个样本都是新的库文件，杀软实时扫描 + 提交时的 fsync 会让同一段
   差出几十个百分点（实测同一用例端到端 min/max 差 33%）。所以 `crossCheck` 在 file 驱动下出现 -20%～-40%
   不一定是基准漏段，先加 `--attribution-samples 3` 并看 min/max 范围再判断。真机复测时这条同样适用。
10. **大字节量形态（`few-large`）的交叉校验波动最大**：几百 MiB 的对象在堆里进进出出，GC 与分配器
    会让「分段合计」与「端到端」差出 30% 上下（实测 `few-large` m：端到端最快 2580ms vs 分段合计最小
    3829ms，-32.6%）。这一档要看趋势，不要看单次差额；必要时加 `--samples 5 --attribution-samples 3`。
11. **基准量的是「跑它的那一刻的源码」。** 本仓库有多个工作包并行改同一批桥接文件（`targetApply.ts` /
    `exporter.ts` / `readBack.ts` / `sqliteTargetPorts.ts` / `staging.ts` 等），数字只在**同一次提交**内可比。
   跨时段比较请先比 `codeSnapshot.combined`（8 个被测文件 sha256 前 8 位 + 合并指纹）；工具在运行结束时
   会再算一次，前后不一致就打 `codeSnapshotDrifted: true` 并提示作废。

---

## 6. 未覆盖（NOT_RUN，不要当成通过）

| 项 | 为什么没测 |
|---|---|
| `.attachments.zip` 文档附件通道 | 该通道的元数据行要跨「附件 id / 内容寻址 localPath」两条主键，属于另一个待定位维度；本基准只用主归档里的图片原件通道（同一条字节成本路径） |
| 加密备份 / 密钥派生 | 需要真实口令与 KDF 参数，属于安全域，不在性能基准里伪造 |
| 真机 `expo-sqlite` 驱动 / Android fsync / 低端机 CPU | 需要设备；本基准是 L0-node |
| 多备份集选档（`listLegacyBackupSets` 扫目录） | 只在 `readLegacyBackupSet` 层测单集，扫目录成本与目录规模相关，另行测量 |
| 事务失败 / 回滚 / 磁盘不足 | 只测成功路径 |
| `sessionMemory` / 可选存储（`attachments`、`attachmentTexts`） | 样本不产生这些 store（缺失时按 0 计数登记，不写负样本） |

---

## 7. 自检

```bash
node scripts/perf/import-bench/index.mjs --self-check
```

20 项断言，覆盖：

- 合成备份被生产读取端判 `valid`，会话/消息/原件数与样本声明一致；
- 首导 = 全部插入 + 全部写字节；**二次导入 = 全部复用 + 零写入**（这是「已存在」形态成立的前提）；
- 目标库表行数对得上（`sessions` / `messages`）；
- 分段与端到端用到的 7 个生产导出面都存在（防止上游改名后基准静默跑空）。

把它当基准的回归门槛：**改了基准或改了上游导出面，先跑这条**。

---

## 8. 要更细的口径，需要生产侧提供哪些钩子

基准不能改生产代码，所以有些内部成本只能「包在端口外面」看。若要进一步定位，需要这些钩子（都不改变行为，
只是把已有中间量回传）：

| 需要的钩子 | 位置 | 想回答的问题 |
|---|---|---|
| `applyStagedToTarget` 里按「会话 / 消息 / 附件」归集的累计耗时与条数 | `packages/infrastructure/src/migration/bridge/targetApply.ts:277` 起（逐消息 `DELETE FROM message_blocks` 485、`INSERT INTO message_blocks` 529；批量路径见 656 / 703） | 写入 400ms 里，多少花在会话级、多少花在逐消息的 delete+insert |
| `exportLegacySnapshot` 内「原件 sha256」与「canonical-JSON store 哈希」分开的累计 | `.../bridge/exporter.ts:421`（store 哈希）、`.../bridge/exporter.ts:160`（原件摘要） | 源侧摘要 67ms 里哈希占多少，序列化占多少 |
| `existingFileDigests` 里「有多少 id 走了现算字节摘要」 | `.../bridge/sqliteTargetPorts.ts:253`（`fileDigest: 'bytes'` 分支，批量取字节见 272） | `mostly-existing` 的 74ms 探测是否应该改成信任 `file_objects.sha256` 列 |
| `verifyTargetReadBack` 的 7 项分项耗时 | `.../bridge/readBack.ts:232` 起（校验项清单见 `readBack.ts:14-29`） | 回读 148ms 里哪几项最贵（是否 4/5/6 项在重复解码） |
| `runInTransaction` 的 BEGIN/COMMIT 分点时间戳 | `packages/infrastructure/src/storage/sqlite/driver.ts:200` | 提交成本（真机 fsync）到底多大 |

在这些钩子落地前，本基准的「写入」「回读」只能给到**段级**（写入内部可再拆成「哈希 / SQL / 规范化」三块，
见 §4.2.1；但会话级、消息级、附件级不能拆）——报告里也不会假装能拆。

---

## 9. 目录

```text
scripts/perf/import-bench/
  index.mjs       CLI、用例矩阵、统计（p50/min/max）、人读表格 + JSON、自检
  stages.mjs      七段编排：端到端走生产入口，分段复现同一顺序并逐段计时
  synth.mjs       合成备份生成（确定性；主归档 + 清单，真实格式）
  zip-store.mjs   零依赖 STORE-ZIP 写入器（生产写入器依赖 fflate，本 worktree 不可用）
  instrument.mjs  driver 端口埋点（语句条数/种类/阶段/字节）、事务、内存采样
  calibrate.mjs   量具自标定：探针每条语句吃掉多少时间（引用 SQL 时间前先跑）
docs/perf/import-bench.md  本文件
```

---

## 10. 基线与当前工作树（本机快照，不是基线本身）

| | 被测代码 | 被测代码指纹 | 量具指纹 |
|---|---|---|---|
| 基线 | 提交 `2e9c9d6d`（`git archive` 导出到临时目录，脚本原样拷入，**不改任何生产代码**） | `4047d0bbd06c` | `c352b19da113` |
| 当前 | 当前工作树（并行工作包已落地的版本） | `ca8b9546f14f` | `c352b19da113` |

**两边量具是同一份**（六个 `.mjs` 的 sha256 前 8 位见下），所以时间差只可能来自被测代码。
每次运行结束时基准再算一遍代码指纹，`codeSnapshotDrifted` 全程为 `false`。

```text
index.mjs 93f10155 · stages.mjs 1fdc65e6 · synth.mjs 58144984
zip-store.mjs 4d9a1b2c · instrument.mjs 23f602b9 · calibrate.mjs 0d683faf   ⇒ 合并 c352b19da113
```

跑法：memory 驱动 `--samples 3 --warmup 1 --attribution-samples 2`（两轮取 min-of-N），
file 驱动 `--samples 2 --warmup 1 --attribution-samples 2`（两轮取 min-of-N）。
同一个 Node（v22.23.2 / Windows x64 / 16 核 / 32GiB）。单位 ms。

> **量具修正记录（重要，先看这条再看数字）**：早先的分段跑法给 `verifyTargetReadBack` 传的是
> **默认并发 4、且不给物理身份解析器**，而生产入口 `manualBackupMerge.ts:59-61` 是
> **并发钉 1 + `createFileObjectIdentityResolver`**。也就是说量具测的不是生产那条参数组合：
> 读回段既拿不到 F 线的复用收益，又把并发里的哈希墙钟按倍数累加（这也是上一版本里
> 「回读哈希 27→66ms」那个假回退的**唯一成因**）。现在分段跑法**照生产入口传参**，缺什么退回什么
> （基线树没有 `verificationReuse.ts`，就整段不传 `reuse`，与基线生产写法一致）。
> 修正后回读哈希在两棵树上逐位吻合（`all-new` m：24.4 → 27.2ms，同为 200 次 / 50 MiB）。
> **§10 的表格全部来自修正后的量具**；旧版 §10 数字作废。

测数当时的前提（都在 `ca8b9546f14f` 上跑通，缺一条数字就作废）：

| 检查 | 结果 |
|---|---|
| `--self-check`（两棵树） | 20/20 通过 |
| 生产入口 `prepareManualBackupMerge` 端到端 | 跑通（`e2e` 每格都有值，无一抛错） |
| `pnpm -s type:mobile` | exit 0 |
| `check-architecture` / `check-module-boundaries` / `check-mono-boundaries` / `check-test-layout` | 全 exit 0 |

### 10.1 七段与端到端（基线 → 当前，min-of-N）

memory 驱动（无磁盘，写入/提交是纯 CPU）：

| 形态 / 档位 | 端到端 | 导出 | 探测 | 写入 | 回读 | 提交 | SQL# | 峰值 rss |
|---|---|---|---|---|---|---|---|---|
| `all-new` s | 81 → **58**（−29%） | 8.6 → 9.4 | 0.7 → 0.4 | 46 → 21 | 22 → 21 | 0.3 → 0.5 | 2187 → 971 | 111 → 126 |
| `all-new` m | 624 → **432**（−31%） | 59.6 → 63.1 | 2.8 → 0.5 | 364 → 173 | 140 → 140 | 1.6 → 1.6 | 20807 → 8411 | 281 → 267 |
| `mostly-existing` s | 53 → **50**（−6%） | 11.3 → 10.2 | 12.4 → 9.0 | 5 → 6 | 21 → 21 | 0.1 → 0.1 | 287 → 271 | 133 → 136 |
| `mostly-existing` m | 348 → **332**（−4%） | 60.5 → 77.9 | 81.5 → 80.5 | 47 → 52 | 147 → 188 | 0.1 → 0.1 | 1607 → 1411 | 299 → 318 |
| `many-small` s | 60 → **37**（−39%） | 4.2 → 4.5 | 1.1 → 0.3 | 37 → 13 | 12 → 13 | 0.1 → 0.1 | 2727 → 1331 | 111 → 102 |
| `many-small` m | 450 → **299**（−33%） | 32.2 → 34.4 | 4.6 → 0.6 | 289 → 98 | 100 → 109 | 0.4 → 0.3 | 22607 → 9614 | 229 → 307 |
| `few-large` s | 471 → **423**（−10%） | 65.5 → 62.1 | 0.5 → 0.2 | 233 → 204 | 134 → 135 | 2.2 → 2.4 | 2187 → 971 | 302 → 305 |
| `few-large` m | 2567 → **2208**（−14%） | 335.6 → 330.2 | 1.9 → 0.4 | 1265 → 1099 | 729 → 702 | 11.6 → 10.8 | 19907 → 7811 | 1027 → 1034 |

file 驱动（临时目录真库文件，有 journal / fsync；**Windows 上噪声大，见 §5 第 9 条**）：

| 形态 / 档位 | 端到端 | 导出 | 探测 | 写入 | 回读 | 提交 | SQL# | 峰值 rss |
|---|---|---|---|---|---|---|---|---|
| `all-new` s | 115 → **96**（−16%） | 14.4 → 9.2 | 1.3 → 0.5 | 90 → 33 | 40 → 28 | 15.1 → 10.3 | 2187 → 971 | 98 → 108 |
| `all-new` m | 1094 → **704**（−36%） | 86.7 → 83.5 | 4.1 → 0.7 | 658 → 370 | 191 → 187 | 47.0 → 66.2 | 20807 → 8411 | 254 → 211 |
| `mostly-existing` s | 93 → **71**（−24%） | 12.3 → 20.6 | 21.4 → 13.9 | 10 → 8 | 42 → 28 | 0.2 → 0.2 | 287 → 271 | 106 → 108 |
| `mostly-existing` m | 470 → **447**（−5%） | 60.4 → 74.0 | 110.9 → 114.5 | 47 → 57 | 169 → 189 | 0.3 → 0.2 | 1607 → 1411 | 219 → 250 |
| `many-small` s | 99 → **51**（−49%） | 6.2 → 4.8 | 1.7 → 0.5 | 59 → 17 | 16 → 14 | 8.3 → 6.2 | 2727 → 1331 | 109 → 110 |
| `many-small` m | 630 → **317**（−50%） | 34.1 → 40.4 | 6.2 → 1.0 | 420 → 143 | 112 → 109 | 10.2 → 12.9 | 22607 → 9614 | 143 → 140 |
| `few-large` s | 968 → **788**（−19%） | 79.1 → 71.6 | 0.9 → 0.5 | 510 → 503 | 188 → 194 | 68.9 → 57.5 | 2187 → 971 | 267 → 229 |
| `few-large` m | 3502 → **3819**（+9%，见下） | 458.3 → 352.2 | 1.9 → 0.9 | 2218 → 2310 | 1098 → 1089 | 199.7 → 250.2 | 19907 → 7811 | 575 → 546 |

**`few-large` m 在 file 驱动上是唯一一个「看起来变慢」的格子，别急着下结论。** 两次独立复跑：

| | 第一次 | 第二次 | min |
|---|---|---|---|
| 基线 | 3502（write 2586 / apply SQL 1650） | 4052（write 2218 / apply SQL 1182） | **3502** |
| 当前 | 3877（write 2564 / apply SQL 1703） | 3820（write 2310 / apply SQL 1586） | **3819** |

同一个基线自己两次就差 550ms（16%），而 `apply` 段的 6400 条 insert 在 file 驱动上单次就是 1.1~1.6s，
正是 §5 第 9/10 条说的「大字节形态 + Windows fsync 噪声」。memory 驱动同形态同档位是
2567 → **2208（−14%）**，方向相反。**结论：这一格不可判**，要么加 `--samples 5`，要么上真机再判。

### 10.2 靶心 ①（D 线）：目标探测「逐条查 → 按批 256」

生产落点：`sqliteTargetPorts.ts:225` `existingSessions`（1 条批量存在性 SQL + 命中者仍逐条 `loadSession`，`:238`）、
`:246` `existingFileDigests`（`selectFileObjectEntries` + `selectFileObjectBytes`，2 条与条数无关）。

| 用例 | 探测段 SQL 条数 | 探测段墙钟 memory | 探测段墙钟 file |
|---|---|---|---|
| `all-new` s | 65 → **7** | 0.7 → 0.4 | 1.3 → 0.5 |
| `all-new` m | 505 → **7** | 2.8 → 0.5 | 4.1 → 0.7 |
| `many-small` m | 905 → **8** | 4.6 → 0.6 | 6.2 → 1.0 |
| `few-large` m | 305 → **7** | 1.9 → 0.4 | 1.9 → 0.9 |
| `mostly-existing` s（20 会话） | 145 → **128** | 12.4 → 9.0 | 21.4 → 13.9 |
| `mostly-existing` m（100 会话） | 805 → **608** | 81.5 → 80.5 | 110.9 → 114.5 |

**往返次数**：端口调用次数两棵树都是 4 次（`existingSessions` / `existingFileDigests` / `tombstonedSessions` /
`scopeErased` 各 1），变的是**端口内部**的 SQL 往返：目标库为空时 505→7（塌到常数）；
`mostly-existing` m 从 805 降到 608（−24%）。

**为什么 `mostly-existing` 只降 24%**：批量问完存在性后，命中的会话仍然**逐条** `repository.loadSession(id)`
（`sqliteTargetPorts.ts:238`），一个会话 ≈ 6 条语句。`608 = 100 × 6 + 8`、`128 = 20 × 6 + 8`，与实测逐条吻合。
**结论：D 线在「目标库空」场景收益最大（−98.6% 条数），在「大部分已存在」场景只到 −24%，剩余大头是那 600 条逐会话读。**
file 驱动上这 600 条还更贵（`mostly-existing` m 探测段 110.9 → 114.5ms，**没有下降**）：在该形态下探测段已是
仅次于回读（189ms）的第二贵段。**下一刀就在 `loadSession` 批量化**——它同时是合并判定与回读段的公共成本。

### 10.3 靶心 ②（E 线）：写入段「预编译复用 + 分批绑定」

我的口径是「apply 阶段**所有**经 driver 的执行」，含仓储侧的 select / delete，所以**绝对条数比 E 自报的大**
（E 数的是逐行写字句）。要比的是**相对降幅**：

| 指标（`all-new` m） | 基线 → 当前 | 降幅 | E 自报 | 一致？ |
|---|---|---|---|---|
| 写入段 SQL 执行次数（memory） | 19500 → **7601** | **−61%** | 7442 → 2970（−60%） | ✅ 相对降幅一致 |
| 写入段 SQL 执行次数（file） | 19500 → **7601** | −61% | — | — |
| 写入段 SQL 时间（memory） | 87.4 → **57.3 ms** | −34% | 90 → 19~25 ms（−72%~−79%） | ❌ **不一致** |
| 写入段 SQL 时间（file） | 250.4 → **222.3 ms** | −11% | — | ❌ 不一致 |
| 写入段墙钟（memory / file） | 364 → **173** / 658 → **370** | −52% / −44% | — | — |

按 kind 拆（**全流程汇总**，memory，`all-new` m）：

| kind | 基线 | 当前 | 差额 | 说明 |
|---|---|---|---|---|
| `delete` | 8000 条 / 13ms | **200 条 / 3ms** | **−7800** | 逐消息 `DELETE FROM message_blocks` 被批量化 |
| `select` | 6103 条 / 37ms | 1507 条 / 34ms | **−4596** | 仓储读取批量化 |
| `insert` | 6700 条 / 69ms | 6700 条 / 51ms | **0** | **条数一条没少**，只是预编译复用把单条成本压下来 |
| 合计 | 20807 条 | **8411 条** | **−12396** | |

这笔账可以对平，说明七段计数没有漏项：

```text
−12396（全流程） = −11899（apply 段 19500→7601） + −498（probe 段 505→7） + +1（readback 段 801→802）
```

**这就是「条数 −61% 而 SQL 时间只 −34%」的全部原因**：省掉的 12396 条里 7800 条是 `delete`——
它在 `node:sqlite` 上本来就只要 13ms（1.6µs/条）；真正贵的 insert（69ms）**一条没省**，只靠预编译
复用把单条从 10.3µs 压到 7.6µs。所以「往返次数」是这次改动**确实达成**的指标，
「SQL 时间 −72%~−79%」在我的量具上**复现不出来**，差额也不是量具开销（探针 0.357µs/条 ×
19500 ≈ 7.0ms，标定见 §10.6）。要么 E 的 90ms 基线圈的是别的东西（例如只含 insert + 只含某几段），
要么 19~25ms 是在更小样本上量的。**请以「往返 −61%、SQL 时间 −34%、写入墙钟 −52%」入清单**，
E 的 −72% 待其给出测量脚本再对齐。

另外记一条**没有变好**的：`few-large` m 的 insert 在 file 驱动上 1146 → 1576ms（+37%），
memory 上 391 → 441ms（+13%）。400 MiB 原件的整块绑定成本压过了批量化收益，属于下一刀的目标
（见 §10.5）。

### 10.4 靶心 ③（F 线）：回读段「批量读取 + 同物理对象摘要复用」

| 用例 | 回读墙钟 memory | 回读墙钟 file | 真校验对象数（哈希调用） | 该段哈希字节 | 该段哈希耗时 memory |
|---|---|---|---|---|---|
| `all-new` m | 140 → **140** | 191 → 187 | 200 → **200** | 50 → 50 MiB | 24.4 → 27.2 |
| `mostly-existing` m（5 次 min，见下） | 134 → 143 | 169 → 189 | 200 → **200** | 50 → 50 MiB | 27.6 → 27.6 |
| `many-small` m（500 原件 / 3.1 MiB） | 100 → 109 | 112 → 109 | 400 → **400** | 3.1 → 3.1 MiB | 2.3 → 2.5 |
| `few-large` m（200 原件 / 400 MiB） | 729 → **702** | 1098 → **1089** | 100 → **100** | 400 → 400 MiB | 210.8 → 214.0 |

**「真校验对象数」没有下降，一次都没有。** 原因不在 F 线：**是我的样本造不出可复用的物理对象**。
`physicalKeyOf`（`verificationReuse.ts:172`）只有在「内容寻址 + sha256 + 长度」三者齐备时才允许跨 id 合组，
而合成备份里每个原件都按 `(会话, k)` 唯一生成 → 100 个原件就是 100 份不同字节，`object␟sha␟len` 的 key
一次都撞不上，`plan.reused` 恒为 0。**所以旧四种形态里的 F 线跨 id 复用收益不可见，不是 F 线没生效。** 已新增 `shared-originals` 形态与复用开/关实测，见 §11.1。

**能看见的部分**（`few-large` m，回读段内部）：

| | 基线 | 当前 |
|---|---|---|
| 回读墙钟 | 729 | **702** |
| 其中：会话读（100 次） | 31.1 | 27.0 |
| 其中：原件读（100 次 × 4 MiB） | 425.8 | **399.3** |
| 其中：回读段 SQL（701~702 条） | 238.5 | 243.4 |
| 其中：哈希（100 次 / 400 MiB） | 210.8 | **214.0** |

会话读从 31.1 降到 27.0 是「同一 id 只读一次 + 并发上限」的收益；原件读 425.8 → 399.3 是
`existingFileDigests` 批量化后的连带效应。哈希与 SQL 在噪声内。**回读段的绝对成本仍然几乎全是
「把 400 MiB 字节搬一遍再 sha256 一遍」**，这与 `few-large` 的整体形状一致。

`mostly-existing` m 的回读是 5 次独立跑出来的：基线 `[152, 147, 215, 143, 134]`、当前 `[188, 193, 162, 174, 143]`，
**min 133 → 142（+7%）**，但样本重叠、端到端 min 是 348 → **332（−5%）**。这一格落在 §5 第 9/10 条的噪声带里，
**按「无变化」记账**，不要写成回退。

### 10.5 内存与字节（大附件档 `few-large` m，归档 401.2 MiB）

| | 基线 | 当前 |
|---|---|---|
| 全流程哈希 | 405 次 / 1202 MiB / 640ms | 405 次 / **1202 MiB** / 642ms（memory） |
| 峰值 arrayBuffers | 440 MiB（≈1.10× 归档） | **445 MiB**（≈1.11×） |
| 峰值 rss（memory / file） | 1027 / 604 | 1036 / **546** |
| apply 段绑进 SQL 的字节 | 401 MiB | 401 MiB |

放大仍在 ~1.1×（arrayBuffers / 归档），两棵树基本相同；`apply` 段绑进去的字节与归档等量说明原件是
**整块绑定**进 SQL（不是流式），这是 `few-large` 在 file 驱动上 insert 变贵（+37%）的根因。
「1202 MiB = 归档 401 MiB × 3」是**设计**（导出一次、判已存在一次、回读一次），也是最大的一处可优化项。

### 10.6 这些数字**不能**用来说的话

- 不能说「真机上用户要等几秒」：驱动、fsync、CPU 都不同（§5 第 1/2/6 条）。
- 不能说「内存放大 1.2 倍，真机也 1.2 倍」：那是 arrayBuffers，真机还有 RN 运行时与原生堆（§5 第 4 条）。
- **量具成本**已重新标定（`calibrate.mjs`）：探针每条语句 **0.357µs**（20000 条时 7.1ms；
  未探针 0.90µs/条 vs 探针 1.26µs/条）。2 万条的用例里含 ~7ms 测量开销，跨版本同量具仍然可比，
  但**不要把它当成 SQLite 的真实耗时**。
- `s` 档在 memory 驱动上仍是噪声主导（端到端只有几十毫秒）；**结论只从 `m` 档起**。
- 跨版本比「回读哈希」时**必须两边都用生产参数**（并发 1 + 身份解析器）。用并发 4 跑，同一份代码会
  量出 2.5 倍（`all-new` m：并发 1 时 27.2ms，并发 4 时 67.5ms），那是量具的并发倍数，不是代码变慢。
  同理 `all-new` m 的分段墙钟在并发下也会被按倍数累加（`--readback-concurrency 4` 实测：回读 140 → 174ms、
  端到端 432 → 490ms，而回读对象数一个没变）。**生产钉 1 是对的：并发在 memory 驱动上没有正收益。**
- **`few-large` m 在 file 驱动上不可判**（基线自己两次差 16%，见 §10.1）。这一格需要 `--samples 5` 或真机。

### 10.7 净结论（一句话一条）

1. **端到端**：memory 驱动**八格全部下降**（4%~39%，其中 `all-new`/`many-small` 降 29%~39%）；file 驱动七格降 5%~50%。
   唯一「变慢」的 `few-large` m（file）不可判（基线自身两次就差 16%）。
2. **最有效的改动是「消掉逐消息 delete」**（8000 → 200 条）**与「批量探测」**（505 → 7 条），
   两者都在**目标库空/全新增**场景收益最大。
3. **`mostly-existing` 只降 4%~5%**，卡在 `loadSession` 逐会话 6 条（608 条里 600 条是它）。
   这是下一个最大单项，且它同时压在回读段上。
4. **旧四种形态里 F 线的跨 id 复用收益不可见**（样本不含重复物理对象）；新加的 `shared-originals` 形态已实测 400 → 20。
   **E 线的 −72% SQL 时间复现不出来**（我测 −34%）。这两条应分别读 §11.1 与 §10.3 的实测口径。
5. **`few-large` 的两个真问题没动**：整块绑定导致 file insert +37%、同一批原件被哈希 3 次（1202 MiB）。

---

### 11.1 `shared-originals`：专门测同一物理原件的校验复用

旧有四种形态（`all-new`、`mostly-existing`、`many-small`、`few-large`）里每份原件字节都不同，
即使读回复用代码已接通，跨附件 id 的物理对象也不会合组，收益恒为 0。新增该形态补齐这个盲点：

- `m` 档：100 个会话、400 条原件登记（每会话 4 条，每条 8 KiB），底层**只有 20 份互不相同的字节**；
  每份字节由 20 条登记行引用。源 ZIP 仍走既有 `synth.mjs` + `zip-store.mjs` 和生产读取入口。
- 分段的 `content-store` 臂使用基准内存 `ContentAddressedStorePort` 替身，通过 `stagedObjects`
  让生产 apply 函数写出共享对象路径（`storage_path`）与零字节占位；再由真
  `verifyTargetReadBack` / `createFileObjectIdentityResolver` 读库分组。`off` 臂只摘掉物理身份解析器，
  其他数据、数据库与读回逻辑不变。`legacy-bytes` 两臂作为落位反例：虽开着解析器，因字节分别在行内，
  跨 id 不能合组。
- `--driver file` 的 SQLite 目标库是真正临时磁盘文件；内容仓仍是**内存替身**，不是 Android 原生内容仓。
  端到端生产 `prepareManualBackupMerge` 今天不传 `stagedObjects`，所以端到端存储落位显示 0 个仓对象；本节
  比较的是生产 apply/readback 函数在内容仓落位条件下的读回行为，不冒充「手动备份入口现在就会迁入内容仓」。

复现命令（每驱动 3 个计时样本、1 个热机；四臂各 3 次分段 attribution）：

```bash
node scripts/perf/import-bench/index.mjs --shape shared-originals --scale m --driver memory --samples 3 --warmup 1 --attribution-samples 3
node scripts/perf/import-bench/index.mjs --shape shared-originals --scale m --driver file --samples 3 --warmup 1 --attribution-samples 3
```

#### 实测：读回段（本机 Windows，单位 ms / MiB）

| SQLite 目标驱动 | 落位 / 复用 | 真校验物理对象 | 400 条登记中复用省掉 | 真算 SHA-256 字节 | 回读墙钟（代表值；n=3 范围） |
|---|---|---:|---:|---:|---:|
| memory | content-store / on | 20 | 380 | 0.16 | 87.26（87.26–93.66） |
| memory | content-store / off | 400 | 0 | 3.13 | 90.30（90.30–94.40） |
| memory | legacy-bytes / on | 400 | 0 | 3.13 | 100.35（100.35–103.25） |
| memory | legacy-bytes / off | 400 | 0 | 3.13 | 100.55（100.55–110.20） |
| file | content-store / on | 20 | 380 | 0.16 | 88.35（88.35–100.59） |
| file | content-store / off | 400 | 0 | 3.13 | 91.44（91.44–129.27） |
| file | legacy-bytes / on | 400 | 0 | 3.13 | 98.52（98.52–144.33） |
| file | legacy-bytes / off | 400 | 0 | 3.13 | 105.12（105.12–118.78） |

**结论只写到证据支持的地方**：内容寻址仓里 400 条登记确实收敛到 20 个物理对象，打开复用后真校验数
**400 → 20（−95%）**，本次回读 SHA-256 字节 **3.13 → 0.16 MiB**；关掉复用是 400 次 / 3.13 MiB。
`legacy-bytes` 开与关都是 400 次，说明代码没有把「字节刚好相同」误当作「物理对象相同」。

墙钟值**不能声称显著加速**：memory 的 on/off 区间重叠；file 的样本区间也重叠且波动较大。
8 KiB 小对象下，本环境里可确认的是哈希工作量少了 95%，不能外推成用户等候时间少 95%。

自检增至 **28 项**：包括共享用例被生产读取端接受、400 条登记／20 份不同字节、内容仓去重及
`verifyObject` 的成功/缺失/长度错误分支。`--no-objects` 或 `--storage legacy-bytes` 可作为对照，详见 `--help`。

---

## 12. 待办（要让下一版基准更有说服力）

1. **复用收益**已由 §11.1 的 `shared-originals` 形态测到；下一步需确认真实用户数据中重复物理附件的占比，
   以及 Android 真内容仓上的时间收益（本地基准不能代替真机）。
2. **`--readback-concurrency` 的默认值写死为「跟生产」**，并把「并发 1 vs 4」的对照做成一等公民（现在是诊断参数）。
3. **`few-large` + file 驱动**需要 `--samples 5` 的预设，或者直接把这一格标成 `NOT_JUDGEABLE`。
4. **插桩「逐会话 loadSession」**：现在只能靠「608 = 100×6+8」反推，直接把每会话语句数记进报告更硬。
5. **`.attachments.zip` 通道**（§6 第一行）与**回滚路径**仍未覆盖。

1. **加 `shared-originals` 形态**：N 个会话引用同一份字节、`storage_path` 指向内容仓，
   让 `planOriginalVerification` 的 `reused` 真的非 0 —— 否则 F 线的靶心永远测不到。
2. **`--readback-concurrency` 的默认值写死为「跟生产」**，并把「并发 1 vs 4」的对照做成一等公民（现在是诊断参数）。
3. **`few-large` + file 驱动**需要 `--samples 5` 的预设，或者直接把这一格标成 `NOT_JUDGEABLE`。
4. **插桩「逐会话 loadSession」**：现在只能靠「608 = 100×6+8」反推，直接把每会话语句数记进报告更硬。
5. **`.attachments.zip` 通道**（§6 第一行）与**回滚路径**仍未覆盖。
