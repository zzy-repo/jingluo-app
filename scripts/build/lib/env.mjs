/**
 * env.mjs —— 构建环境的解析与只读探测（Issue #7 的 env-init 底座）。
 *
 * 生效顺序与 build-apk.sh 第 0 节完全一致，**别在这里发明第四种规则**：
 *   同名环境变量 > build.env > 兜底候选（本机确实存在的常见路径）
 * 每条取值都记下来源（cli / env / build.env / candidate / not-found），
 * env-init 的 JSON 里能直接看出「这个 JAVA_HOME 是谁给的」。
 *
 * 全部只读：不写 build.env、不写 local.properties、不装任何东西。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { exists, freeBytes, gradleWrapperVersion, handoff, listSubdirs, P, readHandoff, readRootPackage } from './paths.mjs';
import { findExecutable, probe } from './exec.mjs';

/** 与 build-apk.sh / package.json engines 对齐的硬门槛 */
export const REQUIRED = { javaMajor: 21, nodeMajor: 22 };

/** 本机常见兜底候选（顺序即优先级） */
const JAVA_CANDIDATES = ['D:/android-tools/jdk-21.0.13+9', 'D:/android-tools/jdk-21', 'C:/Program Files/Java/jdk-21'];
const SDK_CANDIDATES = ['D:/Android_SDK', 'D:/android-sdk', 'C:/Android/Sdk'];

/** 解析 KEY=VALUE 形式的 build.env；`~` 展开成用户目录；不解释 shell 语法（那是脚本的事） */
export function readBuildEnvFile(file = P.buildEnv) {
  const out = { present: false, file, values: {} };
  if (!exists(file)) return out;
  out.present = true;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    value = value.replace(/^~(?=$|[\\/])/, process.env.USERPROFILE || process.env.HOME || '~');
    out.values[key] = value;
  }
  return out;
}

/** 环境变量 / build.env / 兜底候选 三选一，并记录来源 */
function resolveWith({ flagValue, envKey, buildEnv, candidates }) {
  if (flagValue) return { value: flagValue, source: 'cli' };
  if (process.env[envKey]) return { value: process.env[envKey], source: 'env' };
  if (buildEnv.values[envKey]) return { value: buildEnv.values[envKey], source: 'build.env' };
  const hit = candidates.find((candidate) => exists(candidate));
  return hit ? { value: hit, source: 'candidate' } : { value: null, source: 'not-found' };
}

/** JDK 根目录（含 bin/java） */
export function resolveJavaHome(ctx = {}) {
  const buildEnv = readBuildEnvFile();
  const resolved = resolveWith({
    flagValue: ctx.javaHome || ctx.flags?.['java-home'],
    envKey: 'JAVA_HOME',
    buildEnv,
    candidates: JAVA_CANDIDATES,
  });
  const home = resolved.value;
  const javaBin = home ? findExecutable(path.join(home, 'bin', 'java')) : null;
  return { home, source: resolved.source, javaBin, ok: Boolean(home && javaBin) };
}

/** Android SDK 根目录 */
export function resolveAndroidHome(ctx = {}) {
  const buildEnv = readBuildEnvFile();
  const resolved = resolveWith({
    flagValue: ctx.androidHome || ctx.flags?.['android-home'],
    envKey: 'ANDROID_HOME',
    buildEnv,
    candidates: SDK_CANDIDATES,
  });
  const home = resolved.value || process.env.ANDROID_SDK_ROOT || null;
  return { home, source: resolved.source, ok: Boolean(home && exists(home)) };
}

/**
 * build-tools 档位：**必须钉住**（build-apk.sh 的硬闸门：不许通配取最大版本，
 * 否则装了新 build-tools 就静默换了 aapt2，人工核对与实际出包不是同一档）。
 *
 * 结论来源唯一化：env-init 把解析结果写进 env.json，之后 package / verify 默认**沿用那份**
 * （`opts.fromEnvJson !== false`），只有显式钉住（--build-tools / BUILD_TOOLS_VERSION / build.env）
 * 才能改口径。这样「env-init 说用 37.0.0，verify 却按 36.0.0 调 aapt2」这种漂移不可能发生。
 * 返回值里的 `source` 就是这句话的证据。
 */
export function resolveBuildTools(ctx = {}, opts = {}) {
  const buildEnv = readBuildEnvFile();
  const sdk = resolveAndroidHome(ctx);
  const root = sdk.home ? path.join(sdk.home, 'build-tools') : null;
  const installed = root ? listSubdirs(root) : [];
  const pinned =
    ctx.buildTools ||
    ctx.flags?.['build-tools'] ||
    process.env.BUILD_TOOLS_VERSION ||
    buildEnv.values.BUILD_TOOLS_VERSION ||
    null;
  // env-init 的结论（交接通道：env.json）。env-init 自己解析时传 fromEnvJson:false，避免自我引用。
  const envJsonVersion =
    opts.fromEnvJson === false ? null : readHandoff(handoff(ctx.workDir).envJson)?.resolved?.buildToolsVersion || null;
  const highest = installed.length ? installed[installed.length - 1] : null;
  const chosen = pinned || envJsonVersion || highest;
  const source = pinned ? 'explicit' : envJsonVersion ? 'env.json' : highest ? 'highest' : 'none';
  const dir = root && chosen ? path.join(root, chosen) : null;
  return {
    root,
    installed,
    pinned,
    envJsonVersion,
    source,
    highest,
    chosen,
    dir,
    aapt2: dir ? findExecutable(path.join(dir, 'aapt2')) : null,
    ok: Boolean(dir && exists(dir)),
    pinnedOk: Boolean(pinned && installed.includes(pinned)),
  };
}

