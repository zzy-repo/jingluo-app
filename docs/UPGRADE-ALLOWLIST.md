# 覆盖升级放行清单（逐 versionCode）

> 用途：**回答「这个旧版本的正式版用户，能不能不卸载直接升到新包」时，只看这张表，不看直觉。**
> 装置与判据见 `docs/UPGRADE-DRILL.md`，证据落 `evidence/upgrade-drill/`。
> 本表的每一格都必须来自一次真实执行记录；**没有记录的行只能写「未测」**。

## 0. 读法（先读这五句）

1. 「测过 / 通过 / 未通过 / 未测」这些列是**互斥的当前状态**，不是历史累计：
   一行同时只能有一种状态。重跑覆盖旧结论时，请连同证据文件一起改。
2. **「未测」不等于「大概率没事」**。放行口径只有一条：`测过 = 是` 且对应结论为「是」且
   `证据` 指向仓库内的执行记录。其余一律视为**不支持直升**。
3. **「备份恢复通过」不是「完整迁移通过」。** 这两列必须分开填：
   - **完整迁移通过** = 旧库全部数据都进了主库，含**最后一次自动备份之后新增**的消息与附件
     （判据 `DB-7`，前提是 `BK-1`/`BK-2`）；
   - **备份恢复通过** = 只有备份时点之前的数据在（旧版那份 `files/backups` 的 `.zip` 被找回来了），
     备份之后新增的缺。
   只恢复备份的那次执行，`drill.json` 会给出 `completeness = backup-restore-only`；
   **它只能填「备份恢复通过」这一列，另一列必须留空/写「未达」。** 混成一列就等于把
   「用户最近几天的新对话全丢了」写成「升级没问题」。
4. **签名指纹不同的旧包不算「旧正式版」**：系统会直接拒装
   （`INSTALL_FAILED_UPDATE_INCOMPATIBLE`），这类包既不能直升、也没有演练价值，
   只能让用户走「导出归档 → 新装 → 导入」。
5. 跨持久化世代的版本（WebView/IDB 时代）**即便演练也不会通过**：候选版当前没有自动导入旧
   IDB 的路径（生产侧探测器结论 `capability-blocked`，按「未知」处理并落「全新安装」标记）。
   这类版本的正确路径是归档导入，本表把它们标成「不支持直升」，而不是「未测」。

## 1. 清单

设备与工具：Android 实机（Android 15，PJA110）+ `adb`；包名真源 `config/appIdentity.json`；
已发布证书指纹 `e7c5baee517ca2b2258950e934521f2fad448d00f72f2ff7297bdf4fa00aa8a1`。

| versionCode | versionName | 旧包签名指纹（前 12） | 与已发布证书一致 | 覆盖升级测过 | 备份恢复通过 | 完整迁移通过 | 未通过 | 未测 | 证据 / 备注 |
|---|---|---|---|---|---|---|---|---|---|
| `< 48`（WebView 世代，未逐一登记） | ≤ 2.0.1 | 未登记 | 未知 | 否 | — | — | — | **未测** | **不支持直升**：数据在 `app_webview/Default/IndexedDB`，候选版无自动导入路径；路径 = 导出归档 → 新装 → 导入 |
| 15 | 1.4.0-beta.9 | 未登记 | 未知 | 否 | — | — | — | **未测** | 仅出现在 `docs/RELEASE-MANUAL.md` 的示例里，仓库内没有该包；属 WebView 世代，**不支持直升** |
| 48 | 2.0.2 | `a0f2001e5b79` | **否** | 否 | — | — | — | **未测** | 本机这份 2.0.2 包的签名指纹与已发布证书不同（内部/调试签名），**不能作为「旧正式版」直升对象**；身份已实测，见证据文件「身份实测」一节 |
| 49 | 2.0.3 | `e7c5baee517c` | 是 | 否 | — | — | — | **未测** | 候选版即 2.0.3（`versionCode 51`）的上一版；要放行需按用例 1 跑一遍 |
| **50** | **2.0.2** | 发布包（**待实测登记**，不得照抄 48 那行的 `a0f2001e5b79`） | 待实测 | **否（本轮只准备，未执行）** | — | — | — | **未测** | 目标旧正式版：发布提交 `6ec8d8ed`，Capacitor Android 8.6.2，旧库 `chat-demo` / DB_VERSION 15，原生自动备份在 `files/backups`。用例与预期值已备好：`older-direct` + fixture `vc50-post-backup`（含 `DB-7`「备份之后新增」、`BK-1`/`BK-2`、`OR-1`），见 `evidence/upgrade-drill/2026-12-03-vc50-prep.md`。**一次真机都没跑，所以只能写「未测」** |
| 51 | 2.0.3 | `e7c5baee517c` | 是 | 是（仅「同 versionCode 覆盖安装」） | — | — | — | **未测** | `IN-1`（`firstInstallTime` 未变）实测 pass；数据层判据因发布包不可 `run-as` 全部 `not-measured`（exit 3），**两列「通过」都拿不到，整体结论仍是「未测」**。要拿通过需同 versionCode 的 debuggable 变体重跑用例 1 |

