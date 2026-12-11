# 覆盖升级演练手册（老用户从旧正式版直接升级）

> 目标：把「老用户不卸载、不清数据，直接用新包覆盖安装」这件事，变成**可重复执行、机器可判、说得出哪一条没测**的流程。
> 装置：`scripts/drill-android-upgrade.mjs`；判据引擎的规格测试：`tests/unit/upgrade-drill-spec.test.mjs`；
> 逐版本放行状态：`docs/UPGRADE-ALLOWLIST.md`；一次真实执行记录：`evidence/upgrade-drill/2026-12-03-real-run.md`。

## 0. 一句话结论先说在前面

**「覆盖升级后数据还在」这句话，只对同一条持久化链路成立，而且必须有设备读数做证。**
两类链路要分开说，不能混：

| 链路 | 旧版数据在哪 | 候选版会不会自动读 | 能不能声称「支持直升」 |
|---|---|---|---|
| SQLite 世代（RN/Expo 壳，`versionCode >= 48`） | 应用私有目录 `files/SQLite/jingluo-main.db` | 会（同一个库文件，仍是同一套 schema） | **只有演练通过后才可以**，且只对放行清单里点过「通过」的版本 |
| WebView 世代（Capacitor 壳，`versionCode < 48`） | `app_webview/Default/IndexedDB`（IDB 库 `chat-demo`） | **不会**：生产侧旧库探测器当前结论是 `capability-blocked`，按「未知」处理并落「全新安装」标记后开空库 | **不得声称**。旧数据文件仍留在设备上，但新版读不到；正确路径是「导出归档 → 新版导入」 |

第二行不是猜测：`apps/mobile/src/shell/firstRunChoice.ts` 的 `AUTO_FRESH_STATUSES` 明确包含
`capability-blocked`，而生产装配里旧库探测桥不可用时正是这个状态。**「看不到旧数据」被当成
「没有旧数据」，于是开了空库** —— 这是本演练要盯住的第一号风险，也是用例 4 的全部意义。

## 1. 判据总表

| id | 类型 | 机器判据（不通过即失败） | 证据通道 |
|---|---|---|---|
| ID-1 | hard | 旧包身份四件套可读（包名 / versionCode / versionName / 签名指纹） | 本机 aapt2 + apksigner |
| ID-2 | hard | 候选包与旧包包名相同 | 同上 |
| ID-3 | hard | 候选包与旧包签名指纹相同 | 同上 |
| ID-4 | hard | 候选包 versionCode > 旧包 versionCode | 同上 |
| ID-5 | hard | 两包签名指纹都等于 `config/appIdentity.json` 的 `expectedCertSha256` | 同上 |
| IN-1 | hard | 覆盖安装前后 `firstInstallTime` 未变（= 没有卸载重装） | `dumpsys package` |
| IN-2 | hard | 设备上生效的 versionCode 等于候选包 | `dumpsys package` |
| DB-1 | hard | 主库可读（`run-as` + `sqlite3` 打开 `files/SQLite/jingluo-main.db`） | db 通道 |
| DB-2 | hard | 会话行数**等于**期望值 | db 通道 |
| DB-3 | hard | 指定消息原文出现次数**等于**期望次数（`content` 逐字相等，不是 `LIKE`） | db 通道 |
| DB-4 | hard | 指定分支会话存在，且 `branch_of_session_id` 指向期望的父会话 id | db 通道 |
| DB-5 | hard | 指定附件 sha256 在 `file_objects` 里有行，**且盘上原件重算 sha256 相同** | db 通道 + 原件字节 |
| DB-6 | hard | 升级后读数不小于升级前基线（基线里每个会话 id、每条消息正文都还在） | db 通道（两次读数） |
| DB-7 | hard | **「最后一次自动备份之后新增」的消息与附件都在**（正文逐字 + 附件原件重算 sha256）—— 区分「完整迁移」与「只恢复到旧备份」的**唯一**硬判据 | db 通道 + 原件字节 |
| RS-1 | hard | `am force-stop` 后重启，DB-2 / DB-3 / DB-5 仍成立 | db 通道（两次读数） |
| RS-2 | hard | 重启前后 会话/消息/附件行数**完全相等**（不是 `>=`，防重复导入） | db 通道（两次读数） |
| MK-1 | hard | 「全新安装」标记状态符合期望（`present` / `absent`） | SecureStore prefs 键名 |
| MK-2 | hard | 迁移完成标记状态符合期望 | 同上 |
| BK-1 | hard | 旧版原生自动备份的时点早于「备份之后新增」那条消息的 `created_at`（备份确实落在新增之前） | `files/backups` 的 `mtimeMs` + `messages.created_at` |
| BK-2 | hard | 备份清单里的 `sha256` 等于盘上 zip 重算的 `sha256`（半截 `.part` 不算备份） | `files/backups` 清单 + 拉回 zip 重算 |
| NEG-1 | hard | 错误 WebView 目录的探测结论必须是 `unknown`，且 `mayWriteFreshInstall === false` | 探测器纯函数 + 设备目录 |
| OR-1 | hard | 旧壳 origin 对应的 IndexedDB 目录存在（`<token>.indexeddb*`，token 由 origin 推导） | 设备目录 + **配置项** origin |
| DB-8 | hard | 同 id 冲突保留两份：两条不同正文**分别**落在**不同** `session_id` 下、各 1 次 | db 通道 |
| UI-1 | obs | 可见会话行数 —— **只记数，不当判据**（RN 列表虚拟化，看不到 ≠ 不存在） | uiautomator dump |
| UI-2 | obs | 界面出现指定文案（救援页 / 安全模式文案的人工确认辅助） | uiautomator dump |
| DK-1 | obs | `/data` 可用空间读数（磁盘不足用例的前置证据） | `df /data` |
| LG-1 | obs | logcat 里 `[boot]` / `migration` 相关行 | `adb logcat -d` |

