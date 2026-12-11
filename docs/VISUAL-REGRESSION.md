# 视觉回归保障机制

> 覆盖：**10 个用例 × 2 视口**（设置弹窗 / 聊天首屏 / 聊天抽屉 / 聊天设置 sheet / 设置三子页 /
> 登录 / 模型选择 / 深色设置弹窗），清单与逐条断言见第 6 节。
> 脚本：`scripts/visual-regression.mjs`（比对 / 重录）、`scripts/check-visual-baseline-approval.mjs`（审批门禁）。
> 基线：`tests/visual/baselines/<用例>/<视口>.png` + `meta.json`。

## 1. 为什么要它

`refactor/ui-modularization` 把设置弹层改退化了两次，两次都**不是逻辑写错**，而是没人盯着「弹层长什么样」：

| 退化 | 现象 | 数值 |
| --- | --- | --- |
| 外层 Stack 缺 `presentation: 'transparentModal'` | expo-router 默认铺 `rgb(242,242,242)` 不透明底，把遮罩和聊天页一起盖死 | 遮罩 `rgba(0,0,0,0.36)` 不可见 |
| `topGap` 取 `sheetTopGap(760)=152`，而文件其余度量以 `SETTINGS_DIALOG_TOP=88` 为原点 | 弹层整体下移、并矮 64dp | y/高 `152/608` → 应为 `88/672` |

单测只跑纯逻辑，e2e 只断言文本与路由，**看得见的那一层全靠人眼**。人眼只能看一次，所以把它变成一条命令。

## 2. 两条命令

```bash
# 比对（默认模式：永不写基线）
node scripts/visual-regression.mjs

# 只跑某个用例 / 某一档视口 / 列清单
node scripts/visual-regression.mjs --case=settings-dialog --viewport=390
node scripts/visual-regression.mjs --list

# 重录基线（本机；必须同时给 --i-have-reviewed）
node scripts/visual-regression.mjs --update-baseline --i-have-reviewed
```

被测地址默认 `http://127.0.0.1:8095`（可用 `--url=` 或 `VISUAL_APP_URL` 覆盖）。调试端挂了请先在本地启动 Expo Web 静态服务。环境不可用脚本直接 exit 2 并提示，不会对着空页面跑出「假绿」。

退出码：`0` 全绿 / `1` 有断言或像素差异 / `2` 用法或环境错误（含 CI 尝试更新基线）。

## 3. 判据：两层，分工明确

### 3.1 结构 / 数值断言（主判据）

用 Playwright 读真值，与 `meta.json` 的 `expect` 比。**不受字体渲染 / 抗锯齿 / GPU 光栅化影响**，
上面两次退化它都能直接说清差在哪。

| 断言 | 期望（390 / 360） | 读法 |
| --- | --- | --- |
| 路由 | `/settings` | `location.pathname` |
| 弹层顶边 `y` | `88` | `[data-testid=w8.settings.dialog]` 的 `getBoundingClientRect().y` |
| 弹层高度 | `672` / `672` | 同上 `.height`（Web 无导航条 inset；真机应为 648） |
| 内容内宽 | `视口 − 32`（358 / 328） | 滚动容器的 contentContainer：`clientWidth − paddingLeft − paddingRight` |
| 遮罩颜色 | `rgba(0, 0, 0, 0.36)` | 铺满视口的半透明层 `getComputedStyle().backgroundColor` |
| 遮罩可见 | 弹层上方最上层「上色层」= 遮罩 | `elementsFromPoint(vw/2, 20)` 的栈里第一个 `alpha > 0.05` 的底色（证明没被 `rgb(242,242,242)` 盖住） |
| 分组间距 | `24 ×4`（账户→应用→数据→公告→关于） | 五组标题父容器 rect 首尾相接 |
| 交互 | 子页切换后 URL 仍 `/settings` 且弹层不关；点 `×` 关闭；点遮罩关闭 | 逐步操作后数 `[data-testid=w8.settings.dialog]` 与 `location.pathname` |
| 抽屉遮罩颜色 | `rgba(0, 0, 0, 0.36)` | `w8.chat.siderMask` **父层**的 `backgroundColor`（mask 本体是透明可点层，量它是假透明） |
| sheet 遮罩颜色 | `rgba(0, 0, 0, 0.36)` | 扫描「铺满视口且 `0.05 < alpha < 0.95`」的层 —— sheet 的遮罩是 `pointerEvents="none"`，`elementsFromPoint` 里看不到它 |
| 底层页面可见 | 聊天页白底 `rgb(255, 255, 255)` | `elementsFromPoint(vw/2, 20)` 首个上色层，且面板顶边 > 20（证明遮罩下面是被放暗的聊天页，不是 shell 灰底） |
| 1px 分隔线 | 条数 ×2、左内缩 32 或 64 | `height ≤ 1.5 且 alpha > 0.02` 的元素（`rgba(0,0,0,0.04)` 这种很淡的线也算；阈值取 0.05 会全漏掉） |
| 文案存在且可量 | 如「今天有什么可以帮到你？」 | 可见叶子节点（`children.length === 0`）的 `textContent` + rect |

