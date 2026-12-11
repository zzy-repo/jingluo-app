# 构建模块化（Issue #7）

七个环节各自成模块，**可单独跑、可单独验证、可替换**。旧脚本 `build-apk.sh` 保持原样，作为等价基线：
新体系只是把它那四步拆开、补上它没做的校验，不改生产发布语义。

「可替换」按三个层次成立，缺一层就不算：

1. **函数签名级**：任何模块都能被 `import` 后 `await module.run(ctx)`，也能 `node scripts/build/<name>.mjs` 直跑（同一个 `run`）。
2. **数据契约级**（本文档第 3 节）：上游的产物/结论经工作目录里的 JSON 交给下游，下游**不许自己重探**。
   所以换掉 `package` 的实现（替身模块产出 `/tmp/fake.apk`）后，`verify` 会去验那个文件，而不是回头啃默认路径上的旧包。
3. **判据级**：每个环境/产物判据都有独立失败码（第 2.4 节），失败时能定位到「哪个环节、哪条判据」。

## 1. 目录结构

```
scripts/build/
├── index.mjs        编排器：--step 单跑 / --from 续跑 / --all 串跑 / --dry-run 只打印计划
├── install.mjs      1/7 依赖安装：根工作区（root）与 RN 侧（rn）两种上下文
├── env-init.mjs     2/7 环境预检（只读）：JDK / SDK / platforms / build-tools / NDK / Gradle / 磁盘 → JSON
├── compile.mjs      3/7 代码编译：legacy 跑 rspack → dist/；rn 跑 expo export:embed → JS bundle
├── prebuild.mjs     4/7 原生工程生成/同步：legacy 跑 cap sync android；rn 跑 expo prebuild
├── sign.mjs         5/7 签名材料与证书指纹校验（只读、不打印口令）
├── package.mjs      6/7 打包：gradle assembleRelease / assembleDebug
├── verify.mjs       7/7 产物校验：applicationId / versionName / versionCode / debuggable / 签名 / 体积
└── lib/
    ├── exec.mjs     所有外部命令的唯一出口（Windows 下 .bat 自动走 cmd /d /s /c）
    ├── errors.mjs   BuildError + 失败码表（也是本文档第 2.4 节的来源）
    ├── paths.mjs    仓库路径 + 真源读取器（package.json / appIdentity）+ 交接文件（handoff）
    ├── env.mjs      JAVA_HOME / ANDROID_HOME / build-tools / Gradle 解析与只读探测
    └── cli.mjs      参数解析、ctx 构造、开关 schema、CLI 出口（七个模块共用的壳）
```

构建工作目录：`$TMP/jingluo-build/<worktree-id>/`（ASCII 路径；`--work-dir` 改目录，`JINGLUO_BUILD_STATE_DIR` 可直接钉死整条路径）。

**按 worktree 分子目录**：`<worktree-id>` = `slug(basename(git rev-parse --show-toplevel)) + '-' + sha256(--absolute-git-dir)[:8]`，实测如 `jingluo-env-8b227936`、`jingluo-build-29c60d22`。刻意不用 `--git-common-dir`——它在所有 worktree 里同值，拿它做 hash 等于没兜底。多 worktree 并发跑构建时各写各的子目录，不会互相覆盖。

四个交接 JSON + 一份运行报告：

| 文件 | 谁写 | 谁读 | 内容 |
| --- | --- | --- | --- |
| `env.json` | env-init | package / verify（build-tools 档位） | JDK / SDK / build-tools 档位与来源 / Gradle / 磁盘 / 检查项 |
| `compile.json` | compile | 审计（人 / CI 比对两次编译） | `outputDir` / `artifact` / `bytes` / `sha256` / `files[]` 文件清单 |
| `sign.json` | sign | package（打包前核对证书一致性） | 用哪把 keystore、别名、证书 SHA-256、`matched`（与真源是否一致） |
| `package.json` | package | verify（**APK 产物真源**） | **`apk` 绝对路径** + 体积 / task / build-tools 来源 / signContext |
| `run.json` | index | 事后复盘 | 七步各自 `ok` / `artifacts` / `meta` / 耗时 |

## 2. 模块契约