三条不许破的口径：

1. **OBS 永远不能顶替 hard。** `UI-1` 数出来的行数、截图里看见的标题，都不构成 DB-2 的证据；
   判据引擎里 `obs` 状态只进证据文件，不参与「通过」判定（`tests/unit/upgrade-drill-spec.test.mjs` 有专门用例）。
2. **「量不到」不是「通过」。** 发布包不可 `run-as` 时，DB-* 全是 `not-measured`，脚本 exit 3。
3. **只数条数不算验证。** 条数对而正文不对、正文对而次数翻倍（重复导入）、库里有行而原件不在，
   都判 FAIL。

## 2. 两条证据通道，强度不同

- **db 通道（唯一能支撑 hard 判据）**：`adb exec-out run-as <pkg> cat files/SQLite/jingluo-main.db`
  拉回本机，用本机 `sqlite3 -json` 查 `sessions` / `messages` / `file_objects`；
  附件按内容寻址路径 `files/objects/<scope>/<sha 前两位>/<sha256>` 找原件，**拉回来重算 sha256**。
  前提是包 **debuggable**。`scripts/check-apk-debuggable.mjs` 明令发布包不许 debuggable，
  所以 **正式发布包上这条通道必然不可用** —— 这是事实，不是脚本的缺陷。要跑通 hard 判据，
  必须用同 versionCode 的 internal/debug 变体（数据布局相同，见 `AGENTS.md` 的构建口径）。
- **ui 通道（只做 OBS）**：`uiautomator dump` 的可见文本。能证明「界面起来了、没崩、文案对」，
  不能证明「库里那 37 条消息都在」。

## 3. 命令与参数

