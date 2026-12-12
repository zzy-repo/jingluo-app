/**
 * Expo 应用配置（D06 单一真源：包名/应用名 ← config/appIdentity.json；版本 ← 根 package.json）。
 * 禁止在此硬编码包名/版本号；通过 cwd 向上定位仓库根以兼容 CJS/ESM 双形态加载。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import shared from './plugins/_shared.cjs'

type AppIdentity = {
  readonly applicationId: string
  readonly namespace: string
  readonly label: { readonly zh: string; readonly en: string }
}

type RootPackage = {
  readonly version: string
  readonly androidVersionCode: number
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T

const repoRoot = shared.findRepoRoot()
const identity = readJson<AppIdentity>(path.join(repoRoot, 'config', 'appIdentity.json'))
const rootPackage = readJson<RootPackage>(path.join(repoRoot, 'package.json'))

// RNLAB=1 仅用于实验包共存覆盖，默认路径始终读 config/appIdentity.json
const RNLAB_APPLICATION_ID = 'com.example.jingluo.rnlab'
const isRnlab = process.env.RNLAB === '1'
if (process.env.EXPO_PUBLIC_DUAL_SDK_LAB === '1' && !isRnlab) {
  throw new Error('dual-sdk-lab-requires-rnlab-build-identity')
}
const applicationId = isRnlab ? RNLAB_APPLICATION_ID : identity.applicationId

if (!identity.applicationId || !rootPackage.version || !rootPackage.androidVersionCode) {
  throw new Error('app.config.ts：身份或版本真源缺字段（applicationId / version / androidVersionCode）')
}

const launcherArtwork = './assets'

export default {
  name: identity.label.zh,
  slug: 'jingluo',
  scheme: 'jingluo',
  version: rootPackage.version,
  orientation: 'default',
  userInterfaceStyle: 'automatic',
  newArchEnabled: true,
  ios: {
    bundleIdentifier: applicationId,
    supportsTablet: true,
  },
  android: {
    package: applicationId,
    softwareKeyboardLayoutMode: 'resize',
    icon: `${launcherArtwork}/ic_launcher.png`,
    adaptiveIcon: {
      foregroundImage: `${launcherArtwork}/ic_launcher_foreground.png`,
      backgroundColor: '#0F162F',
    },
    versionCode: rootPackage.androidVersionCode,
  },
  plugins: [
    'expo-router',
    [
      'expo-splash-screen',
      {
        image: './assets/ic_launcher_foreground.png',
        imageWidth: 180,
        resizeMode: 'contain',
        backgroundColor: '#0F162F',
      },
    ],
    './plugins/withMobileCapabilities.ts',
    './plugins/withAndroidNativeModules.ts',
    './plugins/withCmakeObjectPathMax.js',
    './plugins/withCmakeStagingDir.js',
    './plugins/withJingluoProguardRules.js',
    './plugins/withArm64OnlyAbi.js',
    'react-native-quick-crypto',
    [
      './plugins/withSharedSourceBundleInputs.ts',
      { snippetPath: path.join(repoRoot, 'apps/mobile/plugins/android/shared-source-bundle-inputs.gradle') },
    ],
  ],
  experiments: { typedRoutes: true },
  extra: {
    eas: { configFile: 'eas.json' },
    identity: { source: 'config/appIdentity.json', namespace: identity.namespace, labelEn: identity.label.en },
  },
}