/** 清单：platforms / ndk / platform-tools / cmdline-tools */
export function surveySdk(androidHome) {
  if (!androidHome || !exists(androidHome)) {
    return { root: androidHome, exists: false, platforms: [], ndk: [], adb: null, cmdlineTools: null };
  }
  return {
    root: androidHome,
    exists: true,
    platforms: listSubdirs(path.join(androidHome, 'platforms')),
    ndk: listSubdirs(path.join(androidHome, 'ndk')),
    adb: findExecutable(path.join(androidHome, 'platform-tools', 'adb')),
    cmdlineTools: exists(path.join(androidHome, 'cmdline-tools', 'latest'))
      ? path.join(androidHome, 'cmdline-tools', 'latest')
      : null,
  };
}

/** 真跑一次 `java -version` 读主版本；dry-run 时不执行，返回 major:null */
export function probeJavaMajor(ctx, javaBin) {
  if (!javaBin) return { executed: false, major: null, raw: '', ok: false };
  const result = probe(ctx, javaBin, ['-version'], { label: 'java -version' });
  const raw = `${result.stdout}\n${result.stderr}`.trim();
  const match = raw.match(/version "(\d+)(?:\.(\d+))?/);
  let major = null;
  if (match) {
    major = Number(match[1]);
    if (major === 1 && match[2]) major = Number(match[2]); // 1.8.0_392 这种老式版本号
  }
  return { executed: result.executed, major, raw: raw.split(/\r?\n/)[0] || '', ok: Boolean(major) };
}

function readLocalProperties(androidDir) {
  const file = path.join(androidDir, 'local.properties');
  if (!exists(file)) return null;
  const match = fs.readFileSync(file, 'utf8').match(/^\s*sdk\.dir\s*=\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

/** 平台对应的 Gradle：wrapper 声明的版本 + gradlew 启动脚本 */
export function surveyGradle(platform) {
  const dir = platform === 'rn' ? P.mobileAndroid : P.legacyAndroid;
  return {
    androidDir: dir,
    androidDirExists: exists(dir),
    wrapperVersion: gradleWrapperVersion(dir),
    gradlew: findExecutable(path.join(dir, 'gradlew'), ['.bat', '']),
    localGradleHome: process.env.GRADLE_HOME || null,
    sdkFromLocalProperties: readLocalProperties(dir),
  };
}

/** 构建时给子进程的 env：JAVA_HOME / ANDROID_HOME / PATH 一律显式给，不靠调用者 shell */
export function buildToolEnv(javaHome, androidHome, extra = {}) {
  const env = { ...process.env, ...extra };
  if (javaHome) {
    env.JAVA_HOME = javaHome;
    env.PATH = [path.join(javaHome, 'bin'), env.PATH].filter(Boolean).join(path.delimiter);
  }
  if (androidHome) {
    env.ANDROID_HOME = androidHome;
    env.ANDROID_SDK_ROOT = androidHome;
  }
  return env;
}

/** 磁盘门槛：实测剩余空间 vs 声明要求 */
export function probeDisk(target, minMb) {
  const bytes = freeBytes(target);
  const freeMb = bytes === null ? null : Math.round((bytes / 1024 / 1024) * 10) / 10;
  return {
    target,
    freeBytes: bytes,
    freeMb,
    minMb,
    ok: freeMb === null ? null : freeMb >= minMb, // null = 探测不到，不算失败
  };
}

/** node 主版本 */
export function nodeMajor() {
  return { version: process.versions.node, major: Number(String(process.versions.node).split('.')[0]) };
}

/** 本机 pnpm 的固定入口（corepack 分发的那份）。可用 PNPM_COREPACK_JS 覆盖。 */
const DEFAULT_PNPM_JS = 'C:/Users/gzb/AppData/Local/pi-node/current/node_modules/corepack/dist/pnpm.js';

/**
 * pnpm 一律走 corepack 的那份 js（本机 PATH 里没有可用 pnpm）。
 * 返回 `{command, prefix, source}`：command 是 node，prefix 是 pnpm.js 的绝对路径。
 */
export function resolvePnpm() {
  const candidate = process.env.PNPM_COREPACK_JS || DEFAULT_PNPM_JS;
  if (exists(candidate)) {
    return { command: process.execPath, prefix: [candidate], source: 'corepack', ok: true, entry: candidate };
  }
  return { command: 'pnpm', prefix: [], source: 'PATH', ok: false, entry: null };
}

/**
 * 解析 RN 侧 @expo/cli 的入口 js（与 scripts/build-android.mjs 同一套解析方式：
 * expo/package.json → 它依赖的 @expo/cli/package.json → bin 字段）。
 * 不猜 node_modules 布局，装不到就返回 null（调用方给 E_PREBUILD_FAILED）。
 */
export function resolveExpoCli(projectDir) {
  try {
    const requireFromApp = createRequire(path.join(projectDir, 'package.json'));
    const expoPackageJsonPath = requireFromApp.resolve('expo/package.json');
    const requireFromExpo = createRequire(expoPackageJsonPath);
    const cliPackageJsonPath = requireFromExpo.resolve('@expo/cli/package.json');
    const cliPackageJson = JSON.parse(fs.readFileSync(cliPackageJsonPath, 'utf8'));
    const binRelative = cliPackageJson.bin?.expo || Object.values(cliPackageJson.bin || {})[0];
    if (!binRelative) return null;
    return path.join(path.dirname(cliPackageJsonPath), binRelative);
  } catch {
    return null;
  }
}

/** 根 package.json 的 engines.node（用于口径核对） */
export function declaredNodeMajor() {
  const engines = readRootPackage().engines.node || '';
  const match = engines.match(/(\d+)/);
  return match ? Number(match[1]) : REQUIRED.nodeMajor;
}