> 表里没有出现的 versionCode，一律按「未测 / 不支持直升」处理。**不得**因为「表里没写它有问题」
> 就对外声称支持。

### 1.1 两列「通过」各自的取数口径

| 列 | 取 `drill.json` 里的哪个字段 | 成立条件 |
|---|---|---|
| 备份恢复通过 | `completeness.completeness` | 值为 `backup-restore-only`（或 `full-migration`）**且**没有 hard `fail`；即「备份时点之前的数据都在」 |
| 完整迁移通过 | `completeness.completeness` | 值必须**等于** `full-migration`：`DB-7` 存在且全部 `pass`（含 `BK-1`/`BK-2` 作为前提） |

`completeness = inconclusive`（`DB-7` 没跑 / 量不到）时，**两列都不许填「是」**。

## 2. 一次合格的「填表」需要什么

| 要填的格 | 必须有 |
|---|---|
| 覆盖升级测过 = 是 | 一次完整跑完 `docs/UPGRADE-DRILL.md` 用例 1（或 2）的记录，且 `drill.json` 在证据目录里 |
| 备份恢复通过 = 是 | 该记录里 `completeness` 为 `backup-restore-only` 或 `full-migration`，且没有 hard `fail` |
| 完整迁移通过 = 是 | 该记录里用例 `criteria` 列出的**每一条 hard 判据**（含 `DB-7`）都是 `pass`，且没有任何 `not-measured` |
| 未通过 = 是 | 有 `fail` 判据，并写明是哪一条、期望值、实际值 |
| 未测 = 是 | 没跑，或跑过但有 `not-measured`（例如发布包不可 `run-as`）、或有阶段必须人工而没做 |

配套命令（结果会落在 `--out` 指向的目录里，机器可读 `drill.json` + 人读摘要）：

```bash
node scripts/drill-upgrade-fixtures.mjs self-check          # 先确认 fixture 真值没漂（占位符会红）
node scripts/drill-upgrade-fixtures.mjs write --out <目录>   # 生成附件固定字节，供 adb push 到设备
node scripts/drill-android-upgrade.mjs identity --old-apk <旧包> --apk <候选包>
node scripts/drill-android-upgrade.mjs verify --fixture vc50-post-backup --restart \
  --expect-origin <旧壳 origin 配置项> --baseline --out <证据目录>
node scripts/drill-android-upgrade.mjs report --out <证据目录>   # 退出码即结论：0 通过 / 1 失败 / 3 未测
```

`report` 会同时打两行：判据结论（exit code）与**迁移完整性**（`full-migration` /
`backup-restore-only` / `inconclusive`）。填表时**两行都要看**。

## 3. 当前放行结论（2026-12-03）

- **可对外声称「支持不卸载直升」的 versionCode：无。**
- **可对外声称「完整迁移通过」的 versionCode：无。**
- **可对外声称「备份恢复通过」的 versionCode：无。**
  最接近的 51 只完成到「同版本覆盖安装成功、`firstInstallTime` 未变」，数据层尚未获得任何一条
  hard 通过 —— 按第 0 节第 2 条，这不足以放行，也不足以说「备份能救回来」。
- **50（2.0.2 发布包）本轮只做了准备**：数据、预期值、四类用例规格、`DB-7`/`BK-*`/`OR-1` 判据
  与判据引擎负控都已就位（见 `evidence/upgrade-drill/2026-12-03-vc50-prep.md`），
  但**一次真机都没跑**，所以仍是「未测」，两列「通过」都是空的。
- 49 / 51 之间（同为 SQLite 世代、同签名）**技术路线成立**，缺的是一次 debuggable 变体的完整演练。
- 48 及以下（含 WebView 世代）**不得声称支持直升**；产品侧该走归档导入，且这条路径本身也需要
  单独的演练（不在本清单覆盖范围内）。
