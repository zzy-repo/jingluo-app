# Android Config Plugins

| 文件 | 作用 |
|---|---|
| `_shared.cjs` | 共享内核：`findRepoRoot`、`upsertSentinelBlock`、`appendIfMissing` |
| `withMobileCapabilities.ts` | 声明 `REQUEST_INSTALL_PACKAGES`、`RECORD_AUDIO` 与外部唤起 `intent-filter` |
| `withAndroidNativeModules.ts` | 原生模块 meta-data、`ARTIFACT_VARIANT`、`FileProvider` 与 Custom Tabs `<queries>` |
| `withSharedSourceBundleInputs.ts` | 将根 `src/`、`packages/`、`package.json`、`config/endpoints.json` 纳入 bundle 任务输入 |
| `withArm64OnlyAbi.js` | 默认仅保留 `arm64-v8a`（`RNLAB=1 JINGLUO_ANDROID_DEBUG_ABI=x86_64` 时切 Debug-only） |
| `withJingluoProguardRules.js` | 为 `jingluo-native` 注入 R8 保留规则 |
| `withCmakeObjectPathMax.js` | 给 app 级 codegen CMake 注入 `-DCMAKE_OBJECT_PATH_MAX=128` |
| `withCmakeStagingDir.js` | 将 C++ 库 `buildStagingDirectory` 设到短路径（默认 `C:/jl-cxx`） |
| `prebuild-compat.cjs` | `expo prebuild` 非 ASCII 路径 `cpSync` 与 `tinyglobby` 兼容垫片 |

## 原生能力不变量（对应 `MOBILE_CAPABILITIES`）

- `sqlite-main-store`：失败关闭（`state-unknown` → 只读安全模式），不建空库、不复用 Web IDB 驱动。
- `secure-credentials`：接入后设 `protection='os-protected'`；不可用时失败关闭，不退回明文存储。
- `files-and-originals`：逻辑路径映射应用私有目录，拒绝绝对路径与 `..`；失败关闭。
- `archive-share`：`ACTION_VIEW` + `application/zip` 导入失败不改现有数据。
- `speech`：缺 `RECORD_AUDIO` 权限或不支持时隐藏入口并提示。
- `in-app-update`：仅同 `runtimeVersion`、签名校验通过且符合 `allowInsecureUpdateTransport` 才允许安装。