### 2.1 `run(ctx)` 与返回值

```js
export async function run(ctx) → { ok, artifacts: string[], meta: object }
export function describe(ctx)   → { title: string, commands: string[], artifacts: string[] }
```

`ok` 有两种取值，语义不同，**不要混**：

| 返回 | 含义 | 编排器行为 | 产物 |
| --- | --- | --- | --- |
| `{ ok: true, artifacts, meta }` | 做完了，产物可信 | 记 ok，继续下一步 | 在 `artifacts` 里 |
| `{ ok: false, code, message, artifacts, meta }` | **跑完了但判据没过**（如 verify 的 APK 是真包但版本号不对） | 记 fail、打印 `code`、停链、退出码 1 | **仍然返回** —— 失败证据要能被人拿到 |
| `throw new BuildError(code, msg, {hint, detail, command, exitCode})` | **执行没完成**（命令非 0、材料缺失、拿不到产物） | 记 fail、打印环节名 + 码 + 原始输出末 20 行、停链、退出码 1 | 无 |

`artifacts` 是**产物真源**：下游要消费谁的产物，就只认它返回/落盘的路径，绝不自己按平台规则重猜
（`verify` 优先读 `package.json` 的 `apk` 就是这个约定）。`meta` 是给人看与被 CI grep 的诊断快照，
**不许**把口令、token 放进去（`sign` 的 `meta.secretsPrinted` 恒为 `false`）。

### 2.2 `describe(ctx)` —— 只描述，不执行

`describe(ctx)` 供编排器打印「这一步将要干什么」：`title` 一句话，`commands` 逐条（路径、命令行、判据），
`artifacts` 预期产物路径。硬约束：**只读**，不许跑外部命令、不许写文件（`--dry-run` 与 `--all` 的
计划打印都走它）。`printPlan` 用它，任何模块缺 `describe` 会让计划打印退化。

### 2.3 `ctx` 与 `ctx.flags`

| `ctx` 字段 | 含义 |
| --- | --- |
| `root` | 仓库根（绝对路径） |
| `platform` | `'legacy'`（Capacitor 壳）或 `'rn'`（Expo/RN） |
| `mode` | `'release'` / `'debug'` |
| `dryRun` | 只打印计划，不执行任何命令、不写任何文件 |
| `log` / `warn` | 逐行输出（`ctx.log(msg)` / `ctx.warn(msg)`） |
| `workDir` | 中间产物与交接 JSON 的目录（所有交接文件都按它解析，别硬编码 `$TMP`） |
| `flags` | 原始命令行开关；**schema 在 `lib/cli.mjs` 的 `GLOBAL_FLAGS` / `STEP_FLAGS`** |
| `javaHome` / `androidHome` / `buildTools` | `--java-home` / `--android-home` / `--build-tools` 的显式覆盖（也可来自 env / build.env） |

开关全表（`unknownFlags()` 以此为唯一依据；打错或不属于该步的开关会打印
`[warn] <步骤> 不认识的开关（已忽略）：--xxx`，不再静默吞掉）：

| 开关 | 谁认 | 作用 |
| --- | --- | --- |
| `--platform legacy\|rn` | 全部 | 平台 |
| `--mode release\|debug` | 全部 | 变体（决定 gradle task、APK 名、debuggable 期望） |
| `--dry-run` | 全部 | 只打印计划；缺材料时在 `meta.wouldFail` 里标出真跑会抛的码 |
| `--json` | 全部 | 机器可读输出（单步打全量 payload，编排器打 records） |
| `--quiet` | 全部 | 关掉 `ctx.log`（错误与 warn 照旧输出到 stderr） |
| `--help` | 全部 | 用法 + 该步认的全部开关 |
| `--work-dir <dir>` | 全部 | 交接 JSON 与中间产物目录（默认 `$TMP/jingluo-build/<worktree-id>`，按 worktree 隔离） |
| `--java-home <dir>` | 全部 | 覆盖 JAVA_HOME 解析 |
| `--android-home <dir>` | 全部 | 覆盖 ANDROID_HOME 解析 |
| `--build-tools <ver>` | 全部 | 显式钉住 build-tools 档位（优先级最高） |
| `--step <name>` / `--from <name>` / `--all` / `--list` | index | 跑哪几步 |
| `--scope root\|rn` | install | 装哪份依赖 |
| `--isolated` | install | RN 侧按独立仓库装（`--ignore-workspace`） |
| `--strict` | env-init | build-tools 未钉住由警告转致命 |
| `--clean` | prebuild / package | 先删原生工程 / 先 `gradle clean` |
| `--arch <a,b>` | package（rn） | `reactNativeArchitectures` |
| `--apk <path>` | verify | 显式指定要校验的 APK（优先级最高） |
| `--max-size-mb <N>` | verify | 体积上限（超过判 `E_VERIFY_SIZE_LIMIT`） |