```bash
# 看四条用例与判据清单（不碰设备）
node scripts/drill-android-upgrade.mjs plan

# 记录两个包的身份（包名 / 版本 / 签名指纹 / 文件 sha256）
node scripts/drill-android-upgrade.mjs identity --old-apk <旧包> --apk <候选包>

# 覆盖安装（一律 install -r，不卸载、不清数据）
node scripts/drill-android-upgrade.mjs install --slot old --old-apk <旧包>
node scripts/drill-android-upgrade.mjs launch
node scripts/drill-android-upgrade.mjs snapshot --label before      # 升级前基线
node scripts/drill-android-upgrade.mjs seed                        # 打印人工播种步骤 + 校验命令

node scripts/drill-android-upgrade.mjs install --slot candidate --apk <候选包>
node scripts/drill-android-upgrade.mjs verify \
  --expect-sessions 3 \
  --expect-message "消息原文（逐字）" \
  --expect-attachment-sha256 <64 位 hex> \
  --expect-branch "S1-B=S1" \
  --baseline --restart --observe-disk --capture-logcat 400

# 读已有台账，打摘要并按结论退出
node scripts/drill-android-upgrade.mjs report --out <证据目录>

# 判据引擎负控自检（不需要设备）
node scripts/drill-android-upgrade.mjs self-test
```

| 参数 | 说明 |
|---|---|
| `--serial` | 目标设备序列号；默认 `ANDROID_SERIAL`，再默认 `fc987824` |
| `--package` | 被测包名；默认读 `config/appIdentity.json` 的 `applicationId`（脚本里不写死） |
| `--old-apk` / `--via-apk` / `--apk` | 旧正式版 / 中间版（2.0.3）/ 候选包 |
| `--out` | 证据与 `drill.json` 落盘目录（默认在系统临时目录下按时间戳新建） |
| `--adb` / `--aapt2` / `--apksigner` / `--sqlite` | 工具显式指定；不给则依次从环境变量、`android/local.properties` 的 `sdk.dir`、`<SDK>/build-tools/*` 探测 |
| `--channel auto\|db\|ui` | 证据通道；`auto` 先试 db，失败退 ui（只会拿到 OBS） |
| `--expect-sessions <n>` | 会话行数必须等于 n |
| `--expect-message <text>` | 消息原文必须出现 1 次（可重复给多条） |
| `--expect-message-times <n>` | 上一条的期望次数（默认 1） |
| `--expect-attachment-sha256 <hex>` | 附件必须在库里且原件字节一致（可重复） |
| `--expect-branch <子>=<父>` | 分支列必须指向父会话（可重复） |
| `--expect-fresh-marker <present\|absent>` / `--expect-migration-marker <present\|absent>` | 标记状态期望 |
| `--baseline` | 用 `--out` 里的升级前基线做 DB-6 |
| `--restart` | force-stop 后重启再核对（RS-1 / RS-2） |
| `--observe-disk` / `--capture-logcat <n>` | 记录 `/data` 空间 / 抓 logcat（OBS） |
| `--i-know-this-clears-app-data` | **危险开关**：只有它能让脚本执行卸载/清数据（仅「确实新装」用例） |
| `--allow-shared-emu` | 允许操作 `emulator-5554`（外部陈旧实例，几乎永远不该加） |

退出码：`0` 全部 hard 判据通过（且没有 `not-measured`）／`1` 有 hard 判据失败／
`2` 用法或环境错误（未执行任何设备操作）／`3` 有判据量不到，或有阶段必须人工。

## 4. 四条用例

### 用例 1：旧正式版 → 候选版覆盖安装（`--case older-direct`）

**执行方式**

```bash
node scripts/drill-android-upgrade.mjs install --slot old --old-apk <旧正式版>
node scripts/drill-android-upgrade.mjs launch
# —— 人工播种（见下），完成后 ——
node scripts/drill-android-upgrade.mjs snapshot --label before
node scripts/drill-android-upgrade.mjs install --slot candidate --apk <候选包>
node scripts/drill-android-upgrade.mjs verify --expect-sessions 3 \
  --expect-message "<S1 里那条原文>" --expect-attachment-sha256 <hex> \
  --expect-branch "S1-B=S1" --baseline --restart
```

**人工步骤（脚本不代替，也不会假装做完）**

1. 打开旧版，新建 3 个会话，记作 S1 / S2 / S3；
2. 在 S1 发一条**只有你能复现的原文**（建议带时间戳 + 随机串），全文抄下来当 `--expect-message`；
3. 在 S1 里对某条消息「创建分支」，新会话记作 S1-B；
4. S2 发一条带**图片**的消息，S3 发一条带**文件**的消息；
5. 跑 `snapshot --label before` 拿到基线读数（会话/消息/附件行数）；
6. 记下两个附件的 sha256（`file_objects.sha256`，或等升级后用 `--expect-attachment-sha256` 核对）。

