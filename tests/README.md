# 测试总览（后来者请从这里开始）

这个目录原来是 27 个平铺的 `test.*.spec.mjs` 脚本，跑法只写在各自文件头的注释里，还依赖一个
`tests/node_modules` 软链（指到某台机器上一个**未提交的绝对路径**，形如 `<别人家目录>/deepseek-web/node_modules`），**别人 clone
下来一条都跑不起来**。现在按「依赖什么」分层，统一入口 `tests/run-layer.mjs`，装依赖即可跑。

```
tests/
├── unit/          1 个：纯逻辑，零浏览器，毫秒级
├── integration/  18 个：浏览器 + mock 上游（或自建静态服务），分钟级
├── regression/   11 个：按 Issue 编号的回归（纯 Node，无浏览器/无网络），合计 ~3.5s
├── e2e/           2 个：真上游 + 真 UI（要 API Key）/ 真实反馈后端
├── device/        1 个：Android 模拟器或真机（adb）
├── golden/         4 个：黄金回归——每域 1 条主路径，真 dist + stub 后端，合计 ~6s（#404）
├── fixtures/      mock 服务与样本数据（不是测试，被上面引用）；**根目录只放目录不放假夹**：
│                  按域分 `fixtures/<域>/`（domain01-02 / domain03-04 / … / domain10），
│                  外加三类跨域替身目录 chat-stubs / url-import-stubs / import-archive-stubs（#408）
├── helpers/       共享装配：单元层 dom-env.mjs（.js→.ts + 替身），集成层 runtime/env/ports，黄金层 golden.mjs
├── tools/         手工用的一次性脚本（不是测试，不参与分层执行）
├── run-layer.mjs  分层 runner（串行；本文件是唯一入口）
└── run-golden.mjs 黄金层 runner（并行；`pnpm test:golden`，与 run-layer 并列的第二个入口）
```

---

## 0. 协作隔离与小步运行（test-runtime）

