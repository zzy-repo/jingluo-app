// [layer: unit | dependencies: local Expo config plugin; no Gradle/device]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import plugin from '../../apps/mobile/plugins/withArm64OnlyAbi.js'

const { applyAbiGradle, applyArchProperty, resolveTargetAbi } = plugin
const arm64 = 'arm64-v8a'
const x64 = 'x86_64'
const appGradle = `apply plugin: 'com.android.application'
android {
    defaultConfig {
        applicationId 'com.example.jingluo.rnlab'
    }
    packagingOptions {
        jniLibs {
            useLegacyPackaging false
        }
    }
}
`
const abiProperty = (value) => ({ type: 'property', key: 'reactNativeArchitectures', value })
const jniExcludes = (contents) => [...contents.matchAll(/exclude 'lib\/([^/]+)\/\*\*'/g)]
  .map(([, abi]) => abi).sort()

function assertAligned(contents, abi, excluded) {
  assert.deepEqual([...contents.matchAll(/abiFilters '([^']+)'/g)].map(([, entry]) => entry), [abi])
  assert.deepEqual(jniExcludes(contents), excluded.slice().sort())
  assert.ok(contents.includes(`rootProject.findProperty('reactNativeArchitectures') != '${abi}'`))
  assert.ok(contents.includes(`project.findProperty('reactNativeArchitectures') != '${abi}'`))
  assert.match(contents, /throw new GradleException\('Android ABI mismatch:/)
  assert.match(contents, /applicationId 'com\.example\.jingluo\.rnlab'/)
  assert.match(contents, /useLegacyPackaging false/)
}

test('default and RNLAB without an explicit ABI preserve the ARM64 release path', () => {
  for (const env of [{}, { RNLAB: '1' }]) {
    const abi = resolveTargetAbi(env)
    assert.equal(abi, arm64)
    assert.deepEqual(applyArchProperty([abiProperty(x64)], abi), [abiProperty(arm64)])
    const generated = applyAbiGradle(appGradle, abi)
    assertAligned(generated, arm64, [x64, 'x86', 'armeabi-v7a'])
    assert.doesNotMatch(generated, /beforeVariants|variantBuilder\.enable/)
  }
})

test('explicit x86_64 RNLAB keeps only x86_64 JNI and disables every non-Debug variant', () => {
  const abi = resolveTargetAbi({ RNLAB: '1', JINGLUO_ANDROID_DEBUG_ABI: x64 })
  assert.equal(abi, x64)
  assert.deepEqual(applyArchProperty([], abi), [abiProperty(x64)])
  const generated = applyAbiGradle(appGradle, abi)
  assertAligned(generated, x64, [arm64, 'x86', 'armeabi-v7a'])
  assert.match(generated, /beforeVariants\(selector\(\)\.all\(\)\) \{ variantBuilder ->\s*if \(variantBuilder\.buildType != 'debug'\) \{\s*variantBuilder\.enable = false/)
})

test('no implicit x86_64 production mode, multi-ABI mode, nor unsupported ABI typo', () => {
  assert.throws(() => resolveTargetAbi({ JINGLUO_ANDROID_DEBUG_ABI: x64 }), /requires RNLAB=1/)
  for (const abi of ['x86', 'arm64-v8a,x86_64', 'x86_64 ']) {
    assert.throws(() => resolveTargetAbi({ RNLAB: '1', JINGLUO_ANDROID_DEBUG_ABI: abi }), /must be x86_64 or unset/)
  }
})

test('reapplying a profile is idempotent; switching replaces existing settings and guard', () => {
  const release = applyAbiGradle(appGradle, arm64)
  const emulator = applyAbiGradle(appGradle, x64)
  assert.equal(applyAbiGradle(release, arm64), release)
  assert.equal(applyAbiGradle(emulator, x64), emulator)
  assert.equal(applyAbiGradle(release, x64), emulator)
  assert.equal(applyAbiGradle(emulator, arm64), release)
  const existing = { type: 'property', key: 'newArchEnabled', value: 'true' }
  assert.deepEqual(applyArchProperty([existing, abiProperty(arm64), abiProperty(x64)], x64), [existing, abiProperty(x64)])
})

test('missing or broken template anchors fail loudly rather than emitting partial ABI rules', () => {
  assert.throws(() => applyAbiGradle('android {}', x64), /defaultConfig/)
  assert.throws(() => applyAbiGradle('android {\n  defaultConfig {}\n}', x64), /packagingOptions\.jniLibs/)
  assert.throws(() => applyAbiGradle(appGradle + '// >>> JINGLUO_ANDROID_ABI_GUARD >>>\n', x64), /incomplete generated Gradle block/)
})