`seed` 子命令会把上面这些步骤连同校验命令一起打印出来，并以 exit 3 收尾 —— **它不会把「等人点」
记成「已完成」**。

**机器判据**：ID-1..ID-5、IN-1、IN-2、DB-1..DB-6、RS-1、RS-2 全部 pass 才算通过；
任一 `not-measured` 则本用例结论是「未测」，不是「通过」。

### 用例 2：经过 2.0.3 的用户（`--case via-203`）

场景：老版本写过内容 A，2.0.3 又写过内容 B 并落了「全新安装」标记，现在升候选版。

**执行方式**：`install --slot old` → `launch` → 人工写 A → `install --slot via` → `launch` →
人工写 B → `snapshot --label before` → `install --slot candidate` → `verify --restart`
（再补 `--expect-fresh-marker present` 核 MK-1）。

**机器判据**：ID-1..ID-5、IN-1、IN-2、DB-1、DB-2、DB-3（A 与 B 各一条，次数都要对）、DB-5、DB-6、
MK-1、RS-1、RS-2。**RS-2 是这条用例的重点**：中途换过壳、库里已有标记，重启后若把 A 再导一次，
行数会变大，`RS-2` 必须红。

### 用例 3：迁移中断三处强杀 + 磁盘不足（`--case interrupt`）

四个故障点（脚本里 `INTERRUPT_POINTS` 与文档同一份字面量）：

| 故障点 | 怎么制造 | 观察口径（机器可判的部分） |
|---|---|---|
| `staging-half` | 迁移暂存写一半时强杀：`adb shell am force-stop <pkg>`（或 `kill -9` pid），时机靠盯 logcat 的 `[boot]` 行 | 重启后 **DB-1 可读且 DB-2 等于原读数**（不许建空库）；MK-2 不得是 `present` |
| `before-main-commit` | 主库事务提交前强杀 | 重启后不得出现「迁移完成」（MK-2 != present）；不得把半迁移当完成 |
| `after-commit-before-marker` | 主库已提交、「迁移完成」标记未写时强杀 | 重启后按结果见证收敛：**RS-2 行数完全相等**（不许重复导入），随后 MK-2 可转 `present` |
| `disk-full` | 把 `/data` 压到接近满（模拟器可用 `-partition-size` 起小分区；真机需要 root 级操作） | 失败关闭：`LG-1` 里应出现 ENOSPC 相关行；MK-2 不得是 `present`；旧库文件不得被删；界面给可兑现提示（`UI-2` 辅助） |

**执行方式**：`install --slot candidate` 之后按表逐个制造故障点，每次重启后跑
`verify --expect-sessions <故障前读数> --capture-logcat 400 --observe-disk`。

**诚实的边界**：`disk-full` 在**非 root 真机上无法如实制造**（不能随意填 `/data`），
脚本对这一点只提供 `--observe-disk` 的读数与 logcat 证据，**该故障点在本仓库当前设备上标记为
「未执行（需要 root 或可指定分区大小的模拟器）」**，不得写成通过。

### 用例 4：确实新装 + 错误目录负控（`--case fresh-negative`）

**执行方式**

```bash
node scripts/drill-android-upgrade.mjs uninstall --i-know-this-clears-app-data   # 会清掉设备上全部数据
node scripts/drill-android-upgrade.mjs install --slot candidate --apk <候选包>
node scripts/drill-android-upgrade.mjs launch
node scripts/drill-android-upgrade.mjs verify --expect-sessions 0 --expect-fresh-marker present
node scripts/drill-android-upgrade.mjs probe --negative --expected-dir app_webview/Default/IndexedDB
```

