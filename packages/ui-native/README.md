# @jingluo/ui-native

RN 共享 UI 与聊天组件库（03-architecture §2.1 的 `packages/ui-native`）。

**边界先说清：本包在本仓库里不 install、不构建、不跑真机。**

W11-05 起类型来自**真依赖**（`apps/mobile/node_modules` 里的 react-native 0.88.1 /
@shopify/flash-list 2.3.3 / react-native-reanimated 4.7.1），本包原先那份
`src/types/react-native.d.ts` 假类型桩**已删除**：

- `packages/ui-native/tsconfig.json` 用 `paths` 显式指向 `apps/mobile/node_modules`
  （模块解析只往**上**找 node_modules，走不到兄弟目录 `apps/mobile`），并去掉 DOM lib
  （RN 里没有 DOM，`document`/`HTMLElement` 直接 TS2304）；
- 真机 NOT_RUN —— 这份代码是「可以被独立评审、能类型检查的代码」，不是「已经跑起来的 App」；
- 所有**可测逻辑**都不在这里，而在 `apps/mobile/src/presentation/**` 的 ViewModel（`node:test` 覆盖）。
  组件只做渲染：无 `useState`、无定时器。（`StreamCursor` 的呼吸动画跑在 Reanimated 的
  UI 线程 worklet 上，JS 侧没有定时器；`useEffect` 只用来起停动画。）

## 目录

```
src/
  theme/tokens.ts           设计 token 单一真源（浅色/深色/间距/圆角/字号/触控/动效时长），冻结
  theme/useTokens.ts        useColorScheme() → 具体 token（null 回落 light）
  testIDs.ts                testID 单一真源 + collectTestIds() 全表唯一性检查
  guards.ts                 静态守卫：内联 testID / 交互组件缺 testID / 零 DOM（含引用面）/ 列表必须是 FlashList
  components/               Button Text Input Modal Toast List(FlashList) EmptyState ErrorState
  chat/                     MessageList MessageBubble StreamCursor Composer scrollLock(阈值纯函数)
```

## 六条交互契约（代码里都有对应注释，这里是索引）

### 1. 长列表虚拟化 + 稳定 ID
`components/List.tsx` 把所有列表收敛到一处，显式给出 `LIST_WINDOW`（`drawDistance: 480`、
`endReachedThreshold: 0.5`、`startRenderingFromBottom: true`）与 `scrollEventThrottle={16}`。

- **实现是 `@shopify/flash-list` 的 FlashList**（W11-05 已从 FlatList 切换。FlashList v2 按实测
  行高回收，没有 `windowSize`/`maxToRenderPerBatch` 这些参数，改按像素的 `drawDistance`）。
  `guards.ts` 的 `scanListImplementation` 守着「不许退回 FlatList」。
- **稳定 ID**：`keyExtractor` 必填且必须是业务主键（消息用 `messageId`，不是下标）。
  用下标当 key，插入/删除时整屏重排、图片闪、输入焦点乱跳。
- **唯一替换点**：全包只有 `List.tsx` import FlashList，上层组件都不认识列表实现。
- `pinNewContent` → `maintainVisibleContentPosition.disabled`：跟随底部时必须**关掉**锚点保持，
  否则新消息会被"保住锚点"按住；`false`（用户已上滑）时保持默认开启，新内容不顶走视野。

### 2. 流式渲染：30–60ms 合并刷新
`apps/mobile/src/presentation/chat/chatViewModel.ts` 的 `STREAM_FLUSH_MIN_MS = 30` /
`STREAM_FLUSH_MAX_MS = 60`，`chatStreamRunner.ts` 的 `STREAM_TICK_INTERVAL_MS` 取 30 并做**模块级断言**
（越界直接抛错）。增量先进 buffer，到窗口才提交一次文本；**终态/停止/失败时必须先提交残留增量**
（否则最后一段字会永久丢失）。用例断言「3 次增量 = 1 次刷新」，也断言常量落在窗口内。

### 3. 上滑后锚点不动 + 「回到底部」
`viewport.pinnedToBottom` **只由 scroll 事件改变**。新消息到达、文本增长都不许把它改回 `true`，
也不许程序化滚动 —— 否则用户读历史时视野被反复拽走。

- 阈值判断在本包内是**纯函数**：`chat/scrollLock.ts` 的 `isAnchoredToBottom()` /
  `distanceFromBottom()`，阈值 `JUMP_TO_BOTTOM_THRESHOLD_PX = 24`（与 ViewModel 同口径）。
  判据是「剩余可滚距离」，不是 `offsetY`，也不是「最后一条是否可见」—— 内容高度随流式文本增长，
  只有相对底部的距离是稳定的。
