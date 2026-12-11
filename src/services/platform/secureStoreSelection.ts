/**
 * SecureStorePort 的**生产后端选择**（W4-G）。
 *
 * 先把话说明白（这是 W4-G 的验收口径，不许含糊）：
 *
 * **今天只有一种可用介质 —— WebView 的 localStorage。**
 * - `package.json` 只有 `@capacitor/{browser,android,cli,core}`，没有任何 secure-storage /
 *   encrypted-preferences 插件；`android/` 侧也没有 Keystore / EncryptedSharedPreferences 实现
 *   （P3-d 盘点 `audit/p3d-secrets-inventory.md` 第一节已核，全仓零处）。
 * - 所以 `createWebSecureStore()` 就是今天的全部现实：它把值写进 `chat-demo:secure:*`，
 *   **位置换了一个 key，介质还是那个明文磁盘文件**。
 *
 * 因此：**Web 环境下这不是加密，只是换了个存储位置。** 任何「读得到 App 私有目录」的路径
 * （root / 备份提取 / 调试通道）今天依旧拿得到 Key 明文；`allowBackup="true"` 的 Auto Backup
 * 也依旧可以把它的宿主文件整份带走。真正的提升只有一条路：写一个原生适配器
 * （Android Keystore / iOS Keychain），把 {@link SecureBackend.protection} 置成 `'os-protected'`。
 * 本机没有真机，也没有原生实现，那条路 **BLOCKED**（见 `02-交付台账/.../evidence/w4-g-report.md`）。
 *
 * 为什么**不**顺手加一个 cipher（WebCrypto AES-GCM）：密钥总得放在某处，而这个应用没有用户口令 /
 * PIN 可派生，密钥只能放回同一个 localStorage —— 那种「加密」挡不住任何能读到文件的人，
 * 却极易被下一个人读成「Web 端已经加密了」。宁可不做，也不给退化披一层加固的外衣。
 *
 * 原生适配器落地时要满足的形状（把这个缺口写死在这里，免得下一个 WP 重新想一遍）：
 *
 *     port: SecureStorePort        // get / set / remove / keys 四个方法，失败一律 SecureStoreError
 *     protection: 'os-protected'   // ← 这一步才让 secureCredential 停写明文镜像
 *     name: 'android-keystore' | 'ios-keychain'
 */
import type { SecureBackend } from './secureCredential.js'
import { createWebSecureStore, type StorageLike } from './secureStoreWeb.js'

/** 安全存储的命名空间：`chat-demo:secure:api-key`。改动它会丢掉已迁移的凭据，别动。 */
export const SECURE_STORE_PREFIX = 'chat-demo:secure:'

/**
 * 今天的唯一后端：WebView localStorage 换 key 存放。
 *
 * `storage` 由调用方注入（`apiConfig.ts` 是配置层唯一的宿主能力入口，见它的 `read`/`write`），
 * 这样本文件不直接取全局，Node 单测可以塞内存实现。`null` = 宿主没有可用存储
 * （无痕 / 分区存储被拒）：端口的所有操作会报 `unavailable`，由 secureCredential 失败关闭。
 */
export const createWebLocalSecureBackend = (storage: StorageLike | null): SecureBackend => ({
  port: createWebSecureStore({ storage, prefix: SECURE_STORE_PREFIX }),
  protection: 'plain-storage',
  name: 'web-local-storage',
})