### 2.4 `BuildError.code` 码表

前一段永远是环节名（`E_ENV_*` / `E_SIGN_*` / `E_VERIFY_*` …），后一段是**具体哪条判据**没过。
码表是 `lib/errors.mjs` 的 `FAILURE_CODES`，两边必须同步。

| 码 | 含义 / 修法 |
| --- | --- |
| `E_BAD_ARGS` / `E_UNKNOWN_STEP` | 参数或步骤名不对 |
| `E_EXEC_FAILED` | 外部命令非 0 退出（通用兜底：看 detail 末 20 行） |
| `E_UNEXPECTED` | 未预期异常（打印栈） |
| `E_INSTALL_PNPM_MISSING` | 找不到 corepack 的 pnpm.js |
| `E_INSTALL_FAILED` / `E_INSTALL_NODE_MODULES_MISSING` | 装依赖失败 / 装完仍无 node_modules |
| `E_ENV_JDK_MISSING` / `E_ENV_JDK_TOO_OLD` | 找不到 JDK / 主版本 < 21 |
| `E_ENV_SDK_MISSING` | ANDROID_HOME 不存在 |
| `E_ENV_BUILD_TOOLS_MISSING` | BUILD_TOOLS_VERSION 指向的档位不存在 |
| `E_ENV_BUILD_TOOLS_UNPINNED` | 未钉住档位（默认警告，`--strict` 下致命） |
| `E_ENV_DISK_LOW` | 磁盘剩余空间不足 |
| `E_NINJA_TOO_OLD` | **AGP 硬编码的 ninja < 1.13**（1.10.2 无条件拒绝 >260 字符路径）→ 备份后用 1.13.2 覆盖 `$ANDROID_HOME/cmake/<ver>/bin/ninja.exe`；env-init 判、package 在调 gradle **之前**拦（见第 8 节） |
| `E_LONG_PATHS_DISABLED` | `LongPathsEnabled=0`：新版 ninja 也照样失败 → `reg add ... /v LongPathsEnabled /t REG_DWORD /d 1 /f`（第 8 节） |
| `E_COMPILE_FAILED` / `E_COMPILE_OUTPUT_MISSING` | 编译失败 / 产物不存在 |
| `E_PREBUILD_FAILED` / `E_PREBUILD_OUTPUT_MISSING` | 原生工程生成失败 / 关键文件缺失 |
| `E_SIGN_PROPS_MISSING` / `E_SIGN_KEYS_INCOMPLETE` | 缺 keystore.properties / 缺键 |
| `E_SIGN_STORE_MISSING` / `E_SIGN_KEYTOOL_FAILED` | keystore 文件不存在 / keytool 打不开 |
| `E_SIGN_FINGERPRINT_MISMATCH` | 证书指纹 ≠ `expectedCertSha256`（sign 环节：材料层面） |
| `E_PACKAGE_FAILED` / `E_PACKAGE_ARTIFACT_MISSING` / `E_PACKAGE_WRAPPER_MISSING` | gradle 失败 / 找不到 APK / 找不到 gradlew |
| `E_PACKAGE_SIGN_CONTEXT_STALE` | `sign.json` 的结论与当前真源/平台不一致（`matched=false` 或指纹/平台对不上）→ 重跑 `--step sign` |
| `E_VERIFY_APK_MISSING` | 拿不到 APK（`--apk` / `package.json` / 默认路径都没有） |
| `E_VERIFY_AAPT2_MISSING` | build-tools 档位下没有 aapt2 |
| `E_VERIFY_AAPT2_FAILED` | **aapt2 读不出这个 APK**（不是有效 APK / 损坏 / 截断），或 badging 里没有 package 行 |
| `E_VERIFY_APKSIGNER_MISSING` | build-tools 档位下没有 `lib/apksigner.jar` |
| `E_VERIFY_APKSIGNER_FAILED` | apksigner 跑不起来（java 缺失 / jar 不可读 / 输出异常）——环境问题 |
| `E_VERIFY_SIGNATURE_INVALID` | **apksigner 验签不通过**：APK 未签名或签名损坏 —— 产物问题，重新出包 |
| `E_VERIFY_APPID_MISMATCH` / `E_VERIFY_VERSION_MISMATCH` / `E_VERIFY_VERSIONCODE_MISMATCH` | 包名 / 版本名 / 版本号与真源不一致 |
| `E_VERIFY_DEBUGGABLE` | release 产物带 `android:debuggable=true`（Issue #60） |
| `E_VERIFY_FINGERPRINT_MISMATCH` | **签名有效但证书不是已发布那把**（SHA-256 ≠ `expectedCertSha256`） |
| `E_VERIFY_SIZE_LIMIT` | APK 体积超过 `--max-size-mb` 上限 |

