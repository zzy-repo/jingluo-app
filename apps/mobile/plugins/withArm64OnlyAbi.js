/**
 * Expo prebuild：默认仅保留 arm64-v8a；显式 RNLAB=1 JINGLUO_ANDROID_DEBUG_ABI=x86_64 时生成 x86_64 Debug-only 工程。
 * 不变量：reactNativeArchitectures、NDK abiFilters 与 jniLibs exclude 必须保持同一 ABI。
 */
const { createRunOncePlugin, withAppBuildGradle, withGradleProperties } = require('expo/config-plugins');
const { upsertSentinelBlock } = require('./_shared.cjs');

const ABI_PROPERTY = 'reactNativeArchitectures';
const TARGET_ARCH = 'arm64-v8a';
const DEBUG_ARCH = 'x86_64';
const SUPPORTED_ANDROID_ABIS = [TARGET_ARCH, DEBUG_ARCH, 'x86', 'armeabi-v7a'];

const ABI_SENTINEL = 'JINGLUO_ABI_ARM64_ONLY';
const EXCLUDES_SENTINEL = 'JINGLUO_ABI_ARM64_ONLY_EXCLUDES';
const GUARD_SENTINEL = 'JINGLUO_ANDROID_ABI_GUARD';

function resolveTargetAbi(env) {
  const requested = env.JINGLUO_ANDROID_DEBUG_ABI;
  if (!requested) return TARGET_ARCH;
  if (requested !== DEBUG_ARCH) {
    throw new Error('[withArm64OnlyAbi] JINGLUO_ANDROID_DEBUG_ABI must be x86_64 or unset');
  }
  if (env.RNLAB !== '1') {
    throw new Error('[withArm64OnlyAbi] x86_64 Debug requires RNLAB=1');
  }
  return DEBUG_ARCH;
}

const markersOf = (sentinel) => ({
  begin: `// >>> ${sentinel} >>>`,
  end: `// <<< ${sentinel} <<<`,
  incompleteError: `[withArm64OnlyAbi] incomplete generated Gradle block: ${sentinel}`,
});

function injectAbiFilters(contents, abi = TARGET_ARCH) {
  const updated = upsertSentinelBlock(contents, {
    ...markersOf(ABI_SENTINEL),
    indent: '        ',
    body: `        ndk {\n            abiFilters '${abi}'\n        }`,
    anchor: /(^|\n)([ \t]*)defaultConfig[ \t]*\{/,
  });
  if (updated === null) {
    throw new Error('[withArm64OnlyAbi] app/build.gradle 里找不到 defaultConfig 块，无法注入 abiFilters');
  }
  return updated;
}

function injectPackagingExcludes(contents, abi = TARGET_ARCH) {
  const body = SUPPORTED_ANDROID_ABIS.filter((entry) => entry !== abi)
    .map((entry) => `            exclude 'lib/${entry}/**'`)
    .join('\n');
  const updated = upsertSentinelBlock(contents, {
    ...markersOf(EXCLUDES_SENTINEL),
    indent: '            ',
    body,
    anchor: /(packagingOptions\s*\{[\s\S]*?jniLibs\s*\{)/,
  });
  if (updated === null) {
    throw new Error('[withArm64OnlyAbi] app/build.gradle 里找不到 packagingOptions.jniLibs 块，无法注入 ABI 排除规则');
  }
  return updated;
}

function injectAbiGuard(contents, abi) {
  const guard = `// CLI property overrides must not diverge from the generated NDK/packaging ABI.
if (rootProject.findProperty('${ABI_PROPERTY}') != '${abi}' || project.findProperty('${ABI_PROPERTY}') != '${abi}') {
    throw new GradleException('Android ABI mismatch: expected ${ABI_PROPERTY}=${abi}. Remove overrides or regenerate via Expo prebuild.')
}`;
  const debugOnly = `

// The RNLAB x86_64 project must not produce release (or other non-Debug) artifacts.
androidComponents {
    beforeVariants(selector().all()) { variantBuilder ->
        if (variantBuilder.buildType != 'debug') {
            variantBuilder.enable = false
        }
    }
}`;
  return upsertSentinelBlock(contents, {
    ...markersOf(GUARD_SENTINEL),
    body: guard + (abi === DEBUG_ARCH ? debugOnly : ''),
  });
}

function applyArchProperty(properties, abi = TARGET_ARCH) {
  let found = false;
  const next = properties.flatMap((item) => {
    if (item.type !== 'property' || item.key !== ABI_PROPERTY) return [item];
    if (found) return [];
    found = true;
    return [{ ...item, value: abi }];
  });
  if (!found) next.push({ type: 'property', key: ABI_PROPERTY, value: abi });
  return next;
}

function applyAbiGradle(contents, abi = TARGET_ARCH) {
  return injectAbiGuard(injectPackagingExcludes(injectAbiFilters(contents, abi), abi), abi);
}

const withArm64OnlyAbi = (config) => {
  const abi = resolveTargetAbi(process.env);
  config = withGradleProperties(config, (cfg) => {
    cfg.modResults = applyArchProperty(cfg.modResults, abi);
    return cfg;
  });
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error(`[withArm64OnlyAbi] 只支持 Groovy 版 app/build.gradle，当前是 ${cfg.modResults.language}`);
    }
    cfg.modResults.contents = applyAbiGradle(cfg.modResults.contents, abi);
    return cfg;
  });
};

module.exports = createRunOncePlugin(withArm64OnlyAbi, 'withArm64OnlyAbi', '1.3.0');
module.exports.resolveTargetAbi = resolveTargetAbi;
module.exports.applyAbiGradle = applyAbiGradle;
module.exports.applyArchProperty = applyArchProperty;
module.exports.injectAbiFilters = injectAbiFilters;
module.exports.injectPackagingExcludes = injectPackagingExcludes;
module.exports.SENTINELS = { ABI_SENTINEL, EXCLUDES_SENTINEL, ABI_PROPERTY, TARGET_ARCH };