**机器判据**：DB-2 == 0（空库）、MK-1 == `present`、**NEG-1**：给探测器一个错的目录
（`.../IndexedDB.neg-control`），结论必须是 `unknown` 且 `mayWriteFreshInstall === false`。
`NEG-1` 的判定逻辑在纯函数 `classifyLegacyProbe` 里，因此**即使设备侧 `run-as` 不可用，
这条口径仍由 `tests/unit/upgrade-drill-spec.test.mjs` 的 9 个分支守住**（错目录 / 列不出 /
读不开 / 主库已在 / 有无旧库未知 → 一律 `unknown`；只有「对目录 + 列成功 + 无旧库 + 无主库」才是 `fresh`）。

## 5. 已实测到的三个坑（写在这里，省下一次踩）

1. **`adb exec-out` 不传远端退出码。** `adb exec-out run-as <pkg> cat <db>` 在包不可 debuggable 时，
   会把 `run-as: package not debuggable: …` 当作 **stdout 内容**返回，退出码仍是 0。
   不校验就会把这段英文当成库文件，随后 sqlite3 报 `file is not a database`，很容易被误读成「库坏了」。
   脚本现在的做法：先 `run-as ls` 探路 + 校验 `SQLite format 3\0` 魔数，失败一律 `not-measured`。
2. **Windows 上 `apksigner` 是 `.bat`。** Node 18+ 的 `spawnSync` 直接执行 `.bat` 会 `EINVAL`，
   必须 `{ shell: true }`；否则签名指纹永远读不到，`ID-3` / `ID-5` 会一直是 `not-measured`。
3. **RN 列表虚拟化。** UI dump 里只出现视口内的行，`UI-1` 的计数天然小于真实条数；
   任何「用 UI 计数代替 DB 计数」的做法都会把误判写进证据。

## 6. 一次真实执行的结果

见 `evidence/upgrade-drill/2026-12-03-real-run.md`。摘要：本机设备（Android 15）上完成了
「同 versionCode 覆盖安装 + 启动」的实测，`IN-1` pass；数据层判据因发布包不可 `run-as`
全部如实标记为 `not-measured`（exit 3），**没有**任何一条被写成通过。

## 7. 关键测试数据：「最后一次备份之后新增」（整套验收的核心）

旧版（Android 2.0.2 / versionCode **50**，发布提交 `6ec8d8ed`，Capacitor 8.6.2）自带原生自动备份，
默认开启、最小间隔 24 小时，落在 `getFilesDir()/backups`：`.zip` + 清单、原子写 `.part`、
返回 `sha256` 与 `mtimeMs`。

这件事带来一个**必须专门设计数据**的后果：

> 只要候选版「把旧备份找回来并恢复」，备份时点之前的会话、消息、附件**全部都在** ——
> 它会一路通过 DB-2 / DB-3 / DB-4 / DB-5 / DB-6。**「只恢复旧备份」与「完整迁移」
> 在备份时点之前的数据上完全同形，任何一条只盯那批数据的判据都分不出二者。**

唯一能分开它们的证据，是**晚于备份时点**才写进旧库的那批数据。因此用例 1 的播种序列是
**固定且有顺序**的：

```
① 旧版建会话 S1 / S1-B（分支）/ S2，并在 S1 写「备份前」消息
② 触发/等到一次自动备份真的落盘（files/backups 下 b-<ms>.zip + 清单），抄下 mtimeMs
③ 备份之后再在 S1 追加 1 条消息 + 上传 1 个附件      ← 这一批只在「完整迁移」里才该出现
④ 覆盖安装候选版，verify
```

顺序一颠倒（先写 ③ 再等备份），③ 会被包进备份里，DB-7 立刻失去区分力 —— 那时它通过也说明不了任何事。
所以 BK-1 会拿备份的 `mtimeMs` 与 ③ 那条消息的 `created_at` 比先后：**顺序错了直接判 FAIL**，
不留给「大概是按顺序做的」。

`DB-7` 的判定**不做任何宽容**：消息按 `content = ?` 逐字比对（不 LIKE、不数行），附件要求
「`file_objects` 里有行 **且** 盘上原件重算 sha256 相同」。数据本身写死在
`scripts/drill-upgrade-fixtures.mjs`（fixture `vc50-post-backup`），完整预期值见
`evidence/upgrade-drill/2026-12-03-vc50-prep.md` 的预期值表；其中附件 sha256 是从**固定字节现算**的
真值（`node scripts/drill-upgrade-fixtures.mjs self-check` 可复算），不是占位符。