两个曾经一号两义、现已拆开的地方：

- `E_VERIFY_FINGERPRINT_MISMATCH` 以前同时表示「apksigner 验签失败」和「指纹≠期望」。
  现在前者是 `E_VERIFY_SIGNATURE_INVALID`（产物坏，重出包），后者仍是 `E_VERIFY_FINGERPRINT_MISMATCH`
  （产物好但证书不对，换证书会让已装用户无法覆盖升级）。
- `E_EXEC_FAILED` 在 verify 里曾吞掉 aapt2/apksigner 的语义。现在 aapt2 一律
  `E_VERIFY_AAPT2_FAILED`，apksigner 区分 `E_VERIFY_APKSIGNER_FAILED`（跑不起来）与
  `E_VERIFY_SIGNATURE_INVALID`（验签不通过）。

## 3. 跨步骤数据通道

七个模块**不共享内存状态**，跨步骤只走两样东西：**交接 JSON**（上表）与**文件系统上的产物**。
原则：**谁的结论谁负责，下游只消费不重探。**

| 结论 | 生产方 | 消费方 | 消费方式 |
| --- | --- | --- | --- |
| APK 在哪 | package → `package.json` 的 `apk` | verify | `--apk` > `package.json.apk` > `platformApkPath()` 三级回落；来源写进 `meta.apkSource` |
| 用哪把证书 / 指纹对不对 | sign → `sign.json` | package | 打包前核对：`matched=false`、`expectedCertSha256` 与当前 `appIdentity.json` 不符、平台不同 → 拒绝打包 |
| build-tools 档位 | env-init → `env.json` | package / verify | `resolveBuildTools()` 默认沿用 `env.json` 的值（`source: 'env.json'`）；只有显式钉住才能改口径 |
| 编译产物是哪一份 | compile → `compile.json` | 人 / CI 审计 | `artifact` + `sha256` + `files[]` 清单，两次编译可直接对比 |

已知边界（如实写在这，别当成已解决）：**上游没跑过时下游不阻塞**。
`sign.json` / `env.json` / `compile.json` / `package.json` 不存在时，下游退回自己的解析（并各自 warn 一句），
因为七个环节必须能单跑。也就是说「只跑 `--step verify`」永远可行，但它读到的是**上一次**上游留下的结论；
要保证结论新鲜，就跑 `--from sign`（或直接 `--all`）。

## 4. dry-run 语义：全绿 ≠ 验过

`--dry-run` 不执行命令、不写文件，所以它**不能**用退出码表达「真跑会失败」。为此每个模块在
dry-run 且缺必要材料时，往 `meta.wouldFail` 写一个「真跑时会抛的错误码」：

