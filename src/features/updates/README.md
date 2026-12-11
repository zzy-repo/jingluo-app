# F14 updates（检查更新 / 评估 / 安装）

逻辑模块：目录 + 公开 `index.ts`。三段各自可单独失败，且失败**都不会被说成成功**：

- `checkForUpdate` 失败（断网 / 清单脏 / 取消）→ `ok:false` + 原因；**不**返回空清单冒充「已是最新」；
- `evaluateUpdate` 失败 → `policy.ts` 的四类原因（见下）；
- `openUpdate` 失败 → 安装器没被调用，或调用后失败，`ok:false` 带原因。

本层不解析清单、不判渠道、不挑版本 —— 那些规则的**真源**在 `services/updateManifest.ts`。

## owner（负责人）

W8-10。改动必须同步 `tests/unit/w8-10-feat-ops-protection.test.mjs` §4 的更新检查 / 评估 / 安装 / 渠道用例。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 取清单 | `checkForUpdate({port, signal})` → `CheckOutcome` | `reason` 三分：`network` / `manifest`（拿到字节但清单不可信：`INVALID_MANIFEST`/`INVALID_RELEASE`/`MANIFEST_TOO_LARGE`）/ `aborted` |
| 评估 | `evaluateUpdate(...)`（`policy.ts`）、`verifyRelease(release, installed, channel)` | 四种失败原因：`up-to-date` / `no-installable-variant` / `integrity` / `policy-error` |
| 渠道 | `resolveUpdateChannel(fallback, storage?)` | 只从真源（`readUpdateChannel`）读，脏值回落调用方给的默认值；本层不自己判 stable/prerelease |
| 安装 | `openUpdate({decision, release, installed, channel, installer})` → `OpenUpdateOutcome` | 见下「生产不可绕过校验」 |
| 类型 | `CheckOutcome` / `UpdateDecision` / `OpenUpdateOutcome` / `VerifiedRelease` / `InstalledInfo` / `UpdateManifestPort` / `UpdateInstallerPort` / `InstallRequest` | 端口与 DTO |
| 启动检查 | `planStartupCheck({versionCode, platform, lastCheckedAt, now, snapshot})`（`startupGate.ts`） | `action: 'skip-throttled' \| 'fetch' \| 'none'`：版本号非法 → none；距上次检查 < 6h → **不发请求**改用快照；否则 fetch |
| 清单拉取 | `fetchManifestWithTimeout({port, timeoutMs?, setTimeoutFn?, clearTimeoutFn?})` | 2.5 秒 `AbortController` 超时；失败分 `timeout` / `network` / `manifest` 三档，**永不抛错** |
| 更新闸门 | `decideGate({manifestRows, versionCode, variant, channel, platform, now, fromSnapshot, snapshotAgeMs, snoozeUntil?})` | 判定顺序照抄上游 `updateGate`：版本号 → 候选 → 档位（normal / soft / forced）→ 平台（非 Android 永不 forced）→ 快照时效（> 24h 不判 forced） |
| 编排 | `decideStartupGate({…, fetchOutcome})` → `{plan, decision, fromSnapshot}` | 节流命中不发请求；拉清单失败一律 `none` 且**不回落快照** |
| 只读模式 | `enterReadOnlyMode` / `exitReadOnlyMode` / `allowsAction` / `guardAction` / `toShellSnapshot`（`readOnlyMode.ts`） | 白名单：允许 `read-session` / `export` / `open-settings`；禁止 `send-message` / `paid-action`；**名单外一律禁止**（fail-closed） |

`OpenUpdateOutcome` 的失败原因只有三种：`not-evaluated` / `integrity` / `installer-failed`。

**生产不可绕过校验**落在 `openUpdate`（三条一起才成立）：

1. 必须有 `decision.ok === true`，且它指的 release 与要装的那份**逐字段一致**（`versionCode`/`sha256`/`file`）——
   防「用 A 的判定装 B 的包」；
