/**
 * paths.mjs —— 仓库路径与「唯一真源」的读取器（Issue #7）。
 *
 * 七个模块之间**不许共享内存状态**，跨模块数据只走磁盘路径。所以路径本身必须是
 * 单一出处，否则 install 写一处、verify 读另一处，两边都「成功」但根本没对上。
 *
 * 这里只放三类东西：
 *   1. 仓库内固定路径（dist / android / apps/mobile / config/appIdentity.json ...）
 *   2. 真源读取器（根 package.json 的 version+androidVersionCode、appIdentity、endpoints）
 *      —— 版本号/包名/证书指纹都不许在本目录里出现第二份副本
 *   3. 构建工作目录（放中间产物与各模块的 JSON 交接文件）
 *
 * 工作目录特意放在 **ASCII 的临时目录**（os.tmpdir()/jingluo-build），不是仓库内的
 * .build-work/：本仓库路径含非 ASCII（D:/repos/jingluo 本身还好，但 Windows 下 gradle
 * project-cache / 日志目录踩过非 ASCII 的坑，见 scripts/build-android.mjs 的 ASCII_TMP），
 * 而且仓库内新增未 gitignore 的目录会被 check:hygiene 判为脏。
 *
 * **2026-11-30 起多一层 worktree 隔离**（Issue：跨 worktree 共享数据通道）：
 * `$TMP/jingluo-build/` 原来是**单层目录、所有 worktree 共写同一份** env.json / sign.json /
 * run.json —— 都是「整文件覆盖写、无任何锁」，两个 worktree 同时跑构建就互相踩（A 读到 B 的
 * env.json 结论、verify 拿 A 的 package.json 去校验 B 的 APK）。现在每个 worktree 一个子目录：
 *
 *     $TMP/jingluo-build/<worktree-id>/{env,sign,compile,package,run}.json
 *
 * 判据见 docs/ENV-ISOLATION.md（唯一规范来源）：只读 / 内容寻址 / 有并发安全锁的资源可以共享，
 * **单文件覆盖写、目录级清理、无锁**的必须隔离。全局 CAS（pnpm store）属于前者，本目录属于后者。
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（scripts/build/lib/paths.mjs → 上溯三级） */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * 共享根：`$TMP/jingluo-build`。历史上**所有 worktree 都往这一层直接写**，
 * 现在只作为两种用途存在：
 *   1. 旧数据的只读兜底（见 readHandoffLegacy）
 *   2. worktree 子目录的父目录
 * 新代码**永不**往这一层写文件。
 */
export const STATE_ROOT = path.join(os.tmpdir(), 'jingluo-build');

/** 环境变量覆盖：测试与 CI 用它把整条数据通道搬到别处 */
const STATE_DIR_ENV = 'JINGLUO_BUILD_STATE_DIR';