```bash
$ node scripts/build/sign.mjs --dry-run --json
  "meta": { ..., "propsPresent": false, "wouldFail": "E_SIGN_PROPS_MISSING" }

$ node scripts/build/index.mjs --all --dry-run
全部完成（7 步）：install:ok env-init:ok compile:ok prebuild:ok sign:ok package:ok verify:ok
! dry-run 计划里 2 步真跑会失败：
    sign → E_SIGN_PROPS_MISSING
    verify → E_VERIFY_APK_MISSING
```

编排器把 `wouldFail` 带进 `records` 与 `--json` 的 `wouldFail[]`，CI 可以直接
`--dry-run --json | jq '.wouldFail'` 判断「这份计划真跑能不能过」，而不是看一片 `ok: true`。

## 5. 怎么跑

```bash
# 只看计划（不执行任何命令）
node scripts/build/index.mjs --all --dry-run

# 七步串跑（release，legacy 壳）
node scripts/build/index.mjs --all

# 单跑某一步 / 从某一步续跑
node scripts/build/index.mjs --step sign
node scripts/build/index.mjs --from prebuild

# RN 链路（debug）
node scripts/build/index.mjs --all --platform rn --mode debug

# 单步直跑（与编排器进的是同一个 run(ctx)）
node scripts/build/env-init.mjs
node scripts/build/verify.mjs --apk android/app/build/outputs/apk/release/app-release.apk
```

`pnpm` 必须走 corepack 的那份 js；`build:mod*` 四个 npm scripts 只是上面几条的快捷方式。

## 6. 与 `build-apk.sh` 的等价性

| 旧脚本（四步） | 新体系（七步） |
| --- | --- |
| （无） | `install`：根工作区 / RN 侧装依赖 |
| （无；只有零散的版本闸门） | `env-init`：JDK/SDK/build-tools/Gradle/磁盘 预检，输出 JSON |
| 步骤 1/3 `pnpm build` → 断言 `dist/index.html` | `compile`：`老壳构建脚本`（等价 `pnpm build`）+ 同一断言，另写 `compile.json` |
| 步骤 2/3 `pnpm exec cap sync android` | `prebuild`：同一条命令，断言 `assets/public/index.html` |
| （gradle 内部签名；keystore 缺失时脚本自动生成） | `sign`：**提前**校验 keystore 四键、文件存在、证书指纹 == `expectedCertSha256`，结论写 `sign.json` |
| 步骤 3/3 `./gradlew assembleRelease` | `package`：`cmd /c gradlew.bat assembleRelease`（+ `local.properties` 的 sdk.dir 前置 + 消费 `sign.json`/`env.json`） |
| 步骤 4 `check-apk-debuggable.mjs` + `aapt2 dump badging` | `verify`：包名 / 版本名 / 版本号 / debuggable 双通道 / 签名指纹 / 体积，APK 取自 `package.json` |

差异（有意为之，不改发布语义）：

- 旧脚本在 keystore 缺失时**自动生成** debug/release keystore；新体系不生成，`sign` 直接失败并给修法
  （生成密钥材料属于一次性本机准备，不该藏在每次构建里）。
- 旧脚本用 `pnpm` / `./gradlew`；新体系用 corepack 的 pnpm.js 与 `cmd /c gradlew.bat`
  （MSYS 下 `./gradlew` 会破坏 CLASSPATH，见 `lib/exec.mjs`）。
- 新版把 build-tools 档位、证书指纹、versionCode 从「事后人肉核对」提到「构建中自动判」。

## 7. 未验证项

自测允许 `--dry-run`、纯 node 校验与本机轻量真跑，以下环节**未真跑**（结构已就绪，需要真实构建窗口）：

- `install`（真装依赖）、`prebuild`（cap sync / expo prebuild）、`package`（gradle）的真实执行路径；
- `sign` 的 keytool 指纹读取与 `matched=true` 的成功分支（本机没有 `android/keystore/keystore.properties`）；
- `verify` 的**判据失败**分支（`E_VERIFY_APPID_MISMATCH` / `E_VERIFY_DEBUGGABLE` / `E_VERIFY_SIGNATURE_INVALID` 等）
  需要真实 APK 才能反证，本机无 APK；
