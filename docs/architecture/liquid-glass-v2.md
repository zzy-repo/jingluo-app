# 鲸落（Jingluo）Android 端 Liquid Glass 2.0 全量改造技术与构建指南

## 1. 改造背景与旧版 P0/P1 真机「零玻璃质感」根因复盘

针对此前本地 P0 + P1 版本在 Android 真机上呈现“灰白塑料实色块、与旧版扁平 UI 几乎无差别”的问题，结合真机截图、4 段动效录屏及全量代码逐行审计，定位并彻底根治了以下 **6 项核心病因**：

1. **三重白色叠层粉刷（Triple Whitewash）**：
   旧版 `glassSurfaceAdapter.tsx` 在浅色模式下给 `BlurView` 传入 `tint="light"`（自带约 70% 乳白遮罩），外层再叠一层 `rgba(255, 255, 255, 0.72)`（`tier2Tint`），同时壁纸默认透明度仅为 `20%`（叠加 80% 纯白遮罩），三重叠加后综合不透明度超过 92%，背板色彩与滚动文字几乎无法穿透。
2. **底部 98% 实色渐变遮挡墙掩埋悬浮感**：
   旧版 `ChatGlassViewport` 在 `bottomOverlay` 背后铺设了 `rgba(255, 255, 255, 0.98)` / `rgba(21, 21, 23, 0.98)` 的不透明渐变层，导致消息滚到底部先被实色墙吞没，输入舱下方的玻璃层只模糊了一片纯白/纯黑背景。
3. **缺少光学边缘向心折射与色散（Refraction & Chromatic Dispersion）**：
   对标站点 `liquidglass.onemorethink.dev` 的液态晶体感源自**中心低模糊高通透 + 边缘弧面法线向内压缩折射 + RGB 微色散 + 双对角菲涅尔（Fresnel）镜面亮边**。单纯高斯模糊只会产生平面磨砂雾化，不会有透镜厚度。
4. **扁平通栏几何形态未重构**：
   旧版顶栏 `ChatHeader` 仍是 `radius={0}` 的通栏直角横条加底部分割线；`ChatModeSwitch` 滑块只是浅蓝平面色块（`#e8edff`）；`ChatComposer` 内的功能开关是 `12dp` 方块，发送键是纯色扁平圆。
5. **抽屉、设置弹窗与菜单仍为 100% 实色背景**：
   `ChatDrawer`、`ChatSettingsSheet`、`Modal`、`Menu`、`SettingsDialogShell` 此前均使用不透明实色背景（或显式传入 `fallbackBackgroundColor={tokens.color.bgElevated}` 覆盖了玻璃回退色），且原生 `<Modal>` 弹出时底层主界面未联动模糊。
6. **默认无壁纸场景缺少环境折射光源**：
   在纯白 `#ffffff` 或纯黑 `#151517` 背景上，即使物理透镜完全透明也无色彩梯度可折射。

## 2. Liquid Glass 2.0 架构设计（三级光学渲染管线）

本次改造严格遵循仓库现有的模块边界（`@jingluo/ui-native` 零原生依赖、零平台身份字面量；`ChatWorkbench` / `ChatComposer` / `ChatHeader` 零 `useState(`），构建了从原生 GPU 着色器到跨平台光学组件的三级渲染架构：

