# apps/mobile —— Expo + RN 移动端骨架（W8-17）

> **现状一句话**：只有骨架与装配层。**依赖未 install、未构建、未上真机（NOT_RUN）**，
> 没有页面移植（页面属 w8-18）。任何「跑起来正常」的说法目前都不成立。

## 这个包里有什么

| 路径 | 职责 | 状态 |
|---|---|---|
| `app.config.ts` | Expo 配置。包名 / 应用名读 `config/appIdentity.json`，版本 / versionCode 读根 `package.json`（**不硬编码**），指向 `eas.json` | 已写，未执行 |
| `eas.json` | `development` / `preview` / `production` 三档 profile；`appVersionSource: local` 让包号只认 app config 的真源 | 已写，未提交云端构建 |
| `app/_layout.tsx` `app/index.tsx` `app/settings/*` | Expo Router 薄路由；根布局挂 `startShell()`，只有 `ready` 才渲染 `<Slot/>`，其余状态给恢复入口 | 已写，未渲染 |
| `src/shell/composeRoot.ts` | 组合根：平台 → 端口（含平台端口组 + F01–F15 端口分组）→ feature 用例的**唯一**装配点 | 已写，**单测覆盖** |
| `src/shell/featurePorts.ts` | F01–F15 十五组端口的合同与完整性检查（成员名用 `Parameters<typeof 公开用例>` 推出来） | 已写，**单测覆盖** |
| `src/shell/assembleFeatures.ts` | 把端口分组包成 15 个用例容器（只转发，不做业务、不兜底） | 已写，**单测覆盖** |
| `src/shell/bootController.ts` | 启动控制器：取端口 → composeRoot → `runBootstrap` → 壳状态（`loading/ready/recovery/unavailable`），不含重试/清库分支 | 已写，**单测覆盖** |
| `src/shell/bootstrap.ts` | 启动五态拦截 | 已写，**单测逐态覆盖** |
| `src/shell/providers.tsx` | 主题 / 阅读设置 / 全局错误边界 | 已写，未渲染（RN 未安装） |
| `plugins/withMobileCapabilities.ts` | config plugin 骨架（两条 Android 权限，幂等） | 已写，未 prebuild |
| `plugins/README.md` | 六个原生能力怎么接、失败怎么关闭 | 文档 |

## 没有接入根 tsconfig（属 P4）

根 `tsconfig.json` 的 `include` 只有 `src` + `rspack.config.ts`，**`apps/mobile/**` 不在其中**。
本包因此没有参与主线 `npx tsc --noEmit`。原因不是疏忽：`providers.tsx` 与 `app/**` 需要
`react-native` / `expo` 的类型，而这些包**没有安装**；把没装类型的目录塞进根 tsconfig 只会让主线
类型门禁直接变红，且红得毫无信息量。

因此本包另给了一份 `tsconfig.json`，只覆盖**不依赖任何 RN/expo 模块**的两个装配文件：

```bash
npx tsc -p apps/mobile/tsconfig.json --noEmit   # composeRoot + bootstrap；未安装 RN 依赖也能跑
```

`providers.tsx` 与 `app/**` **既没有类型检查、也没有运行过**（NOT_RUN）。收进根 tsconfig、
接上 `jest-expo` / RNTL / Maestro 属 P4（见 04 §3 测试行）。

## 装配层契约（`composeRoot`）

