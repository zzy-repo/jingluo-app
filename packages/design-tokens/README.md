# `packages/design-tokens` · 跨平台设计令牌 + 纯 Markdown AST 契约

W8-15 交付物（对应 03 §2.1 / 04 §3 / 11 §7.2）。这个包里只有两件事，都是「一次定义、两个渲染器共用」：

| 目录 / 文件 | 是什么 | 谁消费 |
| --- | --- | --- |
| `tokens.ts` | 平台无关的 design token（语义色 / 字号行高字重 / 控件高度 / 间距 / 圆角 / 动效） | Web、未来的 RN |
| `webVars.ts` | 把 token 还原成**现有** CSS 自定义属性的生成器 | Web（`src/app/theme.css` 那一批变量的同源副本） |
| `../../../src/services/markdown/astContract.ts` | `parseMarkdown(text) -> MdNode[]`，渲染器无关的 Markdown AST 契约 | Web DOM renderer、未来的 RN 原生 `Text` |

## 1. 为什么 token 要放在 `src` 之外

`src/app/theme.css` / `src/styles/reading.css` / `src/app/motion.css` 是 Web 的视觉真源，但它们的载体是
CSS 自定义属性 —— 只有浏览器能求值。RN 拿不到 `var(--dsw-alias-bg-base)`，如果 RN 侧「照着抄一份 px 和 hex」，
下一次改配色就是两处漏一处。

所以把数值抽成普通 TS 对象：**颜色是字面色串、长度是 px 数值、时长是 ms 数值**，不带任何 `var()` 间接层。
- RN 侧：直接 `tokens.color.foreground` / `tokens.typography.body.fontSize`。
- Web 侧：`webVars.ts` 生成同名 CSS 变量，名字与现有三份 CSS **完全一致**。

### 「Web 观感不变」是机械保证，不是承诺

生成器输出的每个变量值，都会在 `tests/unit/w8-15-design-tokens-ast.test.mjs` 里和**真 CSS 文件**做比对：
测试读取那三份 CSS、跳过 `@media` / `@keyframes`、按主题（`body` / `body[data-ds-dark-theme]`）合并变量表、
解析 `var()` 链到最终字面值，再逐条对着 `cssVariableEntries(tokens)` 断言相等。改任何一处色值/字号，
测试先红——包括「顺手把 CSS 改了但没改 token」和「改了 token 但没改 CSS」两个方向。

新增变量（Web 侧现状没有的刻度）只有 17 个，前缀 `--ds-space-*` / `--ds-radius-*` / `--ds-code-*` /
`--ds-inline-code-*`；测试里是**白名单精确比对**，多一个少一个都红，所以不可能悄悄覆盖既有变量。

> 注意：本次只抽 token 与生成器，**没有**改动 `src/app/theme.css` 等文件（不在本工作包 write scope 内）。
> 后续接入的动作是「让 CSS 消费生成产物」，那一步要单独评估（改 CSS 会动到全站观感）。

## 2. Markdown AST 契约：一个 AST，两个渲染器

```
              ┌──────────────────────────────┐
model 输出 →  │ parseMarkdown(text): MdNode[]│  ← astContract.ts（纯 TS，无 DOM / 无 React）
              └──────────────┬───────────────┘
                             │
             ┌───────────────┴───────────────┐
             ▼                               ▼
   Web DOM renderer                 RN 原生 <Text>
   （today: src/services/markdown    （将来：同一份 MdNode[] 映射成
     /parse.ts + JSX，逐步迁到契约）    <View>/<Text> 树，不引 mdast）
```

契约里只有渲染真正需要的东西：节点类型、`key`（位置派生的稳定路径，如 `0.2.1`，可做增量 diff）、
`span`（原文字符区间，可做「光标钉末尾」）、以及每种节点自己的字段。**没有** `position` / `data.hName`
这类 mdast/DOM 专属概念，RN 侧 import 它不会被拖进浏览器依赖（测试里有一条源码级审计：
只允许 import `mdast` 类型与四个纯解析库，出现 `react` / `document` / `window` 即红）。

渲染器分工的边界（这条是红线）：

- **正文必须原生渲染**：段落、标题、列表、表格、代码块、强调、链接都由各平台的 native widget 渲染。
- **公式与图表允许隔离到 WebView**：KaTeX / Mermaid 这类库只有 Web 实现，把它们塞进一个
  尺寸受控、只承载那一块的 WebView 里是可以的。
- **不允许用「整页聊天记录」的 WebView 代替原生聊天页**：那会让滚动、选区、无障碍、
  键盘避让、流式插入全部退化，也等于放弃 RN 侧的性能与手势。公式/图表是**孤岛**，不是容器。

### 流式降级（模型输出到一半）

输入未完成时（围栏没闭合、`$$` 没闭合、`$` 没闭合），契约**不抛错**，而是：

- 给对应节点打 `partial: true`（`codeBlock` / `mathBlock` / `inlineMath`）；
- 在 `parseMarkdownDocument(text).degradations` 里给出 `{ kind, nodeKey, reason }`，
  渲染器据此决定「先按原文显示 / 关掉复制按钮 / 保留末尾光标」。

判定用的是词法近似（数定界符奇偶 + 看未闭合定界符是否落在该节点区间内），不参与解析结果本身。
`partial` 只在「该节点区间吃到文末、把未闭合定界符包在里面」时才置位——已闭合的公式后面跟一个孤立 `$$`，
不会把已经闭合的那个标成未完成（有用例守）。

## 3. 类型检查

本包在自己的 `tsconfig.json` 里 `extends` 根配置，但把 `lib` 收窄成 `["ESNext"]`、`types: []`：
一旦有人在 token / 生成器里写了 `document`、`window`、`localStorage`，`tsc` 直接报
“Cannot find name”，而不是等到 RN 运行时才炸。

```bash
npx tsc -p packages/design-tokens/tsconfig.json   # 本包（根 tsconfig 的 include 不含 packages/）
npx tsc --noEmit                                  # 全仓（含 src/services/markdown/astContract.ts）
node --import ./tests/helpers/injected.mjs tests/unit/w8-15-design-tokens-ast.test.mjs
```