| 渲染层级 | 触发条件 | 核心光学能力 |
| :--- | :--- | :--- |
| **Tier 3（旗舰光学透镜）** | Android 13+（API 33+）、同窗口、原生 `jingluo-native` 透镜就绪、未开启减弱动态 | `0.5x` 半分辨率双 `RenderNode` 离屏采样 + `1.68x～1.78x` 饱和度增强 + **单遍 AGSL 圆角矩形 SDF 边缘向心弯曲折射 + RGB 微色散 + 左上/右下双对角菲涅尔高光 + 按压中心凝胶折射光晕** |
| **Tier 2（高透实时毛玻璃）** | Android 12（API 31–32）、iOS，或未重编原生开发包时的 Android 12+ 降级 | 原生 `RenderNode` 硬件模糊提饱和 + Canvas 双对角菲涅尔亮边（或 `expo-blur` `tint="default"` 去粉刷高透模糊 + 双对角 `LinearGradient` 镜面边缘） |
| **Tier 1（拟真双对角冰霜）** | Android API 30 及以下、独立系统窗口 `<Modal>`、Web 预览或系统开启“减弱动态” | 高通透冰霜底色 + 左上迎光/右下内反射四边非对称菲涅尔亮框；Android 12+ 独立 `<Modal>` 打开时同步对主 Activity 内容层施加 `18dp` GPU `RenderEffect` 背景实时模糊 |

### 2.1 原生双 RenderNode + 单遍 AGSL SDF 透镜引擎（`apps/mobile/modules/jingluo-native`）

在不引入 `@shopify/react-native-skia` 重依赖的前提下，直接扩展项目既有的本地 Expo 原生模块 `jingluo-native`：

- **`LiquidGlassRegistry.kt`**：
  基于 `WeakReference` 与 `targetId` 解耦采样源（`LiquidGlassTargetView`）与悬浮透镜（`LiquidGlassLensView`）。仅当目标子树实际发生重绘（滚动、流式输出、壁纸切换）时按脏帧唤醒透镜，静止态 **0 GPU 额外开销**；同时提供 `setMainContentBackdropBlur` 供独立 `<Modal>` 弹层引用计数联动主窗口 GPU 模糊。
- **`LiquidGlassTargetView.kt`（模块名 `JingluoLiquidGlassTarget`）**：
  标记被折射采样的底层内容容器，配合 `activeCaptureDepth` 防止重入通知。
- **`LiquidGlassLensView.kt`（模块名 `JingluoLiquidGlassLens`）**：
  - **半分辨率 + 外扩采样（`CAPTURE_SCALE = 0.5f` + `outset`）**：离屏像素开销降低 **75%**，同时保证边缘向内折射采样时绝不越界裁黑边；
  - **自引用重入熔断（`isCapturingSelf`）**：录制 `target.draw(rec)` 期间严格跳过透镜自身，杜绝死循环；
  - **单遍 AGSL 圆角矩形 SDF 光学着色器（API 33+）**：在 GPU 内一次完成解析圆角矩形有向距离场（SDF）梯度法线、边缘平滑向心压缩折射（`uRefractionHeight`）、R/G/B 三通道差异采样色散（`uDispersion`）、左上 45° 主光源与右下 45° 内反射双波瓣菲涅尔亮框（`uRimIntensity`）及按压中心径向凝胶凸起光晕（`uPressProgress`）；
  - **文字绝对锐利**：折射层仅绘制背景，`super.dispatchDraw(canvas)` 在折射背板之上以 `1x` 原生分辨率绘制 React Native 子节点（文字、图标、输入框光标），正文与按钮字形 100% 锐利无重影。

### 2.2 双采样目标防重影机制（`chat-backdrop` vs `chat-primary`）

在 `ChatGlassViewport`（`apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx`）中建立了双层采样目标：
- **`chat-backdrop`**：仅包裹壁纸与环境辉光层，供位于列表内部的欢迎页 `ChatModeSwitch` 水滴滑块采样，避免滑块把自身上方的“快速 / 专家”前景文字一并采入折射背板产生重影，也从根源上杜绝 `expo-blur` 在 `BlurTargetView` 内部挂载 `BlurView` 引发的自引用死循环；
- **`chat-primary`**：包裹壁纸 + `FlashList` 消息流，供外层同级悬浮顶栏胶囊、底部输入舱、功能芯片、回底球与 Toast 实时折射滚动消息正文。

## 3. UI 几何形态、光学令牌与液态动效升级清单