> 「弹层宽度 = 视口宽 − 32」在 Web 上的**真值形态**是：弹层通栏（390 = 视口宽），左右各 16 的内边距
> 落在内容区，于是内容内宽 = 358。断言按这个形态写，并把「内容内宽」这一项单独命名，避免误读成「弹层自己缩了 32」。

### 3.2 像素比对（辅判据）

整屏截图逐像素比，单通道差 `> 8` 记一处差异，阈值 **0.1%**（抗抗锯齿）。它抓结构断言覆盖不到的
东西：图标画错、文字被裁、颜色微调、整块元素消失。

两个已知噪声源，处理方式都写在脚本注释里：

- **dev 外壳区（左下角 60×90）**：Expo/Metro 注入的调试悬浮球是**工具链的**、不是产品 UI，且不是每次都在
  （实测 4 次运行出现 2 次），会盖住「关于」分组。只有这一块从**核心区**剔除，核心区仍是 0.1% 严格阈值；
  该区域的产品属性（分组位置 / 间距 / 内容内宽）由结构断言兜着。脚本每次都会打印被排除的像素数。
- **`#error-toast`**：Metro 错误提示层，截图前直接隐藏（并打印隐藏了什么）。

## 4. 「禁止未经批准更新基线」怎么落地（三道闸门）

1. **比对模式永不写基线**：写盘只有 `updateBaseline` 一个出口，入口先过 `assertWritable()`
   ——而它**只在 `opts.updateBaseline` 为真时才会被调用**，比对路径里没有任何 `writeFile`。
2. **`--update-baseline` 必须同时给 `--i-have-reviewed`**，否则 exit 2。这条参数的语义是
   「我看过这次差异，它确实是修复后的正确状态」，不是「让测试通过」。
3. **CI 里直接拒绝**：`process.env.CI` 非空 → exit 2，没有绕过开关。

另外三条配套（重录体验 + 事后可审计）：

- 重录时**断言照样跑**：实测值与 `expect` 不符就先打 `⚠ 基线会把错误状态锁进去` 并以 exit 1 结束，
  不让「先录进去再说」变成事实。
- 重录时打印**被替换的旧基线路径**与**引入它的 git sha / 日期 / message**（`git log -1 -- <基线文件>`），
  并要求 commit message 注明 `update visual baseline`。
- 期望值**漂移告警**：`meta.json` 的 `expect` 是权威，但与脚本内置默认值不一致时会 warning
  ——偷偷放宽期望值会被看见。

### 4.1 审批门禁：`scripts/check-visual-baseline-approval.mjs`

```bash
# CI / 事后核对
node scripts/check-visual-baseline-approval.mjs --range=origin/main..HEAD
# pre-commit（提交还没生成，message 必须显式给）
node scripts/check-visual-baseline-approval.mjs --staged --message "fix: 调整分组间距"
# 自测 / 演练
node scripts/check-visual-baseline-approval.mjs --files=tests/visual/baselines/settings-dialog/390.png,packages/ui-native/src/settings/SettingsDialogShell.tsx --message "fix: 间距"
```

规则：**一次提交同时改了 `tests/visual/baselines/**` 与生产代码（`src/` `apps/` `packages/`），
且 commit message 不含 `update visual baseline` → exit 1**。基线与生产代码不混改时放行（`--strict`
下改为任何基线变更都要 token）。拿不到 message 时 exit 2（不静默放行）。

### 4.2 更新基线的审批流程