## 8. 四类用例：怎么跑、怎么判

四类验收场景与脚本用例的对应关系（脚本用例共 5 个：4 个正式 + 1 个补充）：

| 类别 | 脚本用例 | 设备前置 | 关键判据（机器可判） |
|---|---|---|---|
| ① vc50 直升 | `older-direct`（fixture `vc50-post-backup`） | vc50 发布包 + 候选包 + debuggable 变体 | `DB-7`（含 `BK-1`/`BK-2` 前提）、`DB-2/3/4/5/6`、`RS-1/RS-2`、`OR-1` |
| ② 经过 2.0.3 | `via-203`（fixture `via-203`） | `--old-apk` + `--via-apk` + `--apk` | A/B 各恰好 1 次（`DB-3`）、`RS-2` 行数**完全相等**、`MK-1` |
| ③ 同 id 冲突 | `id-conflict`（fixture `id-conflict`，补充用例） | 候选包 + 可 run-as | `DB-8`（两份在不同 `session_id`）、`DB-3`、`RS-2` |
| ④ 迁移中断 + 真新装 + 错误目录负控 | `interrupt` + `fresh-negative` | 候选包；负控要 `--i-know-this-clears-app-data` | `MK-2`（不得假 `present`）、`RS-2`、`NEG-1`（必须 `unknown`）、`DB-2` |

### ① vc50 直升（`older-direct`）

```bash
# 0) 生成附件固定字节（sha256 就是判据里的那个值），再 adb push 到设备，供界面里选它
node scripts/drill-upgrade-fixtures.mjs write --out ./tmp/vc50-fixture
adb push ./tmp/vc50-fixture/vc50-post-backup-attachment.txt /sdcard/Download/

# 1) 按 docs 第 7 节的顺序在旧版里播种（会话 → 等备份 → 备份后新增消息+附件）
node scripts/drill-android-upgrade.mjs seed --fixture vc50-post-backup

# 2) 取升级前基线
node scripts/drill-android-upgrade.mjs snapshot --label before --fixture vc50-post-backup

# 3) 覆盖安装（install -r，不卸载不清数据）+ 重启核对
node scripts/drill-android-upgrade.mjs install --slot candidate --apk <候选包>
node scripts/drill-android-upgrade.mjs verify --fixture vc50-post-backup --restart \
  --expect-origin <旧壳 origin，配置项>
node scripts/drill-android-upgrade.mjs report
```

**通过判据**：`drill.json` 里用例 `older-direct` 的每条 hard 判据都是 `pass`，且
`completeness.completeness === "full-migration"`。**任何一条 `not-measured` 都不算通过**（exit 3）。

### ② 经过 2.0.3（`via-203`）

```bash
node scripts/drill-android-upgrade.mjs install --slot old  --old-apk <更老的包>
# 【人工点】建会话 A，发固定原文 A
node scripts/drill-android-upgrade.mjs install --slot via  --via-apk <2.0.3>
# 【人工点】建会话 B，发固定原文 B（此时 2.0.3 会写下「全新安装」标记）
node scripts/drill-android-upgrade.mjs install --slot candidate --apk <候选包>
node scripts/drill-android-upgrade.mjs verify --fixture via-203 --restart --expect-fresh-marker present
```

**通过判据**：A 与 B 各恰好 1 次；`RS-2` 重启前后 会话/消息/附件行数**完全相等**（不是 `>=`）。
多一条 = 重复导入，判 FAIL。

### ③ 同 id 冲突（`id-conflict`，补充用例）

场景：旧库里 `s-dup-01` 的内容是甲，主库里同一个 id 的内容是乙。**必须保留两份** ——
内容不同就是两条不同的会话，按 id 覆盖等于悄悄删掉用户的一条会话。这不是臆想的边界：
本仓库 `messages` 表的主键注释里就写着「合同 fixture 就是三个会话共用 id `u`」。