1. **三岛悬浮胶囊顶栏（`ChatHeader.tsx`）**：
   - 移除 `radius={0}` 通栏直角顶栏与底部分割线，顶栏空白处完全透出下方滚动正文与壁纸；
   - **左岛**：`42×42dp` `clear` 水晶圆形菜单透镜球；
   - **中岛**：有会话标题时居中浮现 `38dp` 高 `clear` 胶囊药丸（保留双击回首条消息与无障碍动作），空欢迎页自动隐藏留白；
   - **右岛**：有会话时合并“新对话”与“聊天设置”为 `GlassButtonGroup` 联体双键水晶胶囊（中间内嵌 `1px × 18dp` 半透玻璃分隔线），无会话时收束为单颗圆形设置水晶球；全组件零 `useState(`，按压触发 Reanimated `pressSwellScale`（`1.05`）凝胶微膨胀与 AGSL 中心光晕。
2. **欢迎页内凹轨道 + 液态拉伸水滴分段器（`ChatModeSwitch.tsx`）**：
   - 轨道改为内凹半透磨砂槽（`recessedTrackBg` + 微暗内缘线）；
   - 选中滑块升级为浮起的 `clear` 水晶透镜水滴 + `glassLens` 浮空弥散投影；
   - 切换滑动途中依据弹簧实时位移差（`Math.abs(targetX - indicatorX)`）动态驱动水平液态拉伸与微收腰形变（峰值 `scaleX: 1.085, scaleY: 0.965`），落位后平滑弹性收束。
3. **四面悬空输入主舱、着色宝石蓝芯片与凝胶发送球（`ChatComposer.tsx` & `ChatWorkbench.tsx`）**：
   - 彻底删除底部 `0.98` 不透明渐变遮挡墙；当用户上滑浏览历史消息（`showJumpToBottom === true`）时自动淡出底部免责声明小字，消除滚动正文与免责声明的文字叠压；
   - 输入主舱采用 `28dp` 大圆角 `regular` 高透毛玻璃 + `glassCapsule` 深度弥散阴影 + 聚焦态蓝宝石微光边框；
   - 「深度思考」「智能搜索」升级为 `999` 全圆角胶囊芯片，选中态切换为 `tinted` 品牌宝石蓝着色玻璃（`#3964fe` / `#5686fe` 透光叠层 + 亮蓝菲涅尔高光边）；
   - 发送/停止键升级为 `38×38dp` `tinted` 宝石蓝玻璃球（`tintedOrbTint` + 左上弧形高光 + 按压 `1.07` 凝胶膨胀回弹）。
4. **回到底部水晶悬浮球（`ScrollToBottomButton.tsx`）**：
   - 升级为 `38dp` `clear` 强折射水滴球（配合 `hitSlop: 3` 保持 `44×44` 触控区）与按压凝胶微膨胀动效。
5. **流光预设壁纸与默认光学环境辉光（`ChatBackgroundLayer.tsx`、`sessionBackground.ts`、`ChatSettingsSheet.tsx`）**：
   - 新增专为液态玻璃调校的 **「流光（Aurora）」** 蓝紫冰晶多段渐变背景预设；
   - 在默认无壁纸（`kind === 'none'`）场景下渲染极克制的三光源 SVG 径向环境光晕（`AmbientGlassOrbs`），既保持正文对比度，又让所有透明玻璃胶囊在纯白/深色默认主题下也能折射出细腻的棱镜色泽。
6. **侧边抽屉、设置半屏抽屉与弹窗全面毛玻璃化（`ChatDrawer.tsx`、`ChatSettingsSheet.tsx`、`Modal.tsx`、`Menu.tsx`、`Toast.tsx`、`SettingsDialogShell.tsx`）**：
   - 移除 `Modal`、`Menu`、`Toast` 上写死的实色 `fallbackBackgroundColor` 覆盖，启用高透冰霜底色与四边非对称菲涅尔亮框；
   - `ChatDrawer` 升级为半透磨砂侧栏，「开启新对话」升级为凸起水晶胶囊，搜索框升级为内凹玻璃槽；
   - `Modal`、`Menu`、`ChatSettingsSheet` 接入 `useGlassModalBackdropEffect`，在 Android 12+ 上打开弹窗时自动对底层主界面施加 `18dp` GPU 实时模糊，关闭后自动释放。

