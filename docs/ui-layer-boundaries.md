# View / ViewModel / Controller 三层职责边界（Issue #21）

> 这份文件是**可落地成规则的文本**：每层都有「允许 / 禁止」清单，以及判定口径。
> 现有代码里每个文件属于哪层见第 4 节；违反的条目见第 5 节（含哪些是必须改语义、交人决策）。

适用范围：`apps/mobile/src/presentation/**`（移动端展示层）与 `apps/mobile/app/**`（路由 / 屏幕入口）。
业务层（`src/features|services|infrastructure`）不在此文档的管辖范围 —— 它本来就该被三层调用，不该反过来依赖三层。

---

## 1. View（视图）

**一句话：只渲染 props，零取值、零判定、零 IO。**

允许：

- `useTokens()`（取设计 token）、`StyleSheet.create`、`useMemo` 包裹样式表
- 渲染 `props` 里已经算好的字段（文本、布尔、id、key）
- 把用户手势翻译成 `props.onXxx(...)` 调用；`Alert` 确认框这类「界面弹窗」属于视图动作
- `useState` 只用于**纯装饰性**的瞬时状态（例如「正在重命名的行 id」）

禁止：

- 读业务数据源（store / 仓储 / 端口 / 容器字段，例如 `container.ports.features.sessions.store`）
- 取时间、随机数、生成 id（`Date.now()` / `clock.now()` / `Math.random()`）
- 直接 `import` 任何平台适配包（`expo-*`、`react-native` 之外的 IO 包、`fetch`、`idb`）
- 做业务判定（「能不能删」「要不要自动重试」「该不该高亮」必须由 ViewModel 算好成字段）
- 组装端口 / 调用例（那是 Controller）

## 2. ViewModel（视图模型）

**一句话：纯函数状态推导，零 IO、零平台、零时钟、零随机。**

允许：

- `(state, event) => nextState` 形式的 reducer、`state => view` 形式的 selector
- 单位换算、文案拼装、金额格式化、分组 / 排序、禁用原因推导
- 常量表（block 标签、i18n key）

禁止：

- 任何 IO（`fetch`、文件、数据库、SecureStore、日志上报）
- 任何平台 import（`expo-*`、`react-native`、`idb`、`@capacitor/*`）
- 读时钟 / 随机：**时间必须由事件带进来**（事件字段 `nowMs` / `atMs`），禁止在 VM 里 `Date.now()`
- 持有单例、发请求、启动副作用（定时器、订阅）
- 例外（必须用注释写明理由）：**纯算术的本地投影**可以留在 VM 里（例如「已知余额 + 已知到账额」的加法），
  但凡是「账本该不该改」这类业务规则，属于业务层，不属于 VM。

## 3. Controller（控制器）

**一句话：唯一允许碰端口 / IO / 用例的层，负责编排与副作用。**

允许：

- 从壳容器取端口与用例（`container.features.*`、`container.ports.*`）
- 调用例 / 仓储 / 平台适配器；把结果 `dispatch` 成 ViewModel 事件
- 注入时钟（`nowMs`）、错误翻译、忙闲状态、重试与幂等编排
- 平台适配器的**实现**（`expo-*`、`fetch`）放在 Controller 侧的独立文件里，
  形状是端口（接口）；ViewModel 与 View 只认识端口类型

禁止：

- 写 JSX（Controller 不渲染；React hook 形式只允许「订阅 + 返回状态」的薄壳）
- 直接改 ViewModel 的 state（只能通过 dispatch 事件）
- 把业务规则重写一遍（校验、幂等、限额都在 `src/features/**`，Controller 只调）

## 4. 现有文件归层

| 文件 | 层 | 依据 |
| --- | --- | --- |
| `presentation/wallet/WalletScreen.tsx`、`HistoryView.tsx`、`MyCardsTab.tsx`、`QuotaPanel.tsx`、`InvitePanel.tsx`、`EmailBindPanel.tsx` | View | 只吃 props / tokens，无 IO |
| `presentation/wallet/walletViewModel.ts` | ViewModel | 纯 reducer + selector + 格式化 |
| `presentation/wallet/walletUnits.ts`（本单新增） | ViewModel | 口径换算与增量算术，纯函数 |
| `presentation/wallet/walletRuntime.ts` | Controller | 端口编排、自动兑现、回跳对账 |
| `presentation/settings/SettingsScreen.tsx`、`FeedbackSheet.tsx`、`SettingsPageFrame.tsx` | View | 只渲染 `SettingsScreenProps` |
| `presentation/settings/settingsViewModel.ts`、`settingsPanelsViewModel.ts`、`storageMigrationStatus.ts`、`dangerousAction.ts`、`credentialMask.ts`、`settingsNavigation.ts` | ViewModel | 纯函数 |
| `presentation/settings/useDataManagement.ts` | Controller | 编排归档导入/导出（IO 一律经 `dataManagementIo.ts` 端口） |
| `presentation/settings/dataManagementIo.ts`（本单新增） | Controller（平台适配器） | `expo-file-system` / `document-picker` / `sharing` / `fetch` 的唯一落点 |
| `presentation/settings/useSettingsMaintenance.ts`（本单新增） | Controller | 存储事实读取 + 三个危险动作（清历史 / 删会话 / 重置 Key） |
| `presentation/settings/settingsRuntime.ts`、`dataManagementRuntime.ts`、`archiveZip.ts`、`settingsStore.ts`、`useAccountEntry.ts`、`useRouteAction.ts` | Controller | 装配 / 端口 / 编排 |
| `presentation/accounts/*Screen.tsx` | View | 只渲染 |
| `presentation/accounts/*ViewModel.ts`、`authValidation.ts`、`authErrors.ts`、`verifyCodeCooldown.ts` | ViewModel | 纯函数 |
| `presentation/accounts/accountsRuntime.ts`、`accountSession.ts`、`authScreenControllers.ts` | Controller | 装配 / 编排 |
| `apps/mobile/src/shell/adapters/`（`*Port*.ts` / `*Adapter*.ts`） | Controller（平台适配器） | 会话 / 模型 Key 与 `expo-secure-store` 绑定 |
| `apps/mobile/src/shell/sessionsScreenWiring.ts`（本单新增） | Controller（壳装配） | 容器 → 会话屏端口 |
| `app/(main)/settings.tsx`、`app/(screen)/sessions.tsx` | View（+ 组装） | 只从 hook 拿 props，不碰端口 |

## 5. 判定口径（可自动化）

1. `*ViewModel.ts` / `*Units.ts` 里出现 `expo-`、`react-native`、`fetch(`、`Date.now()`、`Math.random()` → 违规；
   时间必须走事件字段 `nowMs` / `atMs`。
2. `*.tsx`（View）里出现 `container.`、`.ports.`、`clock.now()`、`await ` → 违规（读数据必须经 Controller hook）。
3. Controller 文件里出现 JSX（`<Xxx`）→ 违规。
4. 平台包（`expo-*`、`idb`、`@capacitor/*`）只允许出现在 `apps/mobile/src/shell/adapters/**` 与
   `presentation/**/*Io.ts` 这类明确的适配器文件里。

## 6. 已登记的「需要改语义才能正确」的项（不在本单擅自改）

见 Issue #21 的决策项：积分与余额混用一个字段、本地乐观改账、`Math.round(amountYuan*100)` 当作积分。