- `{ok:false}` 的端到端链路：`result()` 与 `runCli` / 编排器的接线已就位并有单元级检查，
  但触发它的真实反例（判据不过而命令成功）需要真包。

已真跑过的（可复现）：`compile`（legacy rspack → `dist/` + `compile.json` 156 个文件）；
`verify` 消费替身 `package.json`（`apk=/tmp/fake.apk`）时报 `E_VERIFY_AAPT2_FAILED`
（`failed opening zip: Invalid file`），不再报 `E_VERIFY_APK_MISSING`；`sign` / `package` / `verify` 的 dry-run。

## 8. Windows 长路径与 ninja 版本（机器级前置条件）

**这一节写的是一个「不进版本库」的机器级前置条件**：它不在仓库里，也无法靠改配置解决 ——
换台机器 / 重装 SDK 就得重做一次。`node scripts/build/env-init.mjs` 会自动检测，
不满足时直接判 `blocked` 并给可执行的修复命令；`package` 在调 gradle **之前**再拦一次
（`E_NINJA_TOO_OLD`），不让它拖到 4 分钟后才在 ninja 层报一句看不出根因的错。

### 8.1 症状与根因

RN 新架构（New Arch）的 codegen 必然产生 >260 字符的中间路径。构建失败时的报错是：

```
Stat(...): Filename longer than 260 characters
```

它**不是**路径配置问题，而是 **ninja 二进制内的无条件长度拒绝**：

```cpp
// ninja 1.10.2  src/disk_interface.cc —— 无条件拒绝
if (!path.empty() && path[0] != '\\' && path.size() > MAX_PATH)
    → "Stat(...): Filename longer than 260 characters"

// ninja 1.13.1+ src/disk_interface.cc —— 先探测系统开关
if (!path.empty() && !AreLongPathsEnabled() && ...)   // 探测 ntdll!RtlAreLongPathsEnabled
```

结论：**ninja 版本 ≥ 1.13 是硬门槛**。Android SDK 自带的
`$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe` 是 **1.10.2**，所以用它必然失败。

### 8.2 与 `CMAKE_OBJECT_PATH_MAX` 无关（别再试第二遍）

调 `CMAKE_OBJECT_PATH_MAX` **完全无效**：CMake 只负责**生成**路径，从不去 `stat` 那些超长路径；
真正做 `stat` 的是 ninja 进程。而且 CMake 3.22 还有 128 字符的硬下限，连"调大"都做不到。
本仓库 6 个包的 patch 里带了这个变量 —— 那是**无害的历史遗留，对这个报错毫无作用**，
别把它当成本问题的解，也别为了它去改 `patches/`。

### 8.3 为什么必须替换 SDK 里那个文件（PATH 注入无效）

AGP 把 `CMAKE_MAKE_PROGRAM` **硬编码**成 SDK 里那条绝对路径
（旧构建记录的 `CMakeCache.txt` 里可见 `CMAKE_MAKE_PROGRAM = <android-sdk>/cmake/3.22.1/bin/ninja.exe`，原值是本机 SDK 的盘符路径）。
所以：

- ❌ 往 `PATH` 前置一个新 ninja —— 无效，gradle 根本不查 PATH；
- ❌ `-DCMAKE_MAKE_PROGRAM=...` 传参 —— AGP 会用自己的值覆盖；
- ✅ **备份后用新版 ninja.exe 覆盖那个文件本身** —— 唯一有效做法。

### 8.4 修复：三步（含备份与回滚）

```bash
# 0) 先看当前版本与 AGP 会用的路径
node scripts/build/env-init.mjs          # 会打印 ninja 版本 / 路径 / status
"$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe" --version

# 1) 备份原文件（命名带旧版本号，回滚靠它）
cp "$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe" \
   "$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe.bak-1.10.2"

# 2) 下载官方 ninja 1.13.2 并覆盖（md5 = 71cd9e29f117a5d939948621a06ed5e1）
curl -L -o /tmp/ninja-win.zip \
  https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-win.zip
unzip -o /tmp/ninja-win.zip -d /tmp/ninja132
cp /tmp/ninja132/ninja.exe "$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe"

# 3) 复核：必须是 1.13.x 且 env-init 报 available
"$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe" --version
node scripts/build/env-init.mjs
```

