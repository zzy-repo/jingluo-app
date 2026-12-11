# 旧版备份导入提速：方案、改动与实测

分支 `perf/import-src`（worktree `_wt-import-perf`），基线 `2e9c9d6d`。

这份文档回答三件事：**慢在哪**、**改了什么**、**量出来多少**。数字全部来自本机实测
（Windows + `node:sqlite` / 文件驱动），量具与跑法见 [`import-bench.md`](import-bench.md)。
**没有真机数字**，见 §5。

---

## 1. 结论摘要

端到端（整条导入链路，memory 驱动，min-of-N，单位 ms）：

| 形态 / 档位 | 基线 `2e9c9d6d` | 当前 | 变化 | SQL 语句数 |
|---|---|---|---|---|
| `all-new` s | 81 | **58** | −29% | 2187 → 971 |
| `all-new` m | 624 | **432** | −31% | 20807 → 8411 |
| `mostly-existing` s | 53 | **50** | −6% | 287 → 271 |
| `mostly-existing` m | 348 | **332** | −4% | 1607 → 1411 |
| `many-small` s | 60 | **37** | −39% | 2727 → 1331 |
| `many-small` m | 450 | **299** | −33% | 22607 → 9614 |
| `few-large` s | 471 | **423** | −10% | 2187 → 971 |
| `few-large` m | 2567 | **2208** | −14% | 19907 → 7811 |

文件驱动（同一量具）：115→**96**、1094→**704**（−36%）、93→**71**、470→**447**、
99→**51**（−49%）、630→**317**（−50%）、968→**788**；`few-large` m 3502→3819 **不可判**（§5）。

一句话：**新装/清库场景（`all-new` / `many-small`）降 29–39%**；**旧备份里大量已存在（`mostly-existing`）
只降 4–6%**，因为这条路径的成本不在「查重」而在「逐条 hydrate 会话」；**大文件形态（`few-large`）
只降 10–14%**，因为成本几乎全是「搬字节 + 算 sha256」，那是物理下限。

---

## 2. 慢在哪：七段链路逐段的病灶

导入链路是 `pickBackupSet → readLegacyBackupSet → exportLegacySnapshot → stageSnapshot →
prepareManualBackupMerge → applyMergedStagedToTarget（单事务）→ verifyTargetReadBack`。
逐段测下来，慢的原因不是「哪一段慢」，而是**五段各自在做可以合并或避免的重复工作**：

| # | 段 | 病灶 |
|---|---|---|
| 1 | 读取 | 整包一次性读进内存；大 ZIP 峰值 ≈ 包大小 ×2（读缓冲 + 解压结果同时存在） |
| 2 | 导出 | 记录规范化序列化一遍算 store 哈希，staging 估算空间**再**序列化一遍；原件摘要也是「导出算一次、staging 再算一次」 |
| 3 | 导出/读取 | 「读下一份字节」与「算上一份 sha256」串行互相等：IO 在等 CPU，CPU 在等 IO |
| 4 | 探测（对账） | 目标库存在性**逐条** `SELECT`（一次一条往返），摘要是逐条 `SELECT`；一次导入上千次往返 |
| 5 | 写入 | 每写一行就 `prepare` 一句 SQL：同一句 `INSERT INTO message_blocks …` 被 prepare 上千次。真机上 prepare 是一次异步桥调用，不是本地函数调用 |
| 6 | 回读校验 | 会话与原件逐条串行 `await`；同一份物理对象被多个附件 id 引用时，**重复真算 sha256 / 重复读对象** |
| 7 | UI | 只有一个「导入中」，没有段级进度、进度不可取消，用户看到的是长时间静止 |

关键判断：**第 4/5/6 段省下来的是「往返次数」，不是「数据量」**。所以在 `node:sqlite` 上
省 SQL 条数 ≠ 省墙钟（每条才 1.6µs）；这条差别直接影响怎么读本文的数字，见 §4 的「口径」。

---

## 3. 改动清单（七条并行线 + 一项修复）

七条线是**互不重叠的文件范围**，可以并行改；实际也是分给多个子代理并行做的。

### A. 量具与基准（`scripts/perf/import-bench/**`、`docs/perf/import-bench.md`）

零依赖基准：`node:sqlite` 当真驱动，真实 STORE-ZIP + manifest 格式，四种用例形态 × 两档、
七段编排、driver 埋点（语句数/种类/阶段/字节/事务/内存采样）、20 项自检。
**没有它，上面每一个百分比都只是感觉。**