## 4. 全量变更文件清单（共 27 个文件：新增 4 个，更新 23 个）

### 4.1 新增文件（4 个）
- `apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassRegistry.kt`
- `apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt`
- `apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt`
- `apps/mobile/modules/jingluo-native/src/LiquidGlassNativeViews.ts`

### 4.2 更新文件（23 个）
- `apps/mobile/modules/jingluo-native/expo-module.config.json`
- `apps/mobile/modules/jingluo-native/src/index.ts`
- `packages/ui-native/src/theme/tokens.ts`
- `packages/ui-native/src/components/GlassSurface.tsx`
- `packages/ui-native/src/components/ChatModeSwitch.tsx`
- `packages/ui-native/src/chat/ScrollToBottomButton.tsx`
- `packages/ui-native/src/components/Modal.tsx`
- `packages/ui-native/src/components/Menu.tsx`
- `packages/ui-native/src/components/Toast.tsx`
- `packages/ui-native/src/settings/SettingsDialogShell.tsx`
- `packages/ui-native/src/components/index.ts`
- `packages/ui-native/src/index.ts`
- `apps/mobile/src/shell/adapters/glassTierPolicy.ts`
- `apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx`
- `apps/mobile/src/shell/adapters/sessionBackground.ts`
- `apps/mobile/src/presentation/chat/ChatHeader.tsx`
- `apps/mobile/src/presentation/chat/ChatComposer.tsx`
- `apps/mobile/src/presentation/chat/ChatWorkbench.tsx`
- `apps/mobile/src/presentation/chat/ChatBackgroundLayer.tsx`
- `apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx`
- `apps/mobile/src/presentation/chat/ChatDrawer.tsx`
- `apps/mobile/app/index.tsx`
- `tests/unit/liquid-glass-p0-p1.test.mjs`

## 5. 静态门禁与自动化回归验证结果

在导出前已完成以下全量静态门禁、AST 编译与契约回归测试：

- **`check-mono-boundaries.mjs`**：扫描 942 个文件，`MONO-PLATFORM-ISOLATION 0/0`，新增违例 **0 处**；
- **`check-module-boundaries.mjs`**：扫描 15 个模块 / 1003 个源码文件 / 3130 条依赖边，违例 **0 处**；
- **`check-ui-layer-boundaries.mjs`**：`UI-PRES-LEAK: 0`、`UI-VM-PURE: 0`，新增违例 **0 处**（同时顺带清理了 `SettingsDialogShell.tsx` 原本的 1 处 `Platform.OS === 'web'` 宿主判断违例，总违例较基线减少 1 处）；
- **`@jingluo/ui-native` 四项源码静态守卫（`guards.ts`）**：对 `packages/ui-native/src` 全部组件文件执行 `scanTestIdSources`、`scanInteractiveTestIds`、`scanForbiddenDomApis`、`scanListImplementation`，违例 **0 处**；
- **`esbuild` 全量 TS/TSX 真实 AST 语法编译**：全部 22 个变更/新增 `.ts` / `.tsx` 文件 100% 编译通过；
- **关键历史回归测试修复与通过**：
  - 修复此前版本破坏的 `#285 / #292` 抽屉拖拽手势契约（`ChatWorkbench.tsx` 恢复 `<ChatDrawerDragRegion pan={pan} onHeightChange={handleDragRegionHeightChange}>`）；
  - `#206` / `#211` / `#234` 输入区芯片与附件面板测试、`#283` 抽屉虚拟化列表测试、`#184` 会话背景持久化测试（含新增 `aurora` 预设）与 `liquid-glass-p0-p1.test.mjs` 三级玻璃分级门禁全部通过。

## 6. 本地 Android 真机编译与验收操作步骤