- 开发各用独立 worktree/分支；先检查目录和分支不存在，再从已确认的 `origin/main` 建立。worktree 隔离文件与索引，**不隔离 CPU、内存、端口、浏览器或 pnpm store**。UI/clipboard 工作期间只跑下面的轻量 fixture，别启动全仓并发。
- 发布使用固定 commit 的独立工作树和私有产物目录，记录 commit、构建类型、构建参数、产物哈希；不要把正在开发的工作树或共享 `dist/` 当发布源。标准/内测产物分开且只读复用，路径本身不证明版本或构建类型。
- 本轮审计定位的重复编译热点：`diagnostics-contract` 原先每次强制 rspack build；`auto-title` 缺标准包时隐式 build，且输出硬编码。仅改这两套：注入 `STANDARD_DIST_DIR`（auto-title 也接受 `DIST_DIR`），contract 的 `DIST_DIR` 指内测包；缺 `index.html` 立即失败，**不自动 rebuild**。需要构建时先向协作者报告，再由产物拥有者单次构建、记录固定 commit；本轮没有构建。
- 单元层（L0）的装配只有一个入口（#366）：`tests/helpers/dom-env.mjs` —— `installTsResolve({ stubs })`（`.js→.ts` 解析 + 模块替身）、`loadTsModule('src/…')`（动态加载源码）、`setupDom()`（localStorage / document / window / rAF 的最小替身）。**新用例不要再自己抄 `registerHooks` / `asTypescript`**：仓库里 90 个文件各抄过一份，合计约 3000 行样板。样板见 `openai-adapter` / `chat-context-budget-long-session` / `import-error-copy` / `import-network-classification` / `import-unreachable-copy`。
- 单元层（L0）现在**一进程跑一批**（#366 第二批）：`tests/run-layer.mjs unit` 按「夹具家族」把相邻文件分成批次，一个进程内顺序跑完一批（149 个文件 → 33 个进程、L0 墙钟 82s → ~18s）。三条约束保证等价：① 一个文件 import 完、它的用例全部跑完，才 import 下一个（`tests/helpers/merged-entry.mjs`：不用 `node:test` 的 `run({isolation:'none'})` —— 它先把整批文件都 import 一遍，模块级装配会互相覆盖）；② 每个文件前后对 `globalThis` 做快照/还原，文件间的 `localStorage`/`document`/`__xxx` 开关不互相污染；③ 批次里一旦有红，就按**单文件进程**重跑这批里的红文件，结果以单文件为准（合并只允许「更快」，不允许改变判定）。新增用例放 `tests/unit/` 即可自动进批；**要独占进程**的（起子进程、真计时窗口、要 APP_URL/DIST_DIR 注入、自收摊脚本）登记进 `tests/run-layer.mjs` 的 `UNIT_SOLO`。车道数默认取本机核数（上限 4），`--jobs N` 或 `TEST_JOBS=N` 可覆盖；怀疑并发把某条计时用例挤红时先用 `TEST_JOBS=1` 复跑。
- 两套 suite 改用共享静态服务 helper：`listen(0)` 原子分配 loopback 端口，启动成功后才进入浏览器步骤；关闭自身 server 并等待完成。显式 `PORT` / `STANDARD_PORT` 仍支持，发布服务必须记录并独占所选端口。其他 suite 的固定端口、截图路径和生命周期尚未全面迁移。
- runner 串行，每个文件默认 180 秒 deadline；`--timeout-ms` 可显式调整，超时报 TIMEOUT 和非零退出。
  **`integration/feedback-scroll` 必带 `--timeout-ms 600000`**：它串行跑 5 个触控场景、每个场景几十次 CDP 滑动，
  实测 191~200 秒（2026-11 实测 199.8s，机器空闲），默认 180s 会**假 TIMEOUT** —— 而且报错长得像用例挂了，
  实际是超时杀掉了浏览器：`cdpSession.send: Target page, context or browser has been closed`。实时透传 stdout/stderr、记录墙钟总耗时和 JSON；无匹配（包括 `--list`）返回 1，参数错误返回 2。不自动重试：`--case` 精确指定文件，`--failed-from` 仅选择前份 JSON 的失败文件，可叠加 `--case` 缩小。
- 每个 case 使用 `mkdtemp` 并注入 `TEST_TMP_DIR` / `TMPDIR` / `TMP` / `TEMP`，完成后移除。POSIX 为自身子进程创建独立进程组，正常完成、超时与中断均只清理该组，TERM 后升级 KILL，等待管道关闭；不按名称清理其他服务。Windows 当前仅清理直接子进程，完整后代回收仍待实现；脱离进程组的 daemon 也不在此保证内。

```bash
# 无依赖、无浏览器、无 build 的基础设施回归
node --test tests/unit/test-runtime.test.mjs
node tests/run-layer.mjs unit --case test-runtime.test.mjs --json /tmp/runtime-result.json
node tests/run-layer.mjs integration --case auto-title.test.mjs --timeout-ms 180000 --json /tmp/title-result.json
node tests/run-layer.mjs integration --failed-from /tmp/title-result.json --case auto-title.test.mjs
# 在上面的 integration 命令前注入已有产物；不在测试脚本里编译
# STANDARD_DIST_DIR=/private/artifacts/COMMIT/standard
# DIST_DIR=/private/artifacts/COMMIT/internal（仅 contract 还需要此包）
```

## 1. 环境要求

| 项 | 要求 | 说明 |
| --- | --- | --- |
| Node | **22+**（实测 22.23.4） | unit 层直接 `import` 源码 `.ts`，依赖 Node 22 的 type stripping |
| pnpm | 12+（实测 12.14.0） | 仓库用 pnpm；`npm install` 也能装，但锁文件是 `pnpm-lock.yaml` |
| Chromium | `npx playwright install chromium` | integration / e2e / device(部分) 都要它 |
| 静态产物 | `pnpm build`（标准包）/ `pnpm build:internal`（内测包） | 见下面第 3 节的表格，不同用例要的产物不同 |
| Android 模拟器 | 只有 `device/` 需要 | 需要 `adb`、一个已启动的 AVD；`adb` / APK 由脚本自己按下面的顺序探测，探测不到就 `SKIP(env)` |
| 真 key | 只有 `e2e/` 需要 | `E2E_API_KEY` **只走环境变量**，绝不写进文件 |