```ts
const root = composeRoot({
  platform: 'ios' | 'android' | 'web',
  ports: {
    network, secureStore, files,          // 三份基础设施端口
    clock, ids, checksum,                 // 时间 / id / 校验和全部注入（业务侧零 Date/Math.random）
    journalStore, stateStore,             // 迁移 journal + 状态文件
    snapshot, source, target,             // 快照 / 旧库（只读）/ 目标库（无 clear 路径）
    witness, sourceSnapshot,              // 启动判定的两个事实源
    verifiedSnapshots?, listSnapshots?, idbConsistency?,   // 恢复入口的可选证据
    adapters: { lifecycle, clipboardAudio, checkout, deviceIdentity, appUpdate },  // 11 §6 平台端口组
    features: { /* accounts … wallet 十五组，见 src/shell/featurePorts.ts */ },
  },
  capabilities?: Partial<CapabilityReport>,
})

root.adapterCapabilities.lifecycle          // 各平台端口自报的能力（Web 上逐项 degraded）
root.features.<accounts|announcements|attachments|chat|dataProtection|feedback|history|memory|messages|models|purchases|sessions|settings|updates|wallet>
root.features.boot.decide()                 // F15 判定（复用 migration/boot.ts，不复制逻辑）
root.features.migration.run()               // 迁移编排（幂等、无清库路径、失败原样抛）
root.features.dataProtection.detect()       // 只读安全模式的一致性证据
await root.dispose()                        // 关掉 source / target 句柄
```

三条刻意做成「不好用也不能走偏」的约束：

1. **缺端口直接抛**（列出全部缺失项），不塞默认实现 —— 静默降级的代价是「保存看着成功、其实没写」。
   平台端口组（`adapters`）查的是**合同方法**在不在（用端口自己的 `*_PORT_METHODS` 表），
   因为 `checkout: {}` 这种空对象比缺端口更坏：装配成功、界面正常，直到用户点「支付」才 TypeError。
2. **未知平台直接抛**：平台差异只允许出现在装配层，多一个平台值必须先改规范。
3. **Web 的能力报告逐项降级**（存储 → IDB、凭据 → 明文 localStorage、应用内更新 → 不可用），
   而不是一律 `available`：恢复页/诊断要按它决定给不给「从快照恢复」这类路径。

`app/_layout.tsx` **没有**端口实现可用（expo-sqlite / SecureStore / FileSystem 属 P4），
所以它传的加载器 `unavailableEnvironment` 是**抛错**的：当前构建会如实落在 `unavailable` 并显示
「本机装配失败」，而不是用假端口把启动走绿。P4 接线时只改这一处。

## 启动五态（`runBootstrap`）

| 终态 | 触发 | 会做什么 |
|---|---|---|
| `normal` | `fresh-install` / `migrated` | 进应用；只有 `fresh-install` 才会（且必须再过一道 `mayInitializeEmptyDatabase()`）调用建空库钩子 |
| `legacy-data-found` → `migrating` → `normal` | 有旧数据、目标未提交 | 跑迁移 → **复判**为 `migrated` 才进应用 |
| `migration-failed` | 上次失败 / 本次抛错 / 迁移后复判不是稳态 | 数据保持原样，退回恢复入口；**不自动重跑、不清库** |
| `read-only-safe-mode` | `state-unknown` / 拒启动 / 取事实抛错 | 只读 + 导出；附加一致性证据读不出来也只记录原因，不改变结论 |

负向对照（已写进单测）：把决策伪造成「`migration-failed` 但 `mayInitializeEmptyDatabase: true`」
（模拟上游错标），启动仍**不得**调用建空库钩子 —— 双重保险在 `boot.mayInitializeEmptyDatabase()`
里（它同时要求 `state === 'fresh-install'`）。

## 跨 WP 依赖（本包没有动别人的文件）

- `src/services/chat/storage/migration/**`（`boot.ts` / `launch.ts` / `migrator.ts` / `state.ts` / `ports.ts`）
  —— 启动判定与迁移编排的唯一真源，本包只调用。**改动它们属于 W4-B / W5-3 的 write scope。**
- `src/services/chat/protection/restoreSafeMode.ts` —— 只读安全模式的一致性判定。
- `src/services/net/port.ts` / `platform/filePort.ts` / `platform/secureStore.ts` —— 端口合同（仅 type import）。
- P4 需要把这些临时 deep import 收敛成 `packages/contracts` / `packages/features`（03 §2.1），
  届时 `composeRoot` 的签名不变、只换 import 路径。