回滚（把旧版放回去）：

```bash
cp "$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe.bak-1.10.2" \
   "$ANDROID_HOME/cmake/3.22.1/bin/ninja.exe"
```

> 本机实测：换 1.10.2 → `:app:buildCMakeRelWithDebInfo` 报 260 字符；换 1.13.2 → 同一条命令
> `BUILD SUCCESSFUL in 4m 15s`，260 报错 0 次。

### 8.5 `LongPathsEnabled` 必须为 1

新版 ninja 是**先探测**系统开关再放行，所以注册表这一项也得开（一次性、需管理员）：

```bash
reg query "HKLM\SYSTEM\CurrentControlSet\Control\FileSystem" /v LongPathsEnabled
# 期望：LongPathsEnabled    REG_DWORD    0x1

# 若为 0x0（管理员 shell 里执行，之后重开终端让新进程读到）
reg add "HKLM\SYSTEM\CurrentControlSet\Control\FileSystem" \
  /v LongPathsEnabled /t REG_DWORD /d 1 /f
```

ninja 版本够但 `LongPathsEnabled=0` 一样失败 —— 这也是 `env-init` 把它单独列一项的原因
（`E_LONG_PATHS_DISABLED`）。

### 8.6 自动化契约（谁判、谁拦、结论落在哪）

| 环节 | 行为 |
| --- | --- |
| `env-init` | 枚举 `$ANDROID_HOME/cmake/*`，按「显式 `cmakeVersion` → AGP 默认 3.22.1 → 已装最高档」选出 Gradle 会用的那个；跑 `ninja --version`；`reg query` 读 `LongPathsEnabled`。判据：`>= 1.13` 且 `LongPathsEnabled=1` → `available`，否则 `blocked`（判不出来是 `degraded`，**不默认放行**）。结论写进 `env.json`：`resolved.ninjaVersion` / `ninjaPath` / `longPathsEnabled` / `ninjaStatus`（另有一份给人看的 `ninja` 块）。`blocked` 时终端直接打印上面的修复命令。 |
| `package` | 调 gradle **之前**读 `env.json` 的 `ninjaStatus`；`!= available` → 立刻 `E_NINJA_TOO_OLD`（`detail` 里就是那份修复指引）。没有 `env.json` 时现场探测一次，所以「只跑 `--step package`」也绕不过去。dry-run 只记 `meta.wouldFail = 'E_NINJA_TOO_OLD'`（与第 4 节语义一致，不执行命令）。 |
| `.github/workflows/` | **不加步骤**：这是 Windows 本机的 SDK 文件问题，Linux runner 没有 260 限制，加了只会制造假红。 |

`env.json` 是临时交接文件（`$TMP/jingluo-build/<worktree-id>/env.json`），不提交；**这台机器的 ninja 版本
也不进版本库** —— 换机器时 `env-init` 会重新判一遍。

## 9. NUC 远端构建

Linux 构建机（NUC），用于在不动本机 Android SDK 的前提下产出 APK。

| 项 | 值 |
| --- | --- |
| SSH | `shiro@100.77.36.18:22`（Tailscale，节点名 `shiro-NUC13VYKi7`） |
| 工作区 | `~/jingluo-build/source`（源码归档快照，不是 git 工作区） |
| 工具链 | `$HOME/jingluo-build/{jdk-21,sdk,gradle-9.4.1,gradle-home,node-v24.11.1-linux-x64}` |
| 构建脚本 | `../output/rebuild-shiro.sh`（prebuild + `build-incremental.sh`） |
| 隔离包名 | `RNLAB=1 bash -s < ../output/rebuild-shiro.sh` → `com.example.jingluo.rnlab` |

**直连会超时**：该地址只在 Tailscale 内可达，且本机走的是中继而非直连，普通
`ssh shiro@100.77.36.18` 会 `Connection timed out`。必须用 `tailscale nc` 作 ProxyCommand：

```bash
# Set TAILSCALE_EXE to the local Tailscale executable before running.
ssh -i "$key" \
  -o "ProxyCommand=\"$TAILSCALE_EXE\" nc %h %p" \
  shiro@100.77.36.18 '<command>'
```