- `MessageList` 把 `onScroll`（三个数字 + `anchoredToBottom` 结论）交给屏幕，自己**不滚**：
  `selectScrollView().showJumpToBottom` 只在用户离开底部时出现，
  `jumpToBottom` 事件把 offset 顶到 `contentHeight - viewportHeight`。

### 4. 键盘避让 + 安全区
`ChatScreen` 最外层是 `KeyboardAvoidingView`：iOS `behavior="padding"`、Android `"height"`
（RN 两端**已知差异**，不是产品差异）。安全区一律**由 shell 注入 insets**（`insets.top/bottom` 进
`MessageList` 与 `Composer`），本包不 import `react-native-safe-area-context`——
真机接入时由 app shell 用 `useSafeAreaInsets()` 给值。

### 5. 中文输入法组合态不许误发
`Composer` 有 `composing` 属性：组合中发送按钮禁用并显示 `TEST_IDS.chat.composerBlocked` 的原因。
**真正的守门在 ViewModel**：`composer.composing === true` 时 `submit` 事件一律被拒（`blockedReason:
'ime-composing'`，不产生任何消息）。用例里有负向对照：同一份输入在 `composing: false` 时确实会发出，
证明这不是「永远不发」。另附 `COMPOSER_MAX_LENGTH` 截断，防一次粘贴把 JS 线程打死。

### 6. testID 命名约定
`w8.<area>.<element>`，只允许 ASCII 字母数字（`TEST_ID_PATTERN` 校验）：

- **静态**：一律来自 `TEST_IDS`，禁止内联字面量（`scanTestIdSources` 静态扫描 + 负向对照）；
- **列表项/动态**：`itemTestId(area, element, businessKey)`，非法字符归一成 `-`；
- **唯一性**：`collectTestIds(TEST_IDS)` 查重复与形状非法；
- **交互原语必须有 testID**：`scanInteractiveTestIds` 抓「用了 `Pressable`/`TextInput` 却没 testID」；
- 读屏语义：交互控件给 `accessibilityRole` / `accessibilityState` / `accessibilityHint`，
  流式光标 `accessibilityRole="progressbar"`，危险提示 `accessibilityLiveRegion="assertive"`。

## 设计 token

颜色/间距/圆角/字号/触控尺寸/动效时长全部来自 `theme/tokens.ts`，组件内**不出现原始色值**。
`useTokens()` = `pickTokens(normalizeScheme(useColorScheme()))`；`normalizeScheme(null|undefined) → 'light'`
（系统外观拿不到时不许崩）。token 树是冻结的 —— 误改要抛错，而不是静默漂移。

## 门禁（本包）

```bash
node node_modules/typescript/bin/tsc -p packages/ui-native/tsconfig.json --noEmit   # 根 tsconfig 的 include 不含 packages/，必须单跑
./node_modules/.bin/oxlint packages/ui-native
node --import ./tests/helpers/injected.mjs --test tests/unit/w8-18-rn-presentation-vm.test.mjs
node --import ./tests/helpers/injected.mjs --test tests/unit/w11-05-ui-native-real.test.mjs
```

`tsc -p packages/ui-native` 依赖 `apps/mobile/node_modules` 存在（真 RN 类型在那里）。
在 git worktree 里如果那个目录没建，先建 junction（不装包）：

```bash
node -e "require('fs').existsSync('apps/mobile/node_modules')||require('fs').symlinkSync(require('path').resolve('../lead/apps/mobile/node_modules'),'apps/mobile/node_modules','junction')"
```

## 已知缺口（下一包接手时看这里）

1. **真机 NOT_RUN**：没有设备/模拟器验证 —— FlashList 的回收与锚点、Reanimated 光标的实际帧率、
   键盘避让、IME 行为都只是契约与类型，不是实测。
2. **RN 类型靠 `paths` 指向 `apps/mobile/node_modules`**：这是「本仓库不 install」的代价。
   真接 Expo/workspace 之后应改成 workspace 依赖并删掉这 6 条 paths
   （同 apps/mobile/tsconfig.json 的 `@jingluo/ui-native` paths 说明）。
3. **`@shopify/flash-list` / `react-native-reanimated` 还没写进 package.json 的
   peerDependencies**：源码已经 import 了它们，声明留给 Lead 统一加（加 peer 会触发 pnpm 的
   peer 解析，本轮禁止 install）。
4. **`packages/design-tokens` 未落地**：token 暂放本包 `theme/tokens.ts`，该包建立后整体搬过去并改 import
   （不许在两处各留一份 —— 那是第二真源）。
