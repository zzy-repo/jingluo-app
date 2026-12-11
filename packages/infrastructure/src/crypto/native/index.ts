/**
 * `@jingluo/infrastructure` 的原生加密切片（S02）公开入口。
 *
 * 三条导出，各自对应一个真实问题：
 *   · {@link createNativeBackupCrypto} —— 把 `BackupCryptoPort` 换成原生实现（格式不变）；
 *   · {@link createNativeAesGcmEngine} —— 只换引擎、不换端口（给已经持有端口的调用方）；
 *   · {@link createSecureStoreKeyPorts} —— 设备内密钥记录的 SecureStore 端口适配。
 *
 * 本切片**不 import 任何平台库**：`react-native-quick-crypto` 与 `expo-secure-store` 都由装配层
 * 注入（见 `apps/mobile/src/shell/adapters/*`），这样它既能被 Node 单测直接驱动，
 * 也不会把原生模块拖进不相关的包（MONO-PLATFORM-ISOLATION）。
 */
export {
  createNativeAesGcmEngine,
  NODE_CRYPTO_HOST_ID,
  REACT_NATIVE_QUICK_CRYPTO_HOST_ID,
  type NativeAesGcmHost,
  type NodeLikeCryptoApi,
} from './nativeGcmEngine.js'

export { createNativeBackupCrypto, type NativeBackupCryptoOptions } from './nativeBackupCrypto.js'

export {
  BACKUP_KEY_STORE_KEY,
  BACKUP_KEY_STORE_KEY_V1,
  createMigratingSecureStoreKeyPorts,
  createSecureStoreKeyPorts,
  migrateBackupKeyRecord,
  removeStoredKey,
  type BackupKeyRecordValidator,
  type BackupKeyStoreMigrationResult,
  type BackupKeyStoreMigrationStatus,
  type SecureStoreKeyMigrationPorts,
  type SecureStoreKeyMigrationPortsOptions,
  type SecureStoreKeyPortsOptions,
  type SecureStoreLike,
} from './secureStoreKeyPorts.js'