/** 跑一条 git 命令，失败一律返回空串（没有 git / 不是仓库都不该让构建崩） */
function gitOut(args) {
  try {
    return execFileSync('git', ['-C', ROOT, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch {
    return '';
  }
}

/** 文件名安全化：只留 [A-Za-z0-9._-]，其余（空格 / 中文 / 冒号）折成 `-` */
function slug(text) {
  return String(text || '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase() || 'worktree';
}

/**
 * worktree 标识：`<toplevel 目录名>-<git-dir 路径 sha256 前 8 位>`，例：`jingluo-env-1a2b3c4d`。
 *
 * - **优先用 `git rev-parse --show-toplevel` 的 basename**（jingluo / jingluo-build / jingluo-env），
 *   人一眼能看出这条数据属于谁。
 * - **兜底用 `--absolute-git-dir` 的路径 hash**：主 worktree 是 `<repo>/.git`，链接 worktree 是
 *   `<repo>/.git/worktrees/<name>`，**每个 worktree 各不相同** —— 所以两个同名 worktree
 *   （`D:/a/jingluo-env` 与 `D:/b/jingluo-env`）也不会撞。
 *   特意**不用** `--git-common-dir`：那个值在所有 worktree 之间是**同一个**（共享的 .git），
 *   拿它做 hash 等于没做兜底。
 * - 没有 git（打包出的源码树 / CI 里没装 git）时退化成 ROOT 绝对路径的 hash，仍然唯一且稳定。
 *
 * 「稳定」的口径：同一条 worktree 反复跑必须得到同一个 id（hash 只吃路径，不吃时间 / pid / 随机量）；
 * 把 worktree 搬到别处会换 id —— 那时它确实已经是另一份工作副本了。
 */
export function deriveWorktreeId() {
  const top = gitOut(['rev-parse', '--show-toplevel']);
  const gitDir = gitOut(['rev-parse', '--absolute-git-dir']);
  const base = slug(top ? path.basename(top) : path.basename(ROOT));
  const digest = crypto.createHash('sha256').update(gitDir || ROOT).digest('hex').slice(0, 8);
  return `${base}-${digest}`;
}

/** 本 worktree 的标识（见 deriveWorktreeId） */
export const WORKTREE_ID = deriveWorktreeId();

/** STATE_DIR 的取值来源：`env`（JINGLUO_BUILD_STATE_DIR 覆盖）/ `worktree`（推导） */
export const STATE_DIR_SOURCE = process.env[STATE_DIR_ENV] ? 'env' : 'worktree';

/**
 * 构建工作目录（**本 worktree 私有**）：中间产物 + 模块间交接的 JSON。
 * `JINGLUO_BUILD_STATE_DIR` 可整份覆盖（测试 / CI 用）。
 */
export const STATE_DIR = process.env[STATE_DIR_ENV]
  ? path.resolve(process.env[STATE_DIR_ENV])
  : path.join(STATE_ROOT, WORKTREE_ID);

/**
 * 旧名字，保留是因为 lib/cli.mjs 与文档都在用它做 `ctx.workDir` 的默认值。
 * 语义已从「共享目录」变成「本 worktree 目录」—— 下游模块一个字都不用改。
 */
export const WORK_DIR = STATE_DIR;

/** 数据通道摘要（env-init 打印给人看；不要把 gateway 之外的字段当契约用） */
export function stateDirInfo() {
  return { dir: STATE_DIR, worktreeId: WORKTREE_ID, root: STATE_ROOT, source: STATE_DIR_SOURCE };
}

/** 旧共享目录里的交接文件名（**只读兜底**用，绝不作为写入目标） */
export const LEGACY_HANDOFF_FILES = ['env.json', 'compile.json', 'sign.json', 'package.json', 'run.json'];

export const P = {
  root: ROOT,
  scripts: path.join(ROOT, 'scripts'),
  dist: path.join(ROOT, 'dist'),
  distIndex: path.join(ROOT, 'dist', 'index.html'),
  legacyAndroid: path.join(ROOT, 'android'),
  legacyApkRelease: path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
  legacyApkDebug: path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
  mobile: path.join(ROOT, 'apps', 'mobile'),
  mobileAndroid: path.join(ROOT, 'apps', 'mobile', 'android'),
  mobileApkRelease: path.join(ROOT, 'apps', 'mobile', 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
  mobileApkDebug: path.join(ROOT, 'apps', 'mobile', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
  identity: path.join(ROOT, 'config', 'appIdentity.json'),
  endpoints: path.join(ROOT, 'config', 'endpoints.json'),
  rootPackage: path.join(ROOT, 'package.json'),
  keystoreProps: path.join(ROOT, 'android', 'keystore', 'keystore.properties'),
  buildEnv: path.join(ROOT, 'build.env'),
};

/**
 * 交接文件（模块之间只靠这些 JSON 说话）。
 * 一律按 `ctx.workDir` 解析，不要硬编码 WORK_DIR —— 否则 `--work-dir` 一用，
 * 写的一方进了 A 目录、读的一方还在 B 目录找，两边都「成功」但根本没对上。
 *
 *   env.json      env-init  → package / verify（JDK / SDK / build-tools 结论）
 *   compile.json  compile   → 审计（输出目录 / 文件清单 / sha256）
 *   sign.json     sign      → package（证书结论：用哪把证书、指纹是否与真源一致）
 *   package.json  package   → verify（APK 的绝对路径，**产物真源**）
 *   run.json      index     → 运行报告（七步各自的 ok / artifacts / meta）
 */
export function handoff(workDir = STATE_DIR) {
  const dir = workDir || STATE_DIR;
  return {
    dir,
    envJson: path.join(dir, 'env.json'),
    compileJson: path.join(dir, 'compile.json'),
    signJson: path.join(dir, 'sign.json'),
    packageJson: path.join(dir, 'package.json'),
    runJson: path.join(dir, 'run.json'),
  };
}

/**
 * 旧共享文件的「孪生」路径：只有**默认目录**（`$TMP/jingluo-build/<id>/env.json`）才有孪生，
 * 并且 `JINGLUO_BUILD_STATE_DIR` 覆盖时一律没有 —— 覆盖意味着调用方自己指定了干净目录，
 * 不该再被机器上的历史残留污染。
 */
function legacyTwin(file) {
  if (STATE_DIR_SOURCE !== 'worktree') return null;
  const resolved = path.resolve(file);
  if (path.dirname(resolved) !== path.resolve(STATE_DIR)) return null;
  const twin = path.join(STATE_ROOT, path.basename(resolved));
  return path.resolve(twin) === resolved ? null : twin;
}

/** 旧数据只 warn 一次（七个模块都会读 env.json，逐次刷屏没人看得下去） */
const warnedLegacy = new Set();

function warnLegacyRead(twin) {
  if (warnedLegacy.has(twin)) return;
  warnedLegacy.add(twin);
  process.stderr.write(
    `[warn] 读到旧共享数据：${twin}（隔离前的单层目录，多 worktree 共写、无锁）。` +
      `本次只做只读兜底，写入仍走 ${STATE_DIR}。建议重跑 env-init：` +
      `node scripts/build/index.mjs --step env-init\n`,
  );
}

/**
 * 读交接 JSON：不存在或坏了都返回 null（读的一方不许因为上游没跑就崩）。
 *
 * 向后兼容：新路径读不到、而**迁移前的旧共享文件**存在时，**只读一次旧值并 warn**，
 * 提示重跑 env-init。写永远走 handoff() 给的新路径，因此下一次运行就会把新目录补齐。
 */
export function readHandoff(file) {
  if (exists(file)) {
    try {
      return readJson(file);
    } catch {
      return null;
    }
  }
  const twin = legacyTwin(file);
  if (!twin || !exists(twin)) return null;
  warnLegacyRead(twin);
  try {
    return readJson(twin);
  } catch {
    return null;
  }
}

export function exists(target) {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
  return file;
}

/** 根 package.json：版本号唯一来源（version → versionName，androidVersionCode → versionCode） */
export function readRootPackage() {
  const pkg = readJson(P.rootPackage);
  const version = String(pkg.version || '').trim();
  const versionCode = Number(pkg.androidVersionCode);
  return { version, versionCode, name: pkg.name, engines: pkg.engines || {} };
}

/** config/appIdentity.json：包名 / 应用名 / 证书指纹唯一来源 */
export function readIdentity() {
  const identity = readJson(P.identity);
  return {
    applicationId: String(identity.applicationId || '').trim(),
    namespace: String(identity.namespace || '').trim(),
    labelZh: String(identity.label?.zh || '').trim(),
    expectedCertSha256: String(identity.expectedCertSha256 || '').toLowerCase().replace(/:/g, ''),
  };
}

/** 平台 → 工程外壳目录 */
export function platformAndroidDir(platform) {
  return platform === 'rn' ? P.mobileAndroid : P.legacyAndroid;
}

/** 平台 + variant → APK 默认路径（与 build-apk.sh / build-android.mjs 的输出位置一致） */
export function platformApkPath(platform, mode) {
  if (platform === 'rn') return mode === 'debug' ? P.mobileApkDebug : P.mobileApkRelease;
  return mode === 'debug' ? P.legacyApkDebug : P.legacyApkRelease;
}

/**
 * 读 gradle wrapper 声明的 Gradle 版本（distributionUrl 里的 xxx-bin.zip）。
 * 不存在返回 null —— rn 侧 prebuild 之前本来就没有 android/，这时是「尚未生成」而非错误。
 */
export function gradleWrapperVersion(androidDir) {
  const propsFile = path.join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.properties');
  if (!exists(propsFile)) return null;
  const text = fs.readFileSync(propsFile, 'utf8');
  const match = text.match(/gradle-([0-9][0-9A-Za-z.\-]*)-(?:bin|all)\.zip/);
  return match ? match[1] : null;
}

/** 目录下的子目录名（排序，用于 platforms / build-tools / ndk 档位清单） */
export function listSubdirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch {
    return [];
  }
}

/** 版本号比较（build-tools 这种 x.y.z 档位取最大） */
export function compareVersions(a, b) {
  return a.localeCompare(b, undefined, { numeric: true });
}

/** 磁盘剩余空间（字节）；拿不到就返回 null，不抛错（statfs 在各平台支持不一） */
export function freeBytes(target) {
  try {
    const stats = fs.statfsSync(target);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}