期间修掉一个**量具 bug**（记在这里，因为它曾让上一版数字全部作废）：分段跑法给
`verifyTargetReadBack` 传的是默认并发 4 且不给物理身份解析器，而生产入口是并发钉 1 +
`createFileObjectIdentityResolver`。修正后两棵树的回读哈希逐位吻合。**教训：量具要照生产入口的
传参形状复现，否则量的是「量具自己的配置」。**

### B. 读取与内存（`packages/infrastructure/src/filesystem/native.ts`、`staging.ts`）

- 分块有界读：`readUriBytesChunked` + `DEFAULT_BOUNDED_READ_CHUNK_BYTES = 4 MiB`，
  不再把整包读成一个 `Uint8Array` 再切片。
- 私有暂存目录 + 前缀 + 清扫：`stagePrivateImportFile` / `removePrivateImportFile` /
  `sweepPrivateImportFiles`（中断或崩溃的残留文件不会永久留在用户盘上）。

实测（40 MiB 包，峰值 `arrayBuffers` 增量）：**+40.0 MiB = 1.00×**（基线约 2×）；
12 MiB 包读 5 次，单次 `requested` 最大恰为 4194304。

### C. 去重计算（`boundedPipeline.ts`、`contentCache.ts`、`bytes.ts`）

- `boundedPipeline.ts`：**有界保序**流水线 —— 把「读下一份」提前发出去，与「算这一份摘要」
  重叠；顺序按输入下标严格产出（顺序参与规范化哈希，错序等于换口径），在飞数受 `limit` 约束。
- `contentCache.ts`：**单次导入内**的源侧摘要缓存，按不可变源记录身份记账
  （`files:<fileId>` / `bin:<store>:<key>:<field>:<字节数>`），同一份源记录一次导入最多摘要一次；
  在飞同键计算合并。硬口径：**不跨导入复用**（进导出 `clear()`、结束/失败 `release()`），
  否则会把上一批源的摘要当这一批的，正好掩盖「源被改过」。
- `bytes.ts`：规范化序列化的**字节数**旁存（`WeakMap`，键是记录对象本身）。
  存数字而不是存文本 —— 存文本等于峰值多出一整份「快照的全部规范化 JSON」，那正好是这次不该付的代价。
  数字必须由 `utf8Bytes(text).byteLength` 算，不能拿 `text.length` 顶替（中文标题是 3 倍关系，
  混用会让空间估算偏小到可能写满磁盘）。

### D. 探测按批（`sqliteBatching.ts` + `sqliteTargetPorts.ts`）

`WHERE attachment_id IN (?, ?, …)` 按 256 切片，一片一条 SQL；**先校验 id 再去重**，顺序保持调用方给的顺序；
整批读失败一律抛（绝不退化成「这批都没有」）。批大小只有一个定义点，生产与被测共用。

实测探测段 SQL 条数：

| 用例 | 基线 | 当前 | 说明 |
|---|---|---|---|
| `all-new` m（目标空） | 505 | **7** | −98.6% |
| `many-small` m | 905 | **8** | −99.1% |
| `mostly-existing` s（20 会话） | 145 | **128** | 只 −12% |
| `mostly-existing` m（100 会话） | 805 | **608** | 只 −24% |

**为什么旧备份场景只降这么点**：命中后仍**逐条** `loadSession`（`sqliteTargetPorts.ts:225`，
约 6 条 SQL/会话）：`608 = 100×6 + 8`、`128 = 20×6 + 8`。**下一刀就在这条 `loadSession` 批量化上**
（已写进 §6）。文件驱动上 `mostly-existing` m 的探测墙钟甚至从 110.9 涨到 114.5 ms —— 那一段已经
不被往返主导，改它不省钱。

### E. 写入语句复用（`preparedStatements.ts` + `targetApply.ts`）

把「每行 prepare + run」换成「每个**不同 SQL 文本** prepare 一次 + 多次 run」，缓存生命周期 = 一个事务
scope（事务结束即失效，不会把语句泄漏到别的 scope）。语句**执行**次数不变，prepare 次数从
`O(行数)` 降到 `O(不同 SQL 条数)`。

实测（`all-new` m）：

| 指标 | 基线 → 当前 |
|---|---|
| apply 段 SQL 条数 | 19500 → **7601**（−61%） |
| apply 段 SQL 时间（memory） | 87.4 → **57.3 ms**（−34%） |
| apply 段墙钟 memory / file | 364 → **173**（−52%）/ 658 → **370**（−44%） |

**这里有一条容易看错的地方**：省掉的几乎全是 `DELETE`（`delete 8000 → 200`）与 `SELECT`（`6103 → 1507`），
`INSERT` 一条没省（`6700 → 6700`）—— 变的是**单条成本**（预编译后 10.3µs → 7.6µs）。
所以「SQL 条数 −61%」与「SQL 时间 −34%」不矛盾，也不是同一件事。