Windows 上还有两个前置条件：

1. **私钥权限**：`~/.dsh/attachments/**` 里的私钥对 `CodexSandboxUsers` 可读，OpenSSH 会拒绝
   （`UNPROTECTED PRIVATE KEY FILE`）。复制出来后必须收紧 ACL：
   `icacls <copy> /inheritance:r /grant:r '<user>:F' 'NT AUTHORITY\SYSTEM:F' 'BUILTIN\Administrators:F'`。
2. **主机指纹**：首次连接用 `StrictHostKeyChecking=accept-new` 落一条 known_hosts，之后用 `yes`。

### 9.1 源码上传与凭据排除

源码以归档快照上传（远端不是 git 仓库，`preinstall` 的 `check-env-conflicts` 会打印
"不是 git 仓库" 并继续，属预期）。打包必须排除凭据，但**排除规则要精确**：

- 拒绝：`*.pem|*.p12|*.pfx|*.jks|*.keystore`、`local.properties`、`keystore.properties`、
  `credentials.json`、`secrets.json`、`.env*`、`android/keystore/`、`output/`、`dist*/`、`docs/reviews/`
- **不要**用 `credential` 这类词做通配：`credentialMask.ts` 会被误删，Metro 在
  `createBundleReleaseJsAndAssets` 才报 `Unable to resolve ./credentialMask.js`，排查成本极高。
- 打包后应断言关键源码在包内（本次断言了 `credentialMask.ts` 与 `settingsPanelsViewModel.ts`），
  并在上传后比对本地/远端 `sha256`。

### 9.2 正式 Release 包（手机安装）

NUC 默认没有正式发布私钥；RNLAB/Debug APK 只用于隔离测试，不得交付或安装到实体手机。正式签名材料需由授权操作者从受控的签名材料包或密码库暂时提供，不进 Git、不进源码归档、不放公共制品库，也不得把口令写进命令行参数或构建日志。

```bash
# 1) 用 RNLAB=0、不设置 JINGLUO_ANDROID_DEBUG_ABI，在 apps/mobile 运行 Expo prebuild。
# 2) 确认应用身份为 config/appIdentity.json 的正式包名；Release 使用 arm64-v8a。
# 3) Expo 生成工程的 Release 默认可能仍指向 signingConfigs.debug；正式构建前
#    在隔离的构建快照里将 Release signingConfig 设为 null，再运行 :app:assembleRelease。
#    产物应为 app-release-unsigned.apk，并检查 Release JS bundle 已生成。
# 4) 将正式 keystore 与 properties 仅暂存到 NUC 的私有临时目录（目录 700、文件 600）；
#    properties 通过 Java Properties API 读取并把口令写入临时权限受限文件，不输出口令。
#    用 apksigner 对 unsigned APK 签名：
apksigner sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \\
  --ks-pass "file:$STORE_PASS_FILE" --key-pass "file:$KEY_PASS_FILE" \\
  --out "$SIGNED_APK" "$UNSIGNED_APK"
# 5) 验收同一份最终文件：
zipalign -c -v 4 "$SIGNED_APK"
apksigner verify --verbose --print-certs "$SIGNED_APK"
aapt2 dump badging "$SIGNED_APK"
node scripts/check-compat-baseline.mjs --apk "$SIGNED_APK"
sha256sum "$SIGNED_APK"
# 核对正式包名、versionCode / versionName、arm64-v8a、非 debuggable、正式证书指纹、
# 以及 Release JS bundle；所有检查通过后才可安装。
# 6) 删除 NUC 上临时签名目录中的 keystore / properties / 口令文件。
```

SSH 登录密钥与 APK 签名材料是两套凭据。装机时再次确认在线设备型号与序列号，只执行
`adb -s <serial> install -r <SIGNED_APK>`；不得卸载、清数据或把 Debug/RNLAB 包安装到手机。

### 9.3 已知限制

- 归档快照不含 git 历史，因此**无法从产物反查 commit**；需要可复现产物时，应先提交并推送，
  再按分支/commit 构建。
- 一次构建约 3.5 分钟（命中 382 个缓存任务时）；冷缓存明显更久。