## 依赖矩阵（W10-08 锁定；**候选基线，待真机验证**）

> 状态标记：**NOT_RUN**。下表是**写下来的一组互相兼容的版本**，不是「已验证可用」。
> 本轮禁止装包（`pnpm install` / `npm install` 属 Lead 的协调步），所以
> 「装得上、装完能构建、能上真机」三件事一件都没发生。

### 选哪个 SDK 大版本：Expo SDK 58

| 依据 | 内容 |
|---|---|
| 本机 registry 实测 | `https://registry.npmjs.org/expo` 的 `dist-tags`：`latest = 58.1.0`，同时存在 `sdk-52…sdk-57` 全部 tag |
| 官方兼容表口径 | `https://exp.host/--/api/v2/versions` → `sdkVersions['58.0.0']`：`facebookReactVersion = 19.3.0`、`facebookReactNativeVersion = 0.88.1`、`expoReactNativeTag = sdk-58` |
| 逐包版本口径 | `expo@58.1.0` 包内自带的 `bundledNativeModules.json`（`npx expo install` 的唯一真源，124 个条目） |
| 为什么不是 57 或更旧 | 仓库既有的 `app.config.ts` 已开 `newArchEnabled: true`、04 §3 的候选基线也写 58 系；SDK 58 是 New Architecture + Hermes 默认的一组，且它要求的 JDK 21 / Gradle 8.x 与本机 `D:/android-tools` 那套对得上。降到 57 要改别人的文件，收益只是「版本更老」 |

### 锁定的版本（`apps/mobile/package.json`）

| 包 | 版本 | 来源 |
|---|---|---|
| `expo` | `~58.1.0` | registry `latest` |
| `react` | `19.3.0` | `sdkVersions['58.0.0'].facebookReactVersion` |
| `react-native` | `0.88.1` | `sdkVersions['58.0.0'].facebookReactNativeVersion` |
| `expo-router` | `~58.0.33` | bundledNativeModules |
| `expo-sqlite` | `~58.0.18` | bundledNativeModules |
| `expo-secure-store` | `~58.0.3` | bundledNativeModules |
| `expo-file-system` | `~58.0.15` | bundledNativeModules |
| `expo-constants` | `~58.0.16` | bundledNativeModules（expo-router 的 peer） |
| `expo-linking` | `~58.0.17` | bundledNativeModules（expo-router 的 peer） |
| `expo-status-bar` | `~58.0.5` | bundledNativeModules |
| `expo-document-picker` | `~58.0.5` | bundledNativeModules |
| `expo-sharing` | `~58.0.24` | bundledNativeModules |
| `expo-speech` | `~58.0.4` | bundledNativeModules |
| `expo-dev-client` | `~58.0.22` | bundledNativeModules（`npm start` 用的是 `--dev-client`，缺它这条脚本跑不起来） |
| `@shopify/flash-list` | `~2.3.2` | bundledNativeModules |
| `react-native-reanimated` | `4.7.1` | bundledNativeModules（该表里 Reanimated 是**精确值**，不是 `~`） |
| `react-native-worklets` | `0.13.0` | bundledNativeModules（Reanimated 4 的必需依赖，缺它编译期就报错） |
| `react-native-safe-area-context` | `~5.11.1` | bundledNativeModules |
| `react-native-screens` | `~4.30.1` | bundledNativeModules |
| `@tanstack/react-query` | `^5.108.4` | registry `latest`（**不归 Expo 管**：纯 JS，无原生代码） |
| `zustand` | `^5.1.0` | registry `latest`（同上；根包 `deepseek-app` 用的是 4.4.7，两个 workspace 各自解析、互不影响） |
| `@expo/config-plugins` | `~58.0.14` | `expo@58.1.0` 的 dependencies |
| `@types/react` | `~19.3.0` | `sdkVersions['58.0.0'].relatedPackages` |
| `typescript` | `~6.0.3` | `sdkVersions['58.0.0'].relatedPackages` |