## 2. 一次性安装

```bash
cd /root/deepseek-app
pnpm install                      # 会装上 playwright 1.64.1（根 package.json 的 devDependencies）
npx playwright install chromium   # 下载浏览器（~150MB，只需一次）
```

> 历史坑：以前 `tests/node_modules` 是指向本机路径的软链，`pnpm install` 也会跳过它。
> **软链已删除**，依赖统一由根 `package.json` 管；如果你在哪里又看到这个软链，直接删掉，别再建。

## 3. 各层怎么跑

```bash
npm test                # = node tests/run-layer.mjs unit
npm run test:regression # = node tests/run-layer.mjs regression（#368 接入；CI 接线留 #365）
npm run test:integration
npm run test:e2e
npm run test:device
npm run test:golden     # = node tests/run-golden.mjs（黄金回归：每域 1 条主路径，≤5 分钟，#404）
npm run test:all        # unit → regression → integration
node tests/run-layer.mjs server   # = deploy/dl-release/test 那 37 条（#415 新增的层，见下）
pnpm run test:dl-release          # 同上，直接 node --test（CI 用的就是这条）
```

> `regression/` 这一层在 #368 之前是**死的**：既不在 `run-layer` 的 `LAYERS` 里，CI 也不引用，
> 于是 `issue-135` 长期 import 已删除的 `startCheckout`、`issue-38`/`issue-79` 各自静默失效都没人发现。
> 现在它进了 `LAYERS`（`node tests/run-layer.mjs regression` 可跑，11 个文件 ~3.5s），
> CI 的自动触发点仍然留给 #365。
>
> `server/`（#415）是**唯一一层没有 `tests/server/` 目录**的层：`LAYER_DIRS.server` 指向
> `deploy/dl-release/test/`（变体解析 / APK debuggable / 服务端 buildType / 上传契约矩阵 / 版本端点，37 条）。
> 不搬家的原因是用例与被测实现同目录（`../apk-manifest.mjs`、同目录 `xmltree-fixtures/`、真 server 进程），
> 布局门禁为此开了一条带理由的白名单条目（`scripts/check-test-layout.mjs` 的 `EXTRA_TEST_DIRS`），
> 但白名单**不免检**：目录照样被扫，枚举不到的照判孤儿。完整取舍见 `docs/TESTING-POLICY.md` 第 12 节。

`run-layer.mjs` 的用法：

```bash
node tests/run-layer.mjs <unit|integration|regression|server|e2e|device|all>
node tests/run-layer.mjs integration --only motion   # 只跑文件名含 motion 的
node tests/run-layer.mjs integration --list          # 只列出要跑哪些
node tests/run-layer.mjs integration --bail          # 第一个失败就停
```

它在仓库根目录用子进程逐个执行用例（历史用例都是「自执行 + `process.exit()`」，同进程 `import()`
会被第一个 `exit` 带走），汇总 PASS/FAIL 与耗时，任一失败退出码非 0。用例如果改写成 `node:test`
风格（文件里 `import 'node:test'`），runner 会自动改用 `node --test <file>`。
`tests/integration/` 里「自己起静态服务」的用例（internal-build / motion / diagnostics /
diagnostics-contract / auto-title）**不吃外部 `APP_URL`**，runner 会把 `APP_URL` 清空；其中 auto-title / diagnostics-contract 已使用随机临时端口，其余仍沿用历史默认端口。