> **重要提示**：由于本次在 `apps/mobile/modules/jingluo-native/android` 中新增了原生 Kotlin `RenderNode` + AGSL 着色器视图（`JingluoLiquidGlassTarget` 与 `JingluoLiquidGlassLens`），**仅刷 JS 热更新（Metro Fast Refresh）不会加载新原生视图**，首次运行必须重新编译一次 Android 原生安装包。

### 6.1 环境要求
- **Node.js**：`>= 22.0.0`（与项目根目录 `package.json` `engines.node` 一致）
- **JDK**：JDK 17 或 JDK 21
- **Android SDK**：`compileSdk 36`（项目 `apps/mobile/modules/jingluo-native/android/build.gradle` 默认配置），推荐在 **Android 13 / 14 / 15 / 16（API 33+）真机** 上体验完整 Tier 3 AGSL 边缘折射与色散效果

### 6.2 解压与安装依赖

```bash
# 1. 解压全量代码包（若要覆盖到现有 git 仓库，可将解压后的文件同步过去以保留你本地原有的 .git 历史）
unzip jingluo-android-liquid-glass-v2-full.zip -d jingluo-liquid-glass-v2
cd jingluo-liquid-glass-v2

# 2. 安装 Workspace 依赖
npm install
```

### 6.3 运行全量门禁与单元测试（Node 22+）

```bash
# 运行模块与 UI 分层门禁
node scripts/check-mono-boundaries.mjs
node scripts/check-module-boundaries.mjs

# 运行 Liquid Glass 2.0 分级门禁、抽屉手势与输入区契约测试
node --import ./tests/helpers/injected.mjs --test \
  tests/unit/liquid-glass-p0-p1.test.mjs \
  tests/unit/issue-285-drawer-swipe.test.mjs \
  tests/unit/session-background-184.test.mjs \
  tests/unit/chat-composer-206.test.mjs \
  tests/unit/issue-234-composer-search-label.test.mjs \
  tests/unit/issue-283-drawer-virtualization.test.mjs
```

### 6.4 编译并安装到 Android 真机