三条「为什么这么写」：

1. **Expo 管的包一律照抄 `bundledNativeModules.json`，不自创范围。** 那张表就是
   `npx expo install` 会写下的答案；自己写 `^` 或凭印象写小版本，装完 `expo-doctor` 会报
   「expected X, found Y」，而且原生模块之间的 ABI 可能已经错位。
2. **不归 Expo 管的包（react-query / zustand）才用 `^`。** 它们没有原生部分，
   版本漂移的代价是 JS 语义差异，不是编译不过。
3. **`react-native-worklets` 必须显式写。** Reanimated 4 起它被拆成独立原生包，
   漏掉它的报错出现在 CMake 阶段，不指名道姓。

### 装完怎么复核（Lead 装包后跑这三条）

```bash
# 1. 版本一致性与原生模块兼容（会联网查 Expo 的兼容表）
npx --filter @jingluo/mobile expo install --check
# 2. 与本机环境（JDK 21 / SDK / Gradle）的桥接是否成立
node scripts/android-env.mjs --json
# 3. 装配层类型（不依赖 RN 类型，装不装包都能跑）
npx tsc -p apps/mobile/tsconfig.json --noEmit
```

Hermes 与 New Architecture：RN 0.88 默认引擎即 Hermes、`app.config.ts` 已写 `newArchEnabled: true`，
本矩阵**不额外声明** `jsEngine` —— 显式再写一遍只会在升级 SDK 时留下一条要人肉同步的配置。

### 已知未验证的边界（装包/构建阶段必须重新确认）

- `D:/android-sdk/build-tools` 只有 `35.0.0` / `36.0.0`：RN 0.88 + AGP 要求的 compileSdk / buildToolsVersion
  **本轮未核对**（要看 `expo prebuild` 生成出来的 `android/build.gradle`）。
- 本机 Gradle 发行版是 `8.14.3`，而 `expo prebuild` 生成的是 wrapper —— 两者谁生效取决于调用方式，
  本轮**没有跑过任何 Gradle 任务**。
- 仓库路径含中文（`05-工作仓库`）：构建必须带 `-Pandroid.overridePathCheck=true` 与
  `--project-cache-dir <ASCII 目录>`，`scripts/android-env.mjs` 的 `hints` 字段会给出具体值。


## 怎么复核本包

```bash
# 装配层类型（composeRoot / bootstrap / featurePorts / assembleFeatures / bootController；
# 同时收进根 src/env.d.ts 的构建期全局声明，否则 F01–F15 会带出一堆 TS2304 假红）
npx tsc -p apps/mobile/tsconfig.json --noEmit

# 组合根 + 五态（fake 端口，不碰网络/IDB）
node --import ./tests/helpers/injected.mjs --test tests/unit/w8-17-mobile-shell-compose.test.mjs

# W9-05：平台适配层接入 + 五态 + F01–F15 全量装配（含负向对照）
node --import ./tests/helpers/injected.mjs --test tests/unit/w9-05-platform-shell-wiring.test.mjs

# 本目录的 lint（见下）
./node_modules/.bin/oxlint apps
```

`apps/mobile/.oxlintrc.json` 只关了一条 `import/no-default-export`：Expo Router 的页面文件与
`app.config.ts` 都是框架按 **default export** 加载的，这条规则在本目录不可能满足。主线门禁是
`oxlint src`（不含本目录），所以这不是为了绕过门禁，而是让「本目录 lint」也能跑到 0 违规、
不留下 6 条只能靠口头解释的假红。

真机 / 模拟器 / `expo start` / EAS 构建 / `expo-doctor`：**全部 NOT_RUN**（无依赖安装、无原生工程）。