| 层 | 命令 | 预计耗时 | 前置条件 |
| --- | --- | --- | --- |
| unit | `npm test` | < 5s | 无（不启浏览器，不需要产物） |
| golden | `npm run test:golden` | ~6s（4 条并行，预算 5 分钟） | 标准产物 `pnpm build` + chromium；**缺产物直接红**（不像 L1 会 SKIP(env)），说明见 `tests/golden/README.md` |
| server | `node tests/run-layer.mjs server`（= `pnpm run test:dl-release`） | ~7s（5 个文件 / 37 条） | 无（纯 Node，不启浏览器、不读产物、不要 aapt2 —— 假 aapt2 只回放文本） |
| integration | `npm run test:integration` | 8~15 分钟（18 个文件） | `npx playwright install chromium`；**标准构建**（`pnpm build` 后把 `dist/` 挂在 `APP_URL`，默认 `http://127.0.0.1:5181`）；内测类用例还要一份**内测构建**在 `dist/`（或 `DIST_DIR` 指定） |
| e2e | `npm run test:e2e` | 1~2 分钟 | `E2E_API_KEY`、真上游可达、`dist/` 已部署在 `E2E_APP_URL`；`diagnostics-upload` 还要能访问反馈后端 |
| device | `npm run test:device` | 3~8 分钟 | 已启动的 AVD（`-memory 1280`）+ `adb` + 一份已构建的 debug APK（三者都由脚本自己探测，见下面第 3 节末的设备探测顺序） |

### 单个文件单独跑（调试时最常用）

每个文件都能单独执行，cwd 必须是**仓库根目录**：

```bash
node tests/unit/openai-adapter.test.mjs
APP_URL=http://127.0.0.1:5181 node tests/integration/request-body.test.mjs
pnpm build:internal && DIST_DIR=$PWD/dist PORT=5291 node tests/integration/internal-build.test.mjs
E2E_API_KEY=sk-xxx node tests/e2e/real-upstream.test.mjs
```

### 各文件的前置条件（重要，别一视同仁）

| 文件 | 需要什么 |
| --- | --- |
| `integration/paths` `provider-anthropic` `caps` `request-body` `upstream-html` `probe-auth` `probe-nokey` `probe-auth-protocols` `legacy-config` `url-import-web` `url-import-native` `mode-switch` `full-acceptance` | 一份**标准构建**挂在 `APP_URL`（默认 5181）；语音相关用例要求 `127.0.0.1` 这类安全上下文 |
| `integration/internal-build` `motion` `diagnostics` | 一份**内测构建**（`pnpm build:internal`）在 `dist/`；`internal-build` 还要 `ip addr add 140.210.13.146/32 dev lo` |
| `integration/auto-title` `diagnostics-contract` | 预构建标准包 `STANDARD_DIST_DIR`（默认 dist-standard）；contract 另需内测包 `DIST_DIR`。只读复用、不隐式构建；自建服务默认随机 loopback 端口 |
| `integration/feedback-scroll` | 一份**独立构建**在 `dist-scroll/`（`DIST_OUT=dist-scroll NODE_ENV=production npx rspack build -c rspack.config.ts`）；脚本自己 `--directory dist-scroll` 起 5418 静态服务。先构建再跑，产物要和 `dist/` 的 `main.<hash>.js` 一致；**运行必须 `--timeout-ms 600000`**（实跑约 200s） |
| `integration/mode-switch-plain` | 两份产物：`PLAIN_URL`（当前标准构建）/ `BASELINE_URL`（改动前 baseline），默认 5191 / 5192 |
| `e2e/real-upstream` | `E2E_API_KEY` + 真上游；**跑之前确认上游 IP 没被绑在 lo 上**（`ip addr del 140.210.13.146/32 dev lo`） |
| `e2e/diagnostics-upload` | 真实反馈后端可达（会真的提交一条反馈） |
| `device/url-import-device` | AVD + `adb` + 已构建的 debug APK；脚本自己起 5227 提供 20MB 导入包（要 `python3`/`python`） |
| `device/emu-smoke` | 独立 AVD（`AVD_PORT`，默认 5570，**不许同时开两台**）+ **必须显式给 `APK`**（缺了退出码 2，不做任何设备操作） |

**设备层的前置探测顺序（`url-import-device.test.mjs` 自己走，不用手工配）**