```bash
# 方式 A：通过 Expo CLI 重新编译原生模块并安装到已连接 USB 调试的安卓真机
cd apps/mobile
npx expo run:android --device

# 方式 B：如需直接用 Gradle 打包 Release / Debug APK
cd apps/mobile/android
./gradlew assembleDebug
# 生成 APK 路径：apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

### 6.5 真机视觉与动效验收清单

1. **三岛悬浮水晶顶栏**：进入任意长对话快速上下滑动，观察左上菜单球、中间会话标题胶囊、右上「新对话 + 设置」联体胶囊边缘将下方文字与壁纸产生弧形向心折射与微弱棱镜色散，胶囊之间空白处直接透出滚动消息。
2. **欢迎页水滴分段器**：在空会话欢迎页点击切换「快速 / 专家」，观察水晶滑块在滑动中段产生液态横向拉伸并在落位时Q弹收束，且滑块内无前景文字重影。
3. **四面悬空底部输入舱与宝石蓝控件**：在长对话中滚动正文，确认消息直接从 `28dp` 圆角输入舱下方通透滑过（无旧版底部白墙遮挡，且滚动途中底部免责声明自动淡出不叠字）；切换「深度思考 / 智能搜索」查看蓝宝石着色玻璃芯片，按住发送球与回底悬浮球体验凝胶微膨胀与中心触点光晕。
4. **「流光」壁纸与弹窗底层实时模糊**：点击右上角设置图标打开「聊天设置 -> 聊天背景」，确认弹出瞬间底层主聊天界面自动进入 GPU 背景模糊态；选择新增的 **「流光」** 预设并将背景淡化调至 `60%～75%`，体验最接近 `liquidglass.onemorethink.dev` 的液态晶体光学质感。


## 7. Liquid Glass 3.0 真机光学修正与全站扩展（基于 Vivo API 33 真机复盘）

针对首轮真机（API 33）截图与录屏暴露的光学瑕疵、动效曲线生硬及非主聊界面未同步升级问题，完成了以下全量修正与覆盖扩展：

1. **单层菲涅尔发丝描边（消除三重白边叠加与深色粗灰粉笔框）**：
   - 当原生光学背板（`liveBackdrop`）挂载时自动关闭 React Native 外层 `1dp` 四边描边（彻底消除 Android 四边圆角拼接产生的右半括号 `)` 伪影）；
   - AGSL 内部移除冗余白框叠加，统一由原生 Canvas 绘制单层 `0.85dp` 深浅色自适应双对角菲涅尔发丝高光（`darkMode` 感知），内侧回退层统一采用 `StyleSheet.hairlineWidth` 360° 闭合描边。
2. **$C^1$ 平滑圆角距离场与边缘渐变弯月面（消除 45° 折痕与输入舱顶底灰疤）**：
   - `LiquidGlassLensView.kt` 采用 `softMax` 平滑距离场与中心差分梯度法线（`smoothRoundBoxSdf`），消除解析 `sign(p)` 阶跃导致的 45° 对角法线折痕与水平灰带；
   - 增加外唇 `1.5dp` 平滑衰减（`lipTaper`）与微立体内凹暗部（`innerDepthShadow`），并将半透明胶囊的 Android `elevation` 收敛至 `2～3`，杜绝 Android 多边形灰黑 `SpotShadow` 阴影锥穿透透明玻璃中心。
3. **嵌套子玻璃防二次穿透（`surfaceScope="nested"`）与高对比度深色字色**：
   - 新增 `'nested'` 作用域（强制走高透菲涅尔冰晶层而不再重复采样 `chat-primary` 原始黑字底图），根除发送蓝球内部透出扭曲黑字及宝石蓝被洗成浅灰紫的问题；
   - 深色模式下选中态芯片与分段器文字提升至冰晶亮白蓝（`#dce8ff` / `#d8e6ff`）。
4. **GPU 硬件抖动流光环境层（消除 8-bit SVG 径向色带断层）**：
   - 将原 `react-native-svg` CPU 光栅化径向圆升级为 `expo-linear-gradient` 多角度硬件抖动极光层（`AmbientAuroraWash` / `useGlassAmbientBackdrop`），彻底消除欢迎页同心圆马赫带断层。
5. **四项物理动效升级**：
   - `ChatModeSwitch` 与 `AuthSegment` 水滴拉伸改为归一化行程钟形速度曲线 `4 * p * (1 - p)`（起止 `1.0x`，中点峰值横向拉伸 `1.145x` + 收腰 `0.945x`）；
   - 输入区芯片与发送球全面迁移至 Reanimated UI 线程弹簧微膨胀与蓝宝石充能插值；
   - `LiquidGlassRegistry.kt` 主窗口 `18dp` GPU 背景模糊接入 `ValueAnimator`（进入 `210ms` / 退出 `170ms`）丝滑呼吸过渡；
   - `ChatHeader` 中岛标题胶囊接入弹簧缩放渐显动效。
6. **全站其余界面与 `@jingluo/ui-native` 基础组件全覆盖**：
   - 基础组件：`SectionCard`、`SettingsDialogShell`、`Select`、`Input`、`Button`、`ChatBubble`（用户气泡冰晶蓝宝石渐变质感）、`CodeBlockCard`；
   - 聊天二级弹层：`ComposerModelPicker`、`AttachmentPanel`；
   - 全局透明模态栈与子页：`(main)/_layout.tsx`（接入 `RootModalGlassProvider` + `useGlassModalBackdropEffect`）、`SettingsScreen`、`ModelsScreen`、`WalletScreen`、`SourceSheet`；
   - 认证与独立会话页：`(auth)/_layout.tsx`、`AuthSegment`、`AuthGateParts`（登录 / 注册 / 找回密码 / 双重验证）、`(screen)/_layout.tsx`、`app/(screen)/sessions.tsx`。