### F. 回读校验提速（`verificationReuse.ts` + `readBack.ts`）

两件事，都不许削弱校验强度：

1. `mapWithConcurrency`：会话/原件从「一条一条等」换成有上限并发，**结果顺序与逐条 await 完全一致**。
2. `planOriginalVerification`：按**可证明的物理身份**分组（同一 id，或「内容寻址地址 + sha256 + 登记长度」
   三者齐备时跨 id 同组），同一组只做一次真内容校验。

底线没动：数据库里的 `sha256` 依然不能充当「实际内容校验」，**每个物理对象至少真校验一次**；
复用搬动的是**观察值**，不是结论 —— 每条登记项仍按自己那份期望判等，同一物理对象上
「一条期望对、一条期望错」时，错的那条照样判失败（这条有专门用例）。

实测（真盘 1 MiB 原件、真算 SHA-256）：

| 口径 | 数字 |
|---|---|
| 复用（c=1） | **3.30×** |
| 复用（c=4） | **4.37×**（150 MiB 真实读取 → 30 MiB） |
| 紧跑基线 c=1 中位 375 ms → c=4+复用中位 70 ms | **5.37×** |
| 确定性口径（按字节） | **5.00× 更少真实读取** |
| 纯哈希部分 | 3.44× |
| 会话去重 | 23% 少读 |

**并发本身在 `node:sqlite` 上没有正收益**（c=4 相对 c=1 只有 1.07×），真 IO 下约 1.7×；
默认并发 4 是给真机 IO 留余量，不是「本地实测 4 倍」。
**不要把这个复用数字说成端到端加速**：整套基准的旧合成数据里每个原件字节都不同，复用命中率恒为 0，
所以旧端到端表里回读段是 140 → 140 ms。现新增 `shared-originals`（100 会话、400 条登记、20 份独立 8 KiB 字节）
做了分段开/关对照：memory 与 file 驱动下，内容仓落位的真校验对象数都是 **400 → 20**，哈希字节
**3.13 → 0.16 MiB**；`legacy-bytes` 开关两边都仍为 400。8 KiB 小对象下回读墙钟样本区间重叠，
**还不能说显著墙钟加速**。该分段实验通过测试内存内容仓替身与生产 apply/readback 函数，
不是手动备份入口的端到端迁仓（该入口当前不传 `stagedObjects`）。完整口径与每臂数据见
[`import-bench.md` §11.1](import-bench.md)。

### G. 进度与取消（`importProgress.ts`、`legacyImportCopy.ts`、`LegacyJingluoImportSection.tsx`）

- 段级进度模型（阶段、已处理/总数、可展示的当前项），供设置页渲染。
- 取消语义**明确分档**：`pickPreview` 的取消是**逻辑取消**（abort → `LEGACY_IMPORT_CANCELLED`，
  迟到的结果丢弃、`source.close()`）；**`committing` 阶段不可取消**（事务已开始，中途按取消
  等于留下半份数据）。`finally` 强制 `store.reset()`。
- 文案走本地副本表（`legacyImportCopy.ts` + `check-i18n.mjs` 的 `LOCAL_COPY_TABLES`），
  与 `walletCopy.ts` 同一先例，不新增 i18n 键也能过门禁。

### 附带修复（不属于提速，但同一批发现的真缺陷）

- `staging.ts` 的 `verifyAttachment` / `verifyBinary` 此前会把调用方作用域里的符号当成本地符号用，
  实际是 `ReferenceError` —— 已重新实现（`w17-lane1-bridge-apply` 6/6 恢复）。
- `exporter.ts` 的 `clear('export-start')` 改为无条件执行，避免上一轮的标记串到这一轮。

---

## 4. 怎么读这些数字（口径，别跳过）

1. **只在同环境内可比。** 两棵树同量具、同机器、min-of-N。跨机器、跨驱动、跨 `--samples` 不可比。
2. **`node:sqlite` 是「本地函数调用」级别的驱动**，一次往返约 1.6µs。真机 expo-sqlite 的往返是异步桥调用，
   贵一个数量级 —— 所以**往返类优化（D/E）在真机上的收益应当好于本文表格**，而本文表格已经是保守下界。
   反过来，**CPU/字节类优化（C/F）不受此影响**，本文数字对真机更可迁移。
3. **`arrayBuffers` 是进程级下界**，不是真机 RSS。基准里另有一处整体口径 `445 MiB / 401 MiB 归档 ≈ 1.11×`，
   与 B 线「该段增量 1.00×」量的不是同一件事，别混用。
