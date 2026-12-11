# AGENTS.md

本文件给所有参与本仓库的智能体与协作者看。**动手前先读规范正文。**

## 必读

- Issue 规范：[`docs/ISSUE-STANDARD.md`](docs/ISSUE-STANDARD.md)
- 协作流程（认领 / 分支 / 验收）：[`docs/CONTRIBUTING-ISSUES.md`](https://github.com/zzy-repo/deepseek-app/blob/test/429-error-mapping/docs/CONTRIBUTING-ISSUES.md)
- 项目协作与历史上下文：[`docs/Agent.md`](docs/Agent.md) —— **我有这个文档，你要去看**；开始新任务前先读，并核对其中每条历史信息的日期和证据。若内容过时或没有来源，先查证，不可当成当前事实。

## 三条硬规则

1. **任务只认 GitHub Issue。** 聊天里的口头计划不算任务；开工前把 Issue 状态改成 `status:in-progress`，完成后按该 Issue 的关闭条件关闭。
2. **一次只做一件事。** 一条 Issue 最多 5 项必做内容；发现问题另开 Issue 或记入 follow-up backlog，不在原单堆积。
3. **不许伪造完成。** 必须给修复前失败证据、回归真实输出、UI 截图（390 / 360）、未测边界。模拟结果不得写成真机通过。

## App 双环境验收

- **先浏览器，后 Android 模拟器。** 先在鲸落 App 的 Expo Web 预览中走真实用户入口，验证本次改动涉及的流程；UI 改动保留 390 / 360 两种宽度的截图。浏览器通过后，再用包含同一份修复的 Android 构建在模拟器上验收对应流程及原生专属路径。
- **发现问题就修，修完重验。** 任一环境发现本次范围内的问题，立即修复并重跑定向回归，然后从浏览器开始，按顺序重新验证受影响的流程。不要带着已知失败进入下一阶段；无关问题单独登记，不顺手修改。
- **两边都通过才算完成。** 分别记录版本、输入、步骤、实际结果和未测项。浏览器无法覆盖的原生行为在模拟器补验；环境受阻就标明未验收。自动化测试和门禁仍要按规定运行，不能替代双环境验收；模拟器也不等于真机。

## Android APK 交付

- **交付给用户的 Android APK，以及安装到安卓手机上的 APK，一律使用正式应用包名、Release 构建和正式发布签名。** 禁止交付或在手机上安装 RNLAB、Debug、使用调试证书签名或依赖 Metro 的安装包。
- 交付或装机前，按[发版手册](docs/RELEASE-MANUAL.md#android-apk-交付要求)核对成品。任何一项无法核实就暂停交付和装机，并说明卡点。

## Issue 关闭纪律（closing keyword）

> **事故（2026-11-19，PR #389）**：正文第 49 行写了
> `Closes #362? 不——域 1+2 只是十域中的两域，母单 #362 保持开启。`
> 作者本意是**否定**，但 GitHub 的 closing keyword 解析器**只看字符串、不看语义**：
> squash 合并（14:44:51Z）后一秒（14:44:53Z）就把追踪单 #362 自动关了。而 #362 阶段二
> 实际只完成 2/5（A/E 完成，B/C/D 未完成）、L0 耗时目标未达成、6 个命名违规未改、
> 5 个 fixture 还在散放。16:09:06Z 才人工 reopen —— 那 1 小时 24 分里，这单对所有人
> 都是"看起来完成了"，剩余工作没有承接单。

规则：

1. **PR 正文禁止对追踪单用 closing keyword。** 目标是母单（标题带 `[TRACK]` / `[追踪]`
   的汇总单，如 #362 / #301 / #285 / #245 / #62）时，**只写 `Refs #N`**，
   不写 `Closes / Fixes / Resolves #N`（含 `Closes: #N`、大写的 `CLOSES #N`）。
2. **否定句一样会被匹配。** `Closes #362? 不` / `这个 PR 不 Closes #362` 都算数 ——
   关键词后面只要跟一个 `#数字` 就成立，问号、括号、"我是否定意思"一概不看。
   想表达"不关它"，**就别把那串字写出来**：写「母单 #362 保持开启」「Refs #362」即可。
   需要举例说明规则时，用 `Closes #N`（`N` 不是数字，构不成引用）。
3. **追踪单只允许人工关闭**，且必须在 checklist 全部 ✅ 之后，按下面的命令手动关。
   任何一个子项没完成就继续挂着，未完成项另开承接单。
4. **普通 issue 可以由 PR 自动关闭**，但**合并后必须核对被引用 issue 的状态**：
   `gh issue view <n> --json state,title,closedAt` 逐条确认；关错了立刻 reopen，
   并在该单评论里写清"被 PR 误关、剩余工作是什么"。
5. **合并前核对 CI 全绿，并且分清"是谁红的"。** `gh pr view <n> --json statusCheckRollup`；
   若红的是 main 上的既有问题、与你的改动无关，**先修 main，不要在红的基础上叠加 PR** ——
   PR 的 CI 跑的是 merge-ref（main + 你的分支），main 一红，所有在飞的 PR 都跟着红，
   最后谁也说不清是谁弄坏的。（实测：为 #362 落地本节的 #411 就被 #402 拖红 —— main 上
   `src/services/memory` 带 324 条 lint 错误，而 #402 是在自身 CI 已 FAILURE 时被合并的，见 #417。）

官方口径（GitHub docs: Linking a pull request to an issue）：关键词只有 9 个 ——
`close / closes / closed / fix / fixes / fixed / resolve / resolves / resolved`；可带冒号、
不分大小写；引用形态有 `#10`、`owner/repo#100`、完整 issue URL 三种；只看 **PR 描述和
commit message**，且只在 PR 指向**默认分支**时生效。自动关闭发生在**合并那一刻**，
写错了改正文也救不回来（只能 reopen）。

```bash
# 合并后核对被引用的 issue 有没有被误关
gh issue view <n> --json state,title,closedAt
# 追踪单人工关闭（先确认 checklist 全 ✅）
gh issue edit <n> --remove-label status:in-progress --add-label status:done
gh issue close <n> --comment "checklist 全 ✅，阶段 X 完成；剩余：<无/已转 #M>"

# 合并前自查 PR 正文（可选脚本，见下）
node scripts/check-issue-close-keywords.mjs --pr <pr-number>
node scripts/check-issue-close-keywords.mjs --body-file pr-body.md --strict
```

静态检查状态：`scripts/check-issue-close-keywords.mjs` 能查出「正文 closing keyword 指向
`[TRACK]`/`[追踪]` 单」，**但目前没有进 CI**——接线要改 `.github/workflows/ci.yml`
（加 `pull-requests: read` 权限 + 一步 `--strict`），而落地这条规则的那次改动只覆盖文档与
模板。**在接线完成前，它只能手动跑：别把"脚本存在"当成"规则生效"。** 追踪：见
[`docs/ISSUE-STANDARD.md`](docs/ISSUE-STANDARD.md) 第七节。

## 常用命令

```bash
# 认领
gh issue comment <n> --body "/claim 分支 feat/xxx"
gh issue edit <n> --remove-label status:todo --add-label status:in-progress

# 查看当前可做
gh issue list --label status:todo

# 关闭（先打 done 标签）
gh issue edit <n> --remove-label status:review --add-label status:done
gh issue close <n>
```

### 网络：GitHub 必须走代理

本机直连 github 不通（`github.com` 被解析到 `57.155.223.240`；`git fetch` 报
`RPC failed; curl 28 ... port 443`，`git push` 报 `GnuTLS recv error (-110)`）。
**所有** fetch / push / ls-remote / gh 命令都要带代理，否则表现为超时或 TLS 中断：

```bash
export https_proxy=http://127.0.0.1:7897
export http_proxy=http://127.0.0.1:7897

# 一次性写法（不常驻环境变量）
timeout 120 env https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 \
  git fetch origin --prune
timeout 120 env https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 \
  git push --force-with-lease=<branch>:<old-sha> origin <branch>

# 不依赖本地 ref 缓存的复核（推完必查）
timeout 60 env https_proxy=http://127.0.0.1:7897 git ls-remote --heads origin <branch>
# socks5 亦可：-x socks5h://127.0.0.1:7897，或 ALL_PROXY=socks5h://127.0.0.1:7897
```

磁盘卫生（清 `node_modules` 不删 worktree）见
[`docs/RELEASE-MANUAL.md`](docs/RELEASE-MANUAL.md) 第 10 节第 6 条。

## 禁止

- 提交真实 API Key、管理 Token、签名下载链接
- 把用户反馈原始日志 / 联系方式写进 Issue
- 直接 push `main`（发布走 release 分支）
- 同时跑多台模拟器；重构建串行（内存有限）
- `git add -A` 提交无关改动

## AI 协作红线（Monorepo 解耦，Phase 1 起生效）

> 本节自 Phase 1 起对本仓库所有 AI 编程会话生效。违反以下任一条的改动，即使 CI 暂时放行，也必须在合并前回退。
> 依据：`docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md` §5.4、§六。

### 1. 新增文件/存储能力前，先定 Port，再写实现

- **禁止什么**：未在 `packages/contracts` 定义或复用既有 Port，就直接写文件读写、对象存储、SQLite/IDB 事务、备份/归档代码；以及在 `apps/mobile/src/presentation/**`、`src/components/**` 中直接写任何存储或文件读写代码（含 `expo-file-system` / `expo-sqlite` / `idb` 的直接调用）。
- **为什么**：表现层直接碰 IO，会把平台细节、错误语义、清理责任粘在 UI 上，使 Web / Mobile / 测试替身无法共用同一套契约。本仓库 §1.2 病灶 1（页面层穿透 `src/infrastructure/platform/native/filePortNative.js`）与病灶 4（生产入口静态导入 `createFake*Port`）就是这么长出来的。
- **正确做法**：先在 `packages/contracts`（`./files`、`./storage`、`./backup`、`./attachments`、`./migration`）确认已有 Port，能复用就复用；确需新增则先补 Port 与错误码，再在 `packages/infrastructure` 落平台实现（按环境分入口），由 `apps/mobile/platform` 或 `shell/` 做装配注入；`app/**`、`presentation/**`、`components/**` 只允许依赖 Port 类型与 use case。

### 2. `packages/contracts` 只放契约，不放实现

- **禁止什么**：把平台实现（含任何 `expo-*` / `idb` / `react*` / `@capacitor/*` / DOM / Node 内置依赖）、IO 代码（读写文件、开库、ZIP/加密编解码）、或业务用例（编排、策略、时序决策）塞进 `packages/contracts`。
- **为什么**：contracts 是零依赖的类型真源，一旦引入实现就会被上层反向依赖，退化成第二个 `shared` 垃圾桶——这正是本次解耦要消灭的形态（§5.2 `MONO-CONTRACTS-ZERO` 规则）。它一旦变脏，Web/Mobile 双端包体和测试替身就再次耦合。
- **正确做法**：contracts 只写 Port 接口、DTO、错误码枚举、Limits 常量与极少量纯函数（如 `normalizeLogicalPath`）；平台实现进 `packages/infrastructure/<环境子路径>`，业务编排进 `packages/core/<域>`，测试替身进 `packages/testing`。判断标准：写进 contracts 的文件不得出现任何 `import` 第三方包。

### 3. 门禁阈值与 allowlist 只降不升

- **禁止什么**：抬高 `scripts/check-mono-boundaries.mjs` 的 `ALLOW_MAX`、往 allowlist 增加条目、加 `// eslint-disable` / `@ts-ignore` / 改 `tsconfig` `paths` 绕过边界检查，来消除边界报错。
- **为什么**：豁免是债务的隐形记账，加一条就等于永久放弃对一处越界的拦截；AI 在限流下最容易选这条"最快变绿"的路，几次之后门禁就形同虚设（§5.2 全部规则要求 `ALLOW_MAX = 0`）。
- **正确做法**：报错说明依赖方向错了，就修正依赖方向——把实现下沉到 `packages/infrastructure`、把用例上提到 `packages/core`、把契约补进 `packages/contracts`，改走 `@jingluo/*` 包名而非相对路径。`ALLOW_MAX` 只能随债务清理而下调，任何上调须在主 PR 描述里单列并由人评审。

### 4. 涉及 schema / 归档格式 / 文件布局的改动，必须四门禁全绿再提交

- **禁止什么**：改完就提交，或只跑单个测试/单个门禁；把"本地看起来没问题"当作通过。
- **为什么**：这几类改动同时影响 Web 与 Mobile 两端持久化、备份恢复与归档兼容，任何一处漏检都会在真机升级或恢复路径上变成数据事故（§六：任一层缺证据即 BLOCKED）。
- **正确做法**：提交前依次跑通，四步全 exit 0 才算完成：

```bash
node scripts/check-mono-boundaries.mjs
node scripts/check-architecture.mjs
node scripts/check-module-boundaries.mjs
pnpm test
```

  涉及归档格式或恢复路径时，再补 `pnpm run test:contracts && pnpm run test:backup && pnpm run test:recovery`；报告里贴真实退出码与输出摘要，不得编造结果。

## Phase 5 收口状态

> 本节是「Monorepo 解耦进度」的**唯一现状口径**。方案原文在
> `docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md`；这里的数字与「还在根 `src` 的东西」
> 是实测结果，不是计划。做下一轮切片前先读这一节，别按计划文档想象现状。

### 已完成：生产入口去 Fake + 平台库隔离复核 + 文档收口

- `apps/mobile/app/_layout.tsx` 不再静态 import 任何 `createFake*Port()`（此前 5 个替身被当成
  **生产默认实现**，是方案 §1.2 病灶 4 的最后残留）。平台端口现在只有两种来源：
  真实现（`lifecycle` → RN `AppState`）与「明确不可用」（其余四个自报 `blocked/not-implemented`、
  方法抛 `CapabilityError`，**绝不返回假成功**）。装配点：
  `apps/mobile/src/shell/adapters/productionPorts.ts`。
- 替身文件**没有删**：`tests/fixtures/platform-fakes/` 现存 **7 个** `*PortFake.ts` ＋ 历史混合桶
  `index.ts`（实测 `ls tests/fixtures/platform-fakes/*PortFake.ts | wc -l` = 7），
  `tests/unit/w8-16-platform-adapters-contract.test.mjs` 引用其中 6 个；生产入口只是不再引用 ——
  删/搬进 `packages/testing` 属 Phase 6。
- 机械保证：`tests/unit/p5b-prod-no-fake.test.mjs` 7 条用例守「生产代码不 import 替身 /
  unavailable 端口不返回成功 / lifecycle 是真实现 / 三份包 README 五个必填小节 /
  `packages/*/package.json` 的 `exports` 不含 `"./*"`」。其中第一条补的是门禁盲区：
  `MONO-NO-FAKE-IN-PROD` 对**相对**说明符会先走 `MONO-CROSS-PKG-REL` 分支 `continue`，实测 0 命中，
  而当时 `_layout.tsx` 引用了 5 个 Fake —— **门禁没红不等于没问题**。

### 已迁入包的能力

| 包 | 能力 | 入口 |
|---|---|---|
| `@jingluo/contracts`（零依赖） | 文件 / 安全存储 / 存储事务 / 迁移 / 附件 / 上限 六组端口与 DTO | `files`、`security`、`storage`、`migration`、`attachments`、`limits` |
| `@jingluo/core` | 附件域（F08）、数据保护（F15）、归档文档语义（F09） | `assets`、`data-protection`、`history` |
| `@jingluo/infrastructure` | 文件系统（web/idb/native/内容寻址/外部导入）、解析器、迁移、SQLite 接口与内存驱动、外发队列、备份包与加密、归档编解码 | 12 个子路径，见该包 README |
| `@jingluo/testing` | 文件与安全存储的测试替身（**唯一**允许放替身处） | `fakes/file-port`、`fakes/secure-store` |
| `@jingluo/ui-native` / `@jingluo/design-tokens` | 表现层共用主题与组件 | 不在本切片范围 |

### 仍在根 `src` 的（带原因，别当成漏迁）

| 还在根 `src` 的东西 | 为什么还在 |
|---|---|
| 12 个业务域：`src/features/{announcements,attachments,chat,data-protection,feedback,history,memory,messages,models,sessions,settings,updates}`（原表里的 accounts / purchases / wallet 已迁出根 `src`，现落在 `packages/account` 与 `packages/billing` 的 `purchases` / `wallet` 子路径） | Expo Web（`apps/mobile` 的导出产物）与 `apps/mobile` 原生端**共用**这批代码，搬进包要两端同时换 import 与 paths；Phase 5 只做「入口去 Fake + 隔离复核 + 文档」，整域搬家需单独切片（Phase 6） |
| 平台端口契约与 Web 实现：`apps/mobile/src/infrastructure/platform/*Port.ts`（lifecycle / clipboardAudio / checkout / deviceIdentity / appUpdate / dataProtection）与 `native/` 原生适配器 | 已从已删除的根 `src/infrastructure/platform/` 搬入 apps/mobile（宿主适配器，保持原子结构）；对根 `src/services/{net,api,invite,chat}` 的相对 import 仍是 apps→src 边，待这些服务下沉后再清 |
| `expo-sqlite` 真驱动 `packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts`、`expo-secure-store` 适配 `apps/mobile/src/infrastructure/platform/native/secureStoreNative.ts`（模块经 `@jingluo/infrastructure/security/native` 的 `expoSecureStoreModule` 取得，自己不 import 平台库） | 门禁 `PLATFORM_ISOLATION` 已为包内路径（`.../storage/sqlite/expoSqliteDriver.ts`、`.../security/native.ts`）留好位置，但搬家要连带把 `apps/mobile/app/_layout.tsx` 的相对 import 换成包名 → Phase 6 |
| ~~平台库直连 2 处~~ → **已归零**：`useDataManagement.ts` 现在 import `@jingluo/infrastructure/filesystem/native`（不碰 `expo-file-system`），`expoSecureStoreKv.ts` 只剩一行转发壳（`../../shell/adapters/expoSecureStoreKv.js`） | `MONO-PLATFORM-ISOLATION` 实测 **0/0**（见下「债务余额」）。原登记的 2 笔已在提层切片里收进 `packages/infrastructure`，不是「放着没动」 |
| 七个 `*PortFake.ts`（`tests/fixtures/platform-fakes/`，含历史混合桶 `index.ts`） | 仅测试引用；生产目录不含 Fake。搬进 `packages/testing` 后删除 → Phase 6。**原登记的两个过渡门面 `src/services/platform/*Fake.ts` 已随老 Web 壳删除**（030b9149），`src/services/platform/` 下现在只剩真实现（`filePortIdb` / `filePortWeb` / `secureCredential` / `secureStore*Selection`）与 `secureStoreWeb` |

### 债务余额（`node scripts/check-mono-boundaries.mjs`，2026-12-03 本机实测）

```
check-mono-boundaries：扫描 807 个文件，包分布 {"packages/account":17,"packages/app-config":7,
"packages/billing":22,"packages/build-config":2,"packages/contracts":14,"packages/core":122,
"packages/design-tokens":6,"packages/infrastructure":192,"packages/testing":8,
"packages/ui-native":72,"apps/mobile":345}
债务上限超标：MONO-CROSS-PKG-REL 实际 246 > 基线 236
✗ 10 处新增/超标违规（棘轮：既有债务只减不增；新增越界请改代码，不要加豁免）
exit 1
```

- **这段是当前真实状态，不是「已归零」**：`DEBT_BASELINE` 里 `MONO-CROSS-PKG-REL` 是 **236**，
  实测 **246**，超基线 10 笔，门禁当场红。这 10 笔全部来自并发在飞的 `apps/mobile/src/shell/*`
  改动（`providers.tsx` 1 / `sessionsScreenWiring.ts` 2 / `startupRecovery.ts` 1 /
  `updateGateRuntime.ts` 6），与 Phase 5 收口切片无关；**不要用加基线的方式消红**（红线 3），
  那两个泳道落地后这 10 笔应当归零或改走包名，届时把这里和 `DEBT_BASELINE` 一起同步。
- 文件数从上一版的 804 涨到 **807**（`apps/mobile` 342 → 345），其余包计数未变。
- `MONO-PLATFORM-ISOLATION` 实测 **0/0**（`DEBT_BASELINE` 同样是 0；原 2 笔已收进
  `packages/infrastructure`，见上表）。
- `MONO-NO-FAKE-IN-PROD` 0（但存在上文的相对说明符盲区，故补了 `p5b` 用例）。

### 四条 AI 红线（重申，正文见上一节 `## AI 协作红线`）

1. **新增文件/存储能力前，先定 Port，再写实现**；表现层与 `app/**` 不许直接碰
   `expo-file-system` / `expo-sqlite` / `idb`。要接平台能力，改的是
   `apps/mobile/src/shell/adapters/productionPorts.ts` 的装配，不是页面。
2. **`packages/contracts` 只放契约**：写进本包的文件里不得出现任何第三方 `import`。
3. **门禁阈值与 allowlist 只降不升**：`ALLOW_MAX`、`DEBT_BASELINE`、`// eslint-disable`、
   `@ts-ignore`、改 `paths` 都不是消红手段；红就是依赖方向错了。
4. **涉及 schema / 归档格式 / 文件布局的改动，四门禁全绿再提交**：
   `check-mono-boundaries` / `check-architecture` / `check-module-boundaries` / `pnpm test`，
   报告里贴真实退出码，不得编造。

> 另有一条与本节直接相关的口径：**生产入口不许挂测试替身**。真实现或「明确不可用」二选一，
> 没有第三种「先挂个 Fake 让它跑起来」。见 `apps/mobile/src/shell/adapters/productionPorts.ts`
> 与 `packages/testing/README.md`「唯一允许放测试替身的地方」。