2. 独立**重跑**完整性闸门 `verifyRelease`（不信调用方说「验过了」）；
3. 只有 `VerifiedRelease` 这个类型才进得了安装器端口 —— 少一个字段就编译不过。

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| 更新清单（releases / 版本 / sha256 / `artifactVariant` / `buildType`） | 发布机 → `services/updateManifest.ts`（`parseManifest` / `selectUpdate` / `fetchManifest`） | **只读**，经 `UpdateManifestPort`；不缓存、不落库 |
| 更新渠道（stable / prerelease） | 设置存储（真源 = `readUpdateChannel`） | 只透传；脏值回落调用方默认值，不自己纠正 |
| 本机已装版本 / 变体 | 应用（`InstalledInfo`，由调用方传入） | 只读事实，不持久化 |
| **评估结论 / 安装结果** | **本模块** | 纯派生，不落库；结论里不含「已是最新」这种由失败伪装的措辞 |
| 安装动作（下载 / 校验 / 交给系统安装器） | `appUpdate.nativeUpdate`（`UpdateInstallerPort`） | 只发起一次；本层不做下载与校验实现 |

本层**没有任何持久化事实**：没有表、没有缓存、没有「上次检查时间」。要看「多久检查一次」由调度方决定。

## 依赖白名单

- `../../services/updateManifest.ts`（`readUpdateChannel` / `StorageLike` / `UpdateChannel` / `UpdateRelease` / `ManifestFetch` / `UpdateSelection` / `ArtifactVariant`；
  `policy.ts` 里的 `parseManifest` / `selectUpdate` 等来自同一真源）
- 本目录内文件（`index.ts` ← `policy.ts` / `types.ts` / `startupGate.ts` / `readOnlyMode.ts`）
- `startupGate.ts` **不写第二份策略实现**：选版本 / 渠道过滤 / 变体相等 / 完整性闸门一律调 `policy.ts` 的 `evaluateUpdate`（其真源是 `services/updateManifest.ts` 的 `selectUpdate`）；本文件只加「档位、平台、快照时效、snooze」这四条它不管的判定

禁止：直接的 `fetch` / `axios` 调用、`@capacitor/*` 更新插件直连（必须经 `UpdateInstallerPort`）、
`services/updateManifest.ts` 之外的清单解析实现、其他 feature、`src/app/**`、`src/components/**`。

## 测试映射

`tests/unit/w8-10-feat-ops-protection.test.mjs` §4：

- 更新评估：挑出可装的新版；缺 `sha256` **不许**说成「已是最新」（`integrity`）；
- 更新检查：连不上 / 清单脏 / 取消三种失败分开说，不返回空清单；
- 更新安装：伪造 `decision`（`{ok:true}` 但 release 不是同一份）/ 字段不全一律拒绝，**安装器不被调用**；
- 更新渠道：只从真源读，脏值回落调用方给的默认值。

`tests/unit/w13-06-startup-gate.test.mjs`（W13-06 子项 B）：

- 版本号非法（0 / 负数 / 小数 / NaN / Infinity）→ `none`，连请求都不发；
- 6 小时节流命中 → `skip-throttled`，且**不看**这一轮「顺手带来的新清单」；无快照时 → `none`；
- 拉清单超时 → `none`；三档失败分开记；**失败不回落快照**（快照里有 forced 也照样 none）；
- 无候选（up-to-date / no-installable-variant / 缺 sha256 / 同号歧义）→ `none`；
- `normal` → none；`soft` 在 snooze 内不弹、过期后弹；`forced` 在 Android 命中；
- 同一条 `forced` 在 web / iOS 降级为 `none`（web 上 `soft` 不受影响）；
- 快照 25 小时前的 `forced` 降级、同一条 `soft` 仍展示；
- 只读模式：可读会话 / 导出 / 打开设置，禁止发送与付费动作，名单外动作同样禁止。