4. 百分比一律按「基线 → 当前」算，四舍五入到整数；两个数差 1–2% 的格子不要当结论（见 §5）。

---

## 5. 明确没测到 / 不可判（不要当成通过）

- **真机耗时、真机内存**：全部 `NOT_RUN`。`node:sqlite` + Windows 文件系统 ≠ expo-sqlite + Android fsync。
- **`few-large` m / file 驱动**：基线自己两次就 3502 / 4052（差 16%），当前 3877 / 3819；
  同形态同档位 memory 驱动是 2567 → 2208（−14%），方向相反。**这一格不可判**，要 `--samples 5` 或真机。
- **`.attachments.zip` 通道、加密/KDF、回滚路径、真机 UI 交互**：`NOT_RUN`。
- **`mostly-existing` 的 `loadSession` 批量化能省多少**：只反推过「600/608 条语句、file 驱动 114.5 ms 里占大头」，
  **没做改动验证**。
- **双环境验收未做**：本次没有任何 UI 改动在浏览器里走过用户入口，也没有 390/360 截图，没有 Android 模拟器验收。
  按仓库规矩，UI 改动（G 线的设置页文案与进度展示）**不算完成**，只有代码与单测通过。
- **APK 交付**：不涉及（本次不交付 APK）。

---

## 6. 已知欠账（下一刀按收益排序）

1. **`existingSessions` 命中后逐条 `loadSession`**（`sqliteTargetPorts.ts:225`）—— 旧备份场景探测段
   仍然 `6 × 会话数` 条 SQL，是 D 线剩下的全部空间。
2. **`loadDiskFileDigest` 与 `contentStoreDigestOf` 两处摘要判定重复**（`sqliteTargetPorts.ts`），
   没有机械保证两者不漂。
3. **`targetApply.ts` 的 `metaPresence` / `attachmentIdBySha` 记忆化**依赖注释级不变式，没有断言守住。
4. **`readBack.ts` 把 `loadFileDigest` 的抛出折成 `{state:'error'}`**，诊断信息偏粗。
5. **`storeIndex` 让整表驻留内存**（B/C 线的残留）。
6. 无法从选中阶段取消（`pickPreview` 只有逻辑取消）；真机上「选完包、开始读」之间没有预检。

---

## 7. 怎么复现

```bash
# 基准自检（20 项）
node scripts/perf/import-bench/index.mjs --self-check

# 端到端对照（当前树 vs 基线树用同一份 .mjs）
node scripts/perf/import-bench/index.mjs --samples 3 --warmup 1 --attribution-samples 2
node scripts/perf/import-bench/index.mjs --driver file --samples 2 --warmup 1 --attribution-samples 2
node scripts/perf/import-bench/index.mjs --json out.json --scale all --shape all

# 基线对照不需要 checkout：git archive 2e9c9d6d 到临时目录，把同一份 scripts/perf/import-bench/ 拷进去
```

细节（用例定义、七段编排、指标定义、11 条边界）在 [`import-bench.md`](import-bench.md)。

---

## 8. 验收状态（真实退出码）

| 项 | 结果 |
|---|---|
| `node scripts/check-mono-boundaries.mjs` | 218/218，exit 0（**没抬基线**） |
| `node scripts/check-architecture.mjs` | exit 0 |
| `node scripts/check-module-boundaries.mjs` | exit 0 |
| `node scripts/check-test-layout.mjs` | 孤儿 0 / 命名违规 0 / 落位 0，exit 0 |
| `node scripts/check-eol.mjs` | exit 0（2254 个文件无 CRLF） |
| `node scripts/check-doc-refs.mjs` | exit 0 |
| `node scripts/check-i18n.mjs` | 831/831，exit 0 |
| `node scripts/check-test-duplication.mjs` | exit 0 |
| `pnpm -s type:mobile` | exit 0 |
| `node tests/run-layer.mjs unit` | **461/461 PASS**（基线 457/457） |
| `node tests/run-layer.mjs integration --case tests/integration/legacy-import-reuse-wiring.test.mjs` | **3/3 PASS**；去掉 manualBackupMerge 装配参数的负向控制 **FAIL**（护栏有效） |
| `node tests/run-layer.mjs integration` | 两个既有失败（`quota-exhausted`、`auto-title`；在基线 `2e9c9d6d` 同样失败），1 项 env skip（缺 `dist-standard` 产物）；整体 runner exit 77 |

`check:mobile-imports` 在基线与当前树上**报同一批问题**（212 条边 / 97 条深链 / 三个既有回归），
是既有债务，本次未修。