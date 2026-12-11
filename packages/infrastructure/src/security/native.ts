/**
 * 原生安全存储（`expo-secure-store`：Android Keystore / iOS Keychain）的最小绑定。
 *
 * 为什么这个文件存在：`apps/mobile` 不许再直接 import 平台库（门禁 `MONO-PLATFORM-ISOLATION`
 * 只允许 `expo-secure-store` 出现在本文件），移动端拿到的应该是**端口对象**，而不是平台模块本身。
 * 收口前那一处（`presentation/accounts/expoSecureStoreKv.ts`）直接
 * `import { getItemAsync, setItemAsync, deleteItemAsync } from 'expo-secure-store'`，
 * 于是平台库在 app 里有一处无人看守的直连；本文件就是它搬进来的家。
 *
 * 只做三件事（`get` / `set` / `remove`）。三条「不做」写在这里，免得下一个人以为漏了：
 *   1. **不提供 keys()**：`expo-secure-store` 没有「列出所有 key」的 API，返回空数组等于假装
 *      「一个都没存过」。账号索引由上层（`secureSessionStore.ts` 的 `listAccountIds`）自己维护。
 *   2. **不截断超限值**：SecureStore 对单值有实现上限（约 2 KiB 量级），超限必须由上层在**写之前**
 *      失败。这里既不 slice 也不加省略号 —— 静默截断会把一个坏值写进 Keystore，之后读出来的是
 *      「看起来正常」的另一串字符。
 *   3. **不吞不可用**：模拟器没有硬件 Keystore、设备锁屏未解锁时，平台异常原样抛出，由上层翻译成
 *      `unavailable`；绝不返回 null 让调用方以为「还没存过」。
 *
 * 平台语义（如实写在代码里，不是承诺）：Android 上值由 Keystore 派生密钥加密后落 SharedPreferences；
 * iOS 走 Keychain（默认 `WHEN_UNLOCKED`）；卸载重装不一定清空，所以 `clearAccount` 仍是必须的显式动作。
 *
 * `expo-secure-store` 的 import **全仓只在本文件出现一处**（与 `filesystem/native.ts` 对
 * `expo-file-system` 同一纪律）。依赖注入：`module` 让单测喂替身，不传即用真模块；
 * 传 `null` 表示宿主没有这个能力 —— 每次调用都抛，不降级成内存存储。
 *
 * 真机 / 模拟器验证：**NOT_RUN**（本文件只有单测替身级证据，等级 L0）。
 */
import * as ExpoSecureStore from 'expo-secure-store'

/**
 * 键值安全存储端口：`get` / `set` / `remove`。
 *
 * 刻意只有三个方法 —— 这是 `apps/mobile` 的 `SecureKv` 与 `SecureStorePort` 的最小公共子集；
 * 端口越小，替身越难写出与真实现不一致的行为。
 */
export type SecureKvPort = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

/** 注入点：`expo-secure-store` 的模块形状（只写本端口用到的三个成员） */
export type NativeSecureStoreModule = {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

export type NativeSecureStoreOptions = {
  /** 缺省用真 `expo-secure-store`；`null` = 宿主没有这个能力（每次调用都抛） */
  module?: NativeSecureStoreModule | null
}

const defaultModule = ExpoSecureStore as unknown as NativeSecureStoreModule

/**
 * 真 `expo-secure-store` 模块的**唯一对外出口**（只暴露模块本身，不带任何键名 / 前缀 / 属性）。
 *
 * 为什么存在：`apps/mobile/src/infrastructure/platform/native/secureStoreNative.ts`（迁移完成标记 /
 * 全新安装标记所在的适配器，键 = `jingluo.secure.<key>`、带 keychainAccessible）搬进 apps/mobile 后，
 * 门禁 `MONO-PLATFORM-ISOLATION` 不允许它自己 import 平台库；它改为从这里取同一个模块实例。
 * 两份适配器**仍各自独立**：本文件的 `createNativeSecureStore` 无前缀无选项（登录会话），
 * 那一份有自己的前缀与默认 accessible —— 这里只共享「底层模块绑定」，一位键名 / 属性都没动。
 * 类型是 `unknown`：调用方自己按需收窄成它声明的窄接口，不把 SDK 类型漏出去。
 */
export const expoSecureStoreModule: unknown = ExpoSecureStore

/**
 * key 必须是非空字符串。SecureStore 对含冒号 / `@` 之类的 key 会抛平台异常，且各版本措辞不同；
 * 在这里先抛 TypeError（编程错误，不是介质故障），错误信息能直接定位到调用点。
 */
const assertKey = (key: unknown): string => {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError(`secure store key must be a non-empty string, got ${typeof key}`)
  }
  return key
}

/** 创建原生安全存储端口。缺省绑真 `expo-secure-store`；单测传 `module` 替身。 */
export const createNativeSecureStore = (
  options: NativeSecureStoreOptions = {}
): SecureKvPort => {
  const native = options.module === undefined ? defaultModule : options.module

  const requireModule = (): NativeSecureStoreModule => {
    if (native === null) {
      throw new Error('expo-secure-store module is not installed')
    }
    return native
  }

  return {
    get: (key) => requireModule().getItemAsync(assertKey(key)),
    set: (key, value) => requireModule().setItemAsync(assertKey(key), value),
    remove: (key) => requireModule().deleteItemAsync(assertKey(key)),
  }
}