1. 先跑**比对**，确认红的是「退化」还是「本次预期的视觉变更」；
2. 是预期变更 → 在 PR 描述里贴**旧图 / 新图 + 数值对照**（`--json` 可导出机器可读结果），拿到一次显式审批；
3. 本机 `--update-baseline --i-have-reviewed` 重录，`meta.json` 会记下 `gitCommit` / `generatedAt` / `gitDirty`；
4. 基线变更**单独一个提交**，message 用 `chore(visual): update visual baseline — settings-dialog 390/360 <新旧值>`；
5. reviewer 复核：只认「基线图 = 修复后的正确状态」，不认「基线图 = 当前跑出来的样子」。

## 5. 目录约定

```
tests/visual/
└── baselines/
    ├── settings-dialog/          # 一个用例一个目录
    │   ├── 390.png               # 390×760 正确状态截图（DPR 1）
    │   ├── 360.png               # 360×760
    │   └── meta.json             # 视口 / DPR / 生成时间 / git commit / 生成命令 / expect / 逐视口实测值
    ├── chat-home/                # 同上：10 个用例 × 2 视口 = 20 张图
    ├── chat-drawer/
    ├── chat-settings/
    ├── settings-appearance/
    ├── settings-general/
    ├── settings-account/
    ├── login/
    ├── models/
    └── settings-dialog-dark/
```

`meta.json` 字段：`case` `title` `priority` `generatedAt` `gitCommit` `gitCommitFull` `gitDirty`
`command` `appUrl` `dpr` `viewportHeight` `pixelChannelTolerance` `pixelDiffLimit` `expect` `measured`。
**逐视口的实测值在 `measured` 里**，`expect` 是断言唯一依据 —— 所以「`expect` 与实跑不符」会红，
而不是被悄悄改写成实测值。

## 6. 覆盖清单

### 6.1 已覆盖

10 个用例 × 2 视口（390、360）= 20 组基线。每组的判定都是「结构断言为主 + 像素比对为辅」，
且**至少一条交互断言**（点开 / 关闭 / 切换后状态真的变了）。

| 用例 | 路由 | 优先级 | 结构断言（都实测过） |
| --- | --- | --- | --- |
| `settings-dialog` | `/settings` | P0 | 弹层 y=88 / 高 672、内容内宽 = 视口−32、遮罩 `rgba(0,0,0,0.36)` 且盖在弹层上方、分组间距 ×4 = 24、× 关闭、点遮罩关闭、子页切换 URL 不变 |
| `chat-home` | `/` | P0 | 欢迎语文案且水平居中、分段控件两段同 y 等宽首尾相接、默认选中快速模式（底色 `rgb(232,237,255)`）、输入框 x=16 宽=视口−32 高 130 文本域 60、四个 chips 同行（文字 chip 94×34 间距 10、图标钮 34×34、底距 12、发送钮右距 12）、免责声明宽=视口−32 底距 14；交互：切专家 / 切回快速模式底色互换 |
| `chat-drawer` | `/`（点 ☰） | P0 | 抽屉宽 `min(300, 视口−48)`、贴左满高、遮罩铺满视口且底色画在 mask **父层**（`rgba(0,0,0,0.36)`）、遮罩压在聊天页之上、右侧留 ≥48 可点区、三个菜单项文案与位置；交互：点遮罩关闭 → 再点 ☰ 能重开 |
| `chat-settings` | `/`（点右上 ⚙） | P0 | sheet 铺满视口、面板上圆角 20 / 高 248 / 底边贴视口底、遮罩色、**sheet 上方带子最上色层 = 聊天页白底**（不是 shell 灰 `rgb(242,242,242)`）、两张行卡内缩 12 宽=视口−24 高 70/71 首尾相接、范围说明行存在；交互：× 关闭 → 再点能重开 |
| `settings-appearance` | `/settings/appearance` | P1 | 子页切换后 **URL 仍是 `/settings`**、弹层 y/高不变、返回钮存在、主题卡 82 高 / 按钮 40/38 高、1px 分隔线 ×2 左内缩 32 宽=视口−64；交互：返回→主页仍在弹层内、从主页再进子页返回钮回来 |
| `settings-general` | `/settings/general` | P1 | 同上骨架 + 语言行 56 高、三个 pill 40 高、分隔线 ×2 内缩 32 |
| `settings-account` | `/settings/account` | P1 | 三行各 56 高、分隔线 ×2 **内缩 64**、宽=视口−96（比卡片多缩一个图标位）、URL 仍是 `/settings` |
| `login` | `/login` | P1 | 表单容器 y=188、副标题文案、输入框内缩 29 宽=视口−58、邮箱→密码间距 62、提交钮 40 高宽=视口−32 内缩 16、密码→提交钮 26、「注册」「忘记密码？」都在；交互：点注册到 `/register`，返回回到 `/login` |
| `models` | `/models` | P1 | 三行各 56 高、宽=视口−16 内缩 8、相邻行顶边步进 57（行高 + 1px 线）、三行文案；交互：点返回离开 `/models` 回 `/settings`，列表卸载 |
| `settings-dialog-dark` | `/settings`（深色） | P2 | 复用 `settings-dialog` 的全部断言，遮罩换成 **`rgba(0,0,0,0.6)`**、弹层底色 `rgb(27,27,28)` |

