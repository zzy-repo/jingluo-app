/**
 * Android 平台身份注入（Issue #3）—— 让浏览器里的 `Platform.OS` 变成 `'android'`。
 *
 * ## 为什么是这一层
 *
 * 需求是「**同一份** UI 源码以 Android 平台身份跑在浏览器里」。业务/展示层只通过
 * `import { Platform } from 'react-native'` 感知平台：

 *   · `app/_layout.tsx:77`  `resolveMobilePlatform()` 按 `Platform.OS` 选 `'ios' | 'web' | 'android'`
 *   · `app/_layout.tsx:119` `Platform.OS === 'web' ? createWebHostPorts() : createNativeHostPorts()`
 *   · `apps/mobile/src/shell/useStartupUpdateGate.ts:31` 把 `Platform.OS` 交给更新门
 *   · `apps/mobile/src/presentation/chat/*` 按 `Platform.OS === 'ios'` 选键盘避让策略
 *
 * 因此只要在**模块解析层**把 `react-native` 换成本文件，上述分支全部自然走到 android，
 * 一个字符的业务代码都不用改（`src/features|services|infrastructure`、`apps/mobile/src/presentation`、
 * `packages/ui-native` 保持零改动，8085 的 Web 调试端与真机构建也都不受影响）。
 *
 * ## 为什么只替换「仓库内源码」的 `react-native`，不动 node_modules
 *
 * 替换是**按导入方**生效的（见 `metro.config.js` 的 `resolveRequest`）：只有
 * `apps/mobile/**`、`packages/ui-native/**`、根 `src/**` 这些仓库内源码拿到本文件；
 * `react-native-reanimated`、`react-native-worklets`、`expo-router`、`react-native-web` 自身
 * 仍然解析到真实的 `react-native-web`（`Platform.OS === 'web'`）。
 *
 * 这不是偷懒，而是必要条件：reanimated / worklets 4.x 的 Web 实现靠
 * `Platform.OS === 'web'` 判断「走 JS/Worklets web 版还是走 JSI 原生版」，把它们一起改口
 * 成 android 会去找不存在的原生模块，直接白屏。平台身份的「语义」只需要业务代码看见。
 *
 * ## 覆盖范围（只覆盖 Platform，其余原样 re-export）
 *
 * · `OS`            → `'android'`
 * · `select()`      → 先 `android`、再 `native`、最后 `default`（RN android 的取值顺序）
 * · `isTesting` / `Version` → 透传 react-native-web 的原值（不伪造 Android API level）
 * · 其余导出        → `export * from 'react-native-web'`，DOM 渲染链路完全不变
 *
 * 这里**不**伪造任何原生能力：`Platform.OS === 'android'` 只改变装配分支，
 * 分支背后的 expo-sqlite / expo-secure-store / expo-file-system 在浏览器里是否可用
 * 由它们自己决定（不可用就如实降级，见 Issue #3 交付说明第 6 条）。
 */
import { Platform as WebPlatform } from 'react-native-web'

/** Android 身份：只改 OS 与 select 的取值顺序。 */
const AndroidPlatform = {
  OS: 'android',
  select: (spec) => {
    if (spec === null || spec === undefined) {
      return undefined
    }
    if (spec.android !== undefined) {
      return spec.android
    }
    if (spec.native !== undefined) {
      return spec.native
    }
    return spec.default
  },
  get isTesting() {
    return WebPlatform.isTesting
  },
  get Version() {
    return WebPlatform.Version
  },
}

export * from 'react-native-web'
export { AndroidPlatform as Platform }

/**
 * ## 宿主能力标记（Issue #3）：把「平台身份」和「宿主能力」拆开
 *
 * 上面的 `Platform.OS === 'android'` 只回答**界面该按哪个平台表现**；它**不**回答
 * 「这台机器上有没有 expo-sqlite / expo-file-system / expo-secure-store 的原生实现」。
 * 8086 的失败正是这两件事被同一个判断绑住：`_layout.tsx:119` 用 `Platform.OS === 'web'`
 * 选宿主端口，身份一改成 android，浏览器就去真调 expo-sqlite，`journal_mode` 读回 `delete`
 * 而不是契约要的 `wal`，装配直接失败。
 *
 * 本文件只在 Web 打包链里被用到（`babel.config.js` 的 `injectAndroidPlatformIdentity`）
 * ⇒ 走到这里就说明**运行时是浏览器**，宿主能力就是 Web 那一套。因此在这里落一个宿主标记，
 * 让装配段读它而不是读平台身份：
 *
 *   · `'web'`    —— 浏览器调试端（8085 / 8086），用 `createWebHostPorts()`（memoryDriver + IDB/localStorage）；
 *   · 未声明     —— 真机构建（R NLAB APK 线不进这条打包链），装配段回落到 `Platform.OS`，
 *                   `Platform.OS === 'android'` ⇒ `createNativeHostPorts()`，行为与改动前**完全一致**。
 *
 * 只写标记，不伪造任何能力：标记成 `'web'` 只表示「这台宿主没有原生模块」，
 * 端口本身照样按真实可用性装配，缺什么就如实缺什么。
 */
if (typeof globalThis !== 'undefined' && globalThis.__JINGLUO_HOST__ === undefined) {
  globalThis.__JINGLUO_HOST__ = 'web'
}

// 自证标记（只读、无副作用）：便于在浏览器控制台/自动化里直接确认「业务代码看到的平台是 android」，
// 不用去翻 bundle。它读的就是上面那份 AndroidPlatform.OS，不是另外硬编码的字符串。
if (typeof globalThis !== 'undefined') {
  globalThis.__JINGLUO_PLATFORM__ = AndroidPlatform.OS
  globalThis.__JINGLUO_PLATFORM_SELECT__ = AndroidPlatform.select({
    android: 'android-branch',
    ios: 'ios-branch',
    native: 'native-branch',
    default: 'default-branch',
  })
}