- `adb`：`ADB` → `ANDROID_HOME` / `ANDROID_SDK_ROOT` 下的 `platform-tools/adb(.exe)` → 常见安装位
  （`D:/android-sdk`、`%LOCALAPPDATA%\Android\Sdk`、`~/Android/Sdk`、`/opt/android-sdk`、`/root/android-sdk`）→ `PATH`。
- APK：`APK` → **本工作树**的 `android/app/build/outputs/apk/debug/app-debug.apk` → **主仓库**同名路径。
- 归档目录用 `node:os` 的 `tmpdir()`（不再写死 `/tmp`；可用 `ARCHIVE_DIR` 覆盖）。
- **探测不到一律 `SKIP(env)`（退出码 77）并在 stdout 打 `SKIP(env) <原因>`**，不会抛错、也不会记成 FAIL：
  显式给的 `ADB`/`APK` 指向不存在的路径同样按 77 处理（不静默回退到别的 adb）。
- 多台设备时用 `ANDROID_SERIAL` 指定；`emulator-5554` 视为共用实例，默认拒绝，确需使用设 `ALLOW_SHARED_EMU=1`。
- Windows 上 `tests/README.md` 里的 `cd /root/deepseek-app` 这类历史命令只适用于 Linux 容器，本机按实际仓库路径跑。

## 4. 哪些不用跑

- **`device/`**：需要模拟器，CI 和日常开发都不跑，只在改动「从链接导入 / CapacitorHttp」时手动跑。缺 adb / 缺 APK / 没接设备时用例自己 `SKIP(env)`（退出码 77），**不要为了让它"跑起来"去伪造 APK 或指向别人的模拟器**；`emulator-5554` 是共用实例，默认不碰。同时只允许开一台模拟器（内存有限）。
- **`e2e/`**：要真 key、真上游、真后端，只在**发版前**跑；`diagnostics-upload` 会往真实后端写数据，别在联调时乱跑。
- **`integration/` 里的 `mode-switch-plain`、`auto-title`、`diagnostics-contract`**：要临时构建/占端口，改到相关代码时才跑。
- **`tools/`**：不是测试，是人工排障脚本（例如 `diagnostics-blind-export.mjs` 导出真实反馈 body）。
- CI 只需要：`pnpm install && npx playwright install chromium && npm run test`（再可选 `npm run test:integration`，前提是 CI 里有构建产物）。

## 5. 写新测试的约定

1. **放哪层**：纯函数/协议翻译 → `unit/`；要浏览器或 HTTP mock → `integration/`；要真上游/真后端 → `e2e/`；要模拟器/真机 → `device/`。
2. **命名**：`<被测对象>.test.mjs`，不用 `.spec`。
3. **必须能单独跑**：cwd 一律假设仓库根；跨文件的公共逻辑放 `helpers/`，样本/ mock 放 `fixtures/`，**不要**用相对路径跨层硬拼。
4. **文件头模板**（新文件请照抄，第一行就是 runner 用的层标记）：

```js
// [layer: integration | 依赖: playwright + chromium + 5181 标准构建 | 耗时: ~40s]
// 被测对象：设置页「测试」按钮发出的探测请求
// 前置：APP_URL 上的标准构建；上游用 page.route 打桩，不连外网
// 断言：……
```

5. **单文件不超过 500 行**。超了就拆文件（按场景拆），不要学 `integration/full-acceptance.test.mjs`。
6. **自己起服务就自己收拾**：`spawn` 出来的静态服务/mock 务必在 `finally` 里 kill，端口用 `process.env.PORT || 默认值` 便于并发。
7. **不要引入 jest/vitest/mocha**：`unit` 层用自建 `ok()` 或 `node:test` 都行，runner 两种都支持。
8. **门禁的负向对照放 `unit/`，不要新开目录**：`tests/gates/` 只放必错输入（fixture）与四拍骨架
   （`tests/gates/lib/gate-negative-harness.mjs`），用例本体是 `unit/gate-negative-controls.test.mjs`。
   新开 `tests/gates/*.test.mjs` 会被 `check:test-layout` 判红（只允许五个层级目录 + 一条
   `EXTRA_TEST_DIRS` 白名单），而且 `run-layer` 枚举不到 = 写了没人跑。规矩正文见 `docs/TESTING-POLICY.md` 第 9 / 12 节。

