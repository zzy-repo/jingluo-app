# apps/mobile/src/presentation —— 三屏的 ViewModel 与渲染边界

本目录是移动端 Presentation 层（03-architecture §2.2：Presentation → Feature / UI / contracts）。
**任何可测逻辑都在这里的 ViewModel 里**，`.tsx` 只做渲染；`react-native` 不 install、不构建，
真机 NOT_RUN（见 `packages/ui-native/README.md` 的边界说明）。

```
chat/chatViewModel.ts            消息状态机 + 选择器（纯 (state, event) -> state）
chat/chatStreamRunner.ts         流式 tick（定时器由 StreamScheduler 端口注入）
chat/ChatScreen.tsx              渲染：列表 + 错误条 + 输入区 + 恢复确认弹窗
data-protection/dataProtectionViewModel.ts   F15 最小入口
data-protection/DataProtectionScreen.tsx
settings/settingsViewModel.ts    流式节奏 / 主题 / 数据保护入口
settings/SettingsScreen.tsx
```

ViewModel 的硬约束（用例 `tests/unit/w8-18-rn-presentation-vm.test.mjs` 静态扫描守着）：
不 import `react-native`、不出现 `Date`/`Date.now`/`setTimeout`/`setInterval`/`Math.random`/`performance.now`、
不碰 `window`/`document`。时间一律由事件携带 `nowMs`，定时一律由注入端口驱动。
这样它们能直接被 `node:test` 加载并逐条断言，不需要设备、不需要 DOM。

## Chat（11-platform-chat §7.1 / §7.2）

单一状态机 `pending → streaming → done / stopped / error`，**终态不可回退**。四条不变量：

1. **三重校验**：`delta` / `finish` / `fail` 必须同时匹配 `requestId` + `epoch` + `messageId`，
   否则丢弃并计入 `metrics.ignoredEvents`。切会话、重试、恢复之后，旧请求的晚到事件不许写进当前回复。
2. **合并刷新**：增量入 buffer，`tick` 到 30ms 才提交；终态先提交残留再落状态。
   `metrics.flushes` 可直接断言「3 次增量 = 1 次渲染」。
3. **上滑锚点**：`viewport.pinnedToBottom` 只由 `scroll` 事件改变；新内容不许拽回视野；
   `showJumpToBottom` 只在离开底部时出现。
4. **组合态守门**：`composer.composing` 为真时 `submit` 一律拒发（`ime-composing`），
   不产生任何消息。另有 `streaming`（正在生成）与 `empty`（空内容）两种阻断原因，
   UI 用 `blockedLabel` 显示原因 —— 不许「点了没反应」。
5. **恢复两段式**：`restorePreview` 阶段消息引用**不变**（用例用 `assert.equal` 断言同一引用）；
   `truncated` 快照必须 `acknowledgeTruncation: true` 才允许 `applying`，否则停在预览并给出
   `truncated-needs-ack`；`restoreResult` 换取整段会话时 `epoch + 1`，让所有飞行中事件自动作废。

## DataProtection（05-feature-contracts F15 最小入口）

屏上必须能回答五件事，缺一条就不算最小入口：最近保存 / 最近快照 / 还有多少数据没被保护 /
上一次失败没有（能否重试）/ 设备内保护的局限（**设备内 ≠ 异地备份**），加上三个动作入口
：立即备份、加密导出、恢复。

三条安全口径：

- **S1 失败关闭**：只有「通过校验的清单（`verified === true` 且 `entryCount > 0`）+ 最近无失败 + 未过期」
  才评 `protected`（`ok`/绿）。其余一律降级：无证据 → `unprotected`（`danger`/红），
  有证据但失败或 >24h → `protected-stale`（`warning`/黄）。
- **S2 「声称已备份」≠「已校验的备份」**：`claim` 只驱动一条警示（`showClaimWarning`），
  **不参与**等级计算。**任务书点名的负向对照就在这里**：只有 `claim`、`manifest` 为空时，
  等级必须是 `unprotected`，色调必须是 `danger`，绝不许绿；用例里还有一个"变异体"断言
  （只看 `claim` 的判定会给出 `protected`），证明这条断言有区分力、不是恒真。
- **S3 恢复两段式 + 截断显式确认**，且 `restoreFailed` **不许改任何数据时间戳**
  （避免留下"好像恢复了一半"的假象）；`backupSucceeded` 带来不可用证据时按 `failed` 处理
  （`DATA_PROTECTION_EVIDENCE_MISSING`），不伪造绿。

恢复入口在没有恢复点时禁用并给出 `dataProtection.reason.noRecoveryPoint`。

## Settings

只收两条：外观主题 `system | light | dark`、以及数据保护入口的跳转意图（`navigationIntent`，消费后必须清空）。
（#96：原来的「流式刷新节奏 30–60ms」那条夹取管道已整条删除 —— 基准没有这个控件，界面上也从没渲染过。）

## 门禁（本目录）

```bash
./node_modules/.bin/tsc -p apps/mobile --noEmit      # 根 tsconfig include 不含 apps/，必须单跑
./node_modules/.bin/oxlint apps packages/ui-native
node --import ./tests/helpers/injected.mjs tests/unit/w8-18-rn-presentation-vm.test.mjs
```

`@jingluo/ui-native` 与 `@jingluo/design-tokens` 都是 workspace 包（`workspace:*`，`pnpm install` 建链接）；
`apps/mobile/tsconfig.json` 的 `paths` 把它们指向各自的源码入口（与各包 `package.json` 的 `exports` 同口径），
所以屏幕层只写包名，不写相对路径。**不要写 `baseUrl`** —— TypeScript 7 已移除该选项（TS5102）。