```bash
node scripts/drill-android-upgrade.mjs run --case id-conflict --apk <候选包>   # 会打印播种步骤
node scripts/drill-android-upgrade.mjs verify --fixture id-conflict --restart
```

**通过判据**：`DB-8` pass —— 两条不同正文各 1 次，且**落在不同 `session_id` 下**，会话数等于 2。
只数会话数救不了这个场景（覆盖之后条数会变少，而「本来就少一个」永远说得通）。

### ④ 迁移中断 + 确实新装 + 错误目录负控

```bash
# 三处强杀（staging-half / before-main-commit / after-commit-before-marker）+ 磁盘不足
node scripts/drill-android-upgrade.mjs run --case interrupt --apk <候选包>

# 真新装 + 错误目录负控（会卸载，必须显式同意）
node scripts/drill-android-upgrade.mjs run --case fresh-negative --apk <候选包> --i-know-this-clears-app-data
```

**通过判据**：中断后重启不得建空库、`MK-2` 不得假 `present`；`after-commit-before-marker` 必须靠
「结果见证」收敛而不是重复导入（`RS-2` 行数完全相等）；负控里 `NEG-1` 必须是 `unknown`
（探测器在错误目录上给出 `fresh` = 把「看不到」说成「没有旧数据」，判 FAIL）。

## 9. 「备份恢复通过」与「完整迁移通过」是两行结论

`report` 除了判据结论（exit code），单独给一行**迁移完整性**：

| 完整性结论 | 含义 | 能对外说什么 |
|---|---|---|
| `full-migration` | 含「最后一次备份之后新增」的数据都在（`DB-7` 全 pass） | 可以说「完整迁移通过」 |
| `backup-restore-only` | 备份时点之前的都在，备份之后新增的**缺**（`DB-7` fail 而备份前判据全 pass） | **只能**说「备份恢复通过」，**不能**说「完整迁移通过」 |
| `inconclusive` | `DB-7` 没跑 / 量不到，或备份前后都崩了 | 什么都不说，记「未测」 |

规则硬编码在 `classifyCompleteness()` 里：**只有一种路能到 `full-migration` —— `DB-7` 存在且全部 pass**。
「量不到」永远退回 `inconclusive`，不许升级成 `backup-restore-only`。

## 10. origin 是配置项，不是常量

旧版是 Capacitor 壳，数据在 `app_webview/Default/IndexedDB/<token>.indexeddb.leveldb`，
token 由 Chromium 按 `<scheme>_<host>_<port>`（端口缺省记 `0`）生成。**换一个 origin 打开就是另一个库** ——
于是「什么都没读到」会被当成「用户没有旧数据」。所以：

- origin 的**值**只从三处来：`--expect-origin`、环境变量 `JINGLUO_LEGACY_ORIGIN`、
  `config/appIdentity.json` 的 `legacyWebviewOrigin`；
- 脚本与数据文件里**不出现任何具体地址**（`check:endpoints` / `check:ip` 门禁就是这么要求的，
  而且换 origin 不该改代码）；
- `OR-1` 把「配置值 → token → 设备上有没有这个目录」串起来判：目录不存在 = FAIL，
  origin 值不可解析 = `not-measured`（不许拿一个默认地址蒙）。

## 11. 本轮（2026-12-03）的准备状态：只准备，未执行

`evidence/upgrade-drill/2026-12-03-vc50-prep.md` 是本轮的唯一记录。要点：

- **跑了**（不需要设备）：`node scripts/drill-upgrade-fixtures.mjs self-check`
  （附件 sha256 复算一致）、`node scripts/drill-android-upgrade.mjs plan`、
  `node scripts/drill-android-upgrade.mjs self-test`（判据引擎负控）、
  `node --test tests/unit/upgrade-drill-post-backup.test.mjs tests/unit/upgrade-drill-spec.test.mjs`。
- **没跑**（需要设备 / APK）：`identity` / `install` / `launch` / `snapshot` / `seed`（人工点）/
  `verify` / `probe` / `origin` / `run` 的**全部真机分支**。
- 因此 `docs/UPGRADE-ALLOWLIST.md` 里 **vc50 仍是「未测」**，一列也没有被写成通过。