## 6. 常见坑

1. **别再建 `tests/node_modules` 软链**。它曾指向某台机器的绝对路径（`<别人家目录>/deepseek-web/node_modules`），别人那边根本不存在，导致「本机能跑、clone 下来全挂」。依赖统一从根 `package.json` 装。
2. **真上游测试要 `E2E_API_KEY`**，只走环境变量：`E2E_API_KEY=sk-xxx npm run test:e2e`。没有这个变量脚本会直接告诉你缺什么。
3. **模拟器要 `-memory 1280`**：`-memory 2048` 会把这台 4G slice 打满后卡死。
4. **断网测试用 `ip link set eth0 down`**：`svc wifi disable` 在 AVD 上无效（模拟器没有 wifi service 状态）。
5. **内测包和标准包别混**：内测包 `pnpm build:internal`（上游/模型/服务类型钉死，设置页只剩 API Key），标准包 `pnpm build`（可自填地址）。内测类用例必须配内测包，标准类用例必须配标准包，否则断言会从「UI 没入口」开始一路失败。
6. **上游 IP 绑回环是个开关**：跑 `internal-build` 前要 `ip addr add 140.210.13.146/32 dev lo`，跑 `e2e/real-upstream` 前要 `ip addr del 140.210.13.146/32 dev lo`（脚本会自检并给提示）。
7. **`dist-standard/` 是测试副产物**：`auto-title` / `diagnostics-contract` 会自己 `DIST_OUT=dist-standard` 构建，已 gitignore；别把它当部署产物。
8. **`feedback-scroll` 的 180s 默认超时会伪装成用例失败**：这条用例单次约 191~200s，`node tests/run-layer.mjs integration --case tests/integration/feedback-scroll.test.mjs --timeout-ms 600000`；直接 `node tests/integration/feedback-scroll.test.mjs` 不受 runner deadline 限制但同样要 ~200s。另外它读的是 `dist-scroll/`（不是 `dist/`），忘了建就会连不上 5418 或跑到旧产物。
9. **端口冲突会伪装成断言失败**：静态服务端口被占时脚本可能连到旧服务。跑之前 `ss -ltnp | grep 5181` 看一眼。

## 7. 发版前必须跑哪几条

```bash
pnpm install && npx playwright install chromium   # 一次性
pnpm build:internal && npm run test:integration -- --only internal-build
npm test                                          # unit
pnpm build                                        # 标准包
npm run test:all                                  # unit + integration
E2E_API_KEY=sk-xxx npm run test:e2e               # 真上游握手（发版前必跑）
```

清单（按顺序勾）：

- [ ] `npm test`（unit）通过
- [ ] `npm run test:integration` 通过（含 internal-build / motion / diagnostics）
- [ ] `E2E_API_KEY=sk-xxx npm run test:e2e` 通过（真 key + 真 UI + 真上游）
- [ ] 改动涉及「从链接导入」时：`npm run test:device` 通过
- [ ] 产物用的是发版对应的那一种（标准包 / 内测包），没有拿错 `dist/`

## 8. 旧名字对照表（供老文档、老 CHANGELOG 参照）