深色档走**应用内真路径**切主题（设置 → 外观 → 深色 → 返回主页），不是给 context 塞
`colorScheme: 'dark'` —— 后者只改浏览器偏好，验不到应用自己的主题令牌（「暗色遮罩是 0.6」正是令牌决定的）。

### 6.2 待覆盖（按优先级；每项建成后同表下移）

| 待覆盖项 | 类型 | 优先级 | 备注 |
| --- | --- | --- | --- |
| 聊天页「有内容态」（一条问答气泡） | 核心页面 | P0 | 目前只固定了空态；气泡排版是最常被改动的部分 |
| 设置子页：语音 / 数据管理 / 公告 / 关于 | 核心页面 | P1 | 与已覆盖子页同骨架，照 `settingsSubpageCase()` 加一项即可 |
| 注册页独立基线 | 核心页面 | P1 | 现在只在 `login` 的交互里验「能到 `/register`」，没有固定注册表单本身 |
| 钱包（余额 / 流水） | 核心页面 | P2 | 数字宽度变化会引起排版抖动 |
| 加载态 / 错误态 / 空态（通用） | 关键交互 | P2 | 建议先做聊天页与模型列表两处 |

新增用例的做法：在 `scripts/visual-regression.mjs` 里往 `EXTRA_CASES` 加一项（`open` / `measure` /
`checks` / `interactions` / `defaults`），再 `--update-baseline --i-have-reviewed` 生成
`tests/visual/baselines/<用例>/`。**不要**为新用例复制一份脚本：
页面内读数助手统一走 `window.__vrH`（`addInitScript` 注入的 `rect` / `bgOf` / `alphaOf` /
`fullScrim` / `topPaint` / `leaves` / `ruleLines`），断言里给 `checks()`；不写 `checks` 才回落到
`buildChecks()`（那是 `settings-dialog` 专用）。

## 7. 已知限制

- **只测 Web（`127.0.0.1:8095` dev server）**，不是真机。真机弹层高度应为 648（有导航条 inset），
  Web 为 672；`meta.json` 记的是 Web 值，真机验收仍需 `adb` 取证（见 `docs/ISSUE-STANDARD.md`）。
- **dev 外壳区**（左下角 60×90）从像素比对中排除，原因见 3.2；这是唯一一处非全图严格比对的区域。
- **像素层对渲染环境敏感**（同机同 Chromium 稳定；换机器 / 换字号 / 换 GPU 可能整体漂移）。
  真出现跨机漂移，处理方式是「重录 + 审批」，**不是**调大阈值。
- **首启公告弹窗（`w8.announcements.popup`）是异步挂上来的**：`waitForSelector` 等到输入框时它
  往往还没出现，「点一轮就走」会漏掉它，随后所有点击都被它的遮罩拦住。聊天类用例因此走
  `settleFirstRun()`（等它出现 → 点掉 → 确认没了），而不是 `dismissFirstRunModals()`。
- **遮罩透明度不要量 testID 本体**：`w8.chat.siderMask` 是透明可点层，遮罩色画在它的父层
  （`Animated.View` 的 `opacity`）；聊天设置 sheet 的遮罩更是 `pointerEvents="none"`，
  `elementsFromPoint` 里**根本看不到它**。两处口径分别是「读父层 backgroundColor」与
  「扫描铺满视口的半透明层」，见 3.1 表。
- `chat-settings` 的底部面板没有 testID，只能按「sheet 后代里唯一有上圆角且高度 >100 的容器」
  认形状；哪天面板结构改了，这条会先红 —— 这是有意的（改结构本该重录）。