| 以前 | 现在 |
| --- | --- |
| `tests/test.openai-adapter.spec.mjs` | `tests/unit/openai-adapter.test.mjs` |
| `tests/test.paths-deepseek.spec.mjs` | `tests/integration/paths.test.mjs` |
| `tests/test.provider-anthropic.spec.mjs` | `tests/integration/provider-anthropic.test.mjs` |
| `tests/test.caps-anthropic.spec.mjs` | `tests/integration/caps.test.mjs` |
| `tests/test.request-body.spec.mjs` | `tests/integration/request-body.test.mjs` |
| `tests/test.upstream-html.spec.mjs` | `tests/integration/upstream-html.test.mjs` |
| `tests/test.probe-auth.spec.mjs` / `test.probe-nokey.spec.mjs` | `tests/integration/probe-auth.test.mjs` / `probe-nokey.test.mjs` |
| `tests/test.legacy-config.spec.mjs` | `tests/integration/legacy-config.test.mjs` |
| `tests/test.internal-build.spec.mjs` | `tests/integration/internal-build.test.mjs` |
| `tests/test.motion.spec.mjs` | `tests/integration/motion.test.mjs` |
| `tests/test.auto-title.spec.mjs` | `tests/integration/auto-title.test.mjs` |
| `tests/mode-switch-acceptance.mjs` | `tests/integration/mode-switch.test.mjs` |
| `tests/mode-switch-plain-regression.mjs` | `tests/integration/mode-switch-plain.test.mjs` |
| `tests/test.url-import-web.spec.mjs` / `-native` / `-device` | `tests/integration/url-import-web.test.mjs` / `url-import-native.test.mjs` / `tests/device/url-import-device.test.mjs` |
| `tests/test.diagnostics.spec.mjs` | `tests/integration/diagnostics.test.mjs` |
| `tests/test.diagnostics-contract.spec.mjs` | `tests/integration/diagnostics-contract.test.mjs` |
| `tests/test.diagnostics-e2e.spec.mjs` | `tests/e2e/diagnostics-upload.test.mjs` |
| `tests/e2e-real-upstream.spec.mjs` | `tests/e2e/real-upstream.test.mjs` |
| `tests/run-acceptance.mjs`（36KB 巨型套件） | `tests/integration/full-acceptance.test.mjs` |
| `tests/helpers.mjs` / `archive-fixture.mjs` / `mock-anthropic.mjs` | `tests/helpers/helpers.mjs` / `tests/fixtures/domain05/archive-fixture.mjs` / `tests/fixtures/domain03-04/mock-anthropic.mjs` |
| `tests/package.json`（自带 playwright 依赖） | 删除，依赖统一由根 `package.json` 提供 |

---

## 9. 单命令入口（Issue #409）

日常不用记分层细节，记四条：

| 命令 | 声明预算 | 跑什么 |
| --- | --- | --- |
| `pnpm test:fast` | ≤60s（超出 exit 1） | `tsc` + L0 快速子集 + 黄金套件 4 条主路径 |
| `pnpm test:affected -- <改动路径...>` | 秒级~1min | 按 `tests/domain-map.json`（10 个域）挑 unit + regression + golden 并执行；`--with-integration` 才跑集成层 |
| `pnpm test:full` | 分钟~20 分钟 | unit 全量 + regression + golden + integration（集成层 `--baseline`） |
| `pnpm test:report` | < 2s | 生成 `docs/testing/report.md` 看板（`--measure` 重测 unit/regression/golden/gates） |

本目录里跟着它们的三份数据文件（都是被脚本读的，不是手写文档）：

| 文件 | 是什么 |
| --- | --- |
| `tests/domain-map.json` | 改动路径 glob → 用例文件 glob，10 个域（对齐 `docs/testing/coverage/domain-*.md`） |
| `tests/fast-subset.json` | `test:fast` 排除的 20 个最慢单元文件 + 逐条理由（它们仍在 `pnpm test` / `test:full` 里跑） |
| `tests/timing-baseline.json` | 各层上次实测耗时/用例数（只由 `test:report --measure` 写，供看板引用） |
| `tests/test-layout-baseline.json` | 布局门禁的存量豁免清单（**只减不增**，#408 后已清空：命名 / 孤儿 / 落位 / fixture 散放全 0） |
| `tests/test-duplication-baseline.json` | 逐字重复门禁的存量豁免清单（21 组，#408 起从 32 组降下来；新组不许进，抽掉一组删一条） |
| `tests/test-duplication-whitelist.json` | 允许长期存在的跨层重复（必须写 reason），R1 组 / R2 topic / R3 title 三种键 |

使用场景与判红口径见 `docs/TESTING-POLICY.md` 第 10 节。
