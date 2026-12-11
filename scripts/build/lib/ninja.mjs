/**
 * ninja.mjs —— Windows 长路径 / ninja 版本的**机器级前置条件**检测（Issue #7 补充）。
 *
 * 为什么单独一个模块：这条依赖既不属于 JDK、也不属于 SDK 清单，但它能让一条本来
 * 「已经跑过 4 分钟」的构建在最后一层失败，而且报错文本（`Filename longer than 260
 * characters`）看起来像是路径配置问题，实际是**二进制里的硬编码判断**。放在这里，
 * env-init 负责判、package 负责拦，两次都只读，不会出现两套判据。
 *
 * 事实（不要再重新排查，见 docs/BUILD.md 第 8 节）：
 *   ninja 1.10.2  src/disk_interface.cc
 *     if (!path.empty() && path[0] != '\\' && path.size() > MAX_PATH)   // 无条件拒绝
 *         → "Stat(...): Filename longer than 260 characters"
 *   ninja 1.13.1+ src/disk_interface.cc
 *     if (!path.empty() && !AreLongPathsEnabled() && ...)                // 探测 ntdll!RtlAreLongPathsEnabled
 *
 * 两条硬事实决定了「必须换 SDK 里的那个文件」而不是改配置：
 *   1. Android SDK 自带的 `cmake/<ver>/bin/ninja.exe` 是 1.10.2（cmake 3.22.1 档位）；
 *   2. AGP 把 `CMAKE_MAKE_PROGRAM` **硬编码**成
 *      `$ANDROID_HOME/cmake/<ver>/bin/ninja.exe`（旧构建记录的 CMakeCache.txt 里可见），
 *      所以往 PATH 里塞一个新 ninja 完全无效 —— 必须替换那个文件本身。
 *
 * 与 `CMAKE_OBJECT_PATH_MAX` **无关**：CMake 只负责生成路径，从不去 stat 那些超长路径，
 * 真正的 stat 发生在 ninja 进程里。调那个变量（且 3.22 还有 128 硬下限）对这个报错
 * 一点用都没有 —— 后人也别再试一遍。
 */

import fs from 'node:fs';
import path from 'node:path';
import { findExecutable, probe } from './exec.mjs';
import { exists, handoff, listSubdirs, platformAndroidDir, readHandoff } from './paths.mjs';
import { resolveAndroidHome } from './env.mjs';

/** 判据：>= 1.13 才有 AreLongPathsEnabled() 探测；< 1.13 一律 blocked */
export const MIN_NINJA_VERSION = '1.13';
/** 实测可用的版本（官方 ninja-win.zip，md5 71cd9e29f117a5d939948621a06ed5e1） */
export const RECOMMENDED_NINJA_VERSION = '1.13.2';
export const NINJA_WIN_URL = `https://github.com/ninja-build/ninja/releases/download/v${RECOMMENDED_NINJA_VERSION}/ninja-win.zip`;

/** AGP 默认的 CMake 档位（也是 AGP 写进 CMakeCache 的那个）；仓库里没有 cmakeVersion 声明时按它取 */
export const AGP_DEFAULT_CMAKE = '3.22.1';

/** 仓库既有词汇：available / degraded / blocked */
export const NINJA_STATUS = { available: 'available', degraded: 'degraded', blocked: 'blocked' };

/** LongPathsEnabled 所在注册表键（改它需要管理员） */
export const LONG_PATHS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem';

/** 版本号 → [major, minor, patch]；读不出返回 null */
function versionTuple(version) {
  const match = String(version || '').match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

/** 从 `ninja --version` 的输出里取版本号（1.13.2 / 1.13.0.git 都认） */
export function parseNinjaVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  return match ? `${match[1]}.${match[2]}${match[3] ? `.${match[3]}` : ''}` : null;
}

/** version >= min ？ */
export function ninjaVersionAtLeast(version, min = MIN_NINJA_VERSION) {
  const left = versionTuple(version);
  const right = versionTuple(min);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return true;
}

/** gradle.properties 里有没有显式钉 CMake 版本（AGP 两种写法都认） */
export function declaredCmakeVersion(platform) {
  const file = path.join(platformAndroidDir(platform), 'gradle.properties');
  if (!exists(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const match = text.match(/^\s*(?:cmakeVersion|android\.externalNativeBuild\.cmake\.version)\s*=\s*(\S+)/m);
  return match ? match[1].trim() : null;
}

/**
 * Gradle 会选哪个 CMake 目录：
 *   显式钉住且已安装 → 那个
 *   否则 AGP 默认档（3.22.1）装了就用它
 *   否则已安装里最高的那个
 */
export function chooseCmakeVersion(installed = [], declared = null) {
  if (installed.length === 0) return null;
  if (declared && installed.includes(declared)) return declared;
  if (installed.includes(AGP_DEFAULT_CMAKE)) return AGP_DEFAULT_CMAKE;
  return installed[installed.length - 1];
}

/** 读 HKLM\...\FileSystem\LongPathsEnabled；非 Windows 不适用，读不到返回 null（不臆断） */
export function probeLongPaths(ctx = {}) {
  if (process.platform !== 'win32') {
    return { applicable: false, enabled: null, executed: false, raw: '非 Windows：无 260 字符限制' };
  }
  const result = probe(ctx, 'reg', ['query', LONG_PATHS_KEY, '/v', 'LongPathsEnabled'], {
    label: 'reg query LongPathsEnabled',
  });
  const stdout = String(result.stdout || '');
  const match = stdout.match(/LongPathsEnabled\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
  const enabled = match ? Number.parseInt(match[1], 16) === 1 : null;
  return {
    applicable: true,
    enabled,
    executed: Boolean(result.executed),
    raw: stdout.split(/\r?\n/).find((line) => line.includes('LongPathsEnabled')) || (result.ok ? '' : 'reg query 未返回该值'),
  };
}

/** 定位 + 探测：AGP 实际会用的那个 ninja.exe，以及它的版本与长路径开关 */
export function surveyNinja(ctx = {}, opts = {}) {
  const sdk = resolveAndroidHome(ctx);
  const cmakeRoot = sdk.home ? path.join(sdk.home, 'cmake') : null;
  const installed = cmakeRoot ? listSubdirs(cmakeRoot) : [];
  const declared = declaredCmakeVersion(ctx.platform);
  const cmakeVersion = chooseCmakeVersion(installed, declared);
  const cmakeDir = cmakeRoot && cmakeVersion ? path.join(cmakeRoot, cmakeVersion) : null;
  const ninjaPath = cmakeDir ? findExecutable(path.join(cmakeDir, 'bin', 'ninja')) : null;

  let ninjaVersion = null;
  let probed = false;
  let probeRaw = '';
  if (ninjaPath && !ctx.dryRun) {
    // 真跑：一次 `ninja --version`（只读、毫秒级）。dry-run 不跑命令，见下方沿用逻辑。
    const result = probe(ctx, ninjaPath, ['--version'], { label: 'ninja --version' });
    probeRaw = `${result.stdout || ''}${result.stderr || ''}`.trim().split(/\r?\n/)[0] || '';
    ninjaVersion = parseNinjaVersion(probeRaw);
    probed = Boolean(result.executed);
  }

  const longPaths = probeLongPaths(ctx);

  // dry-run 不执行命令 → 沿用上一次 env-init 的真跑结论（env.json），而不是瞎猜成 available
  const previous = opts.fromEnvJson === false ? null : readHandoff(handoff(ctx.workDir).envJson);
  const recorded = previous?.ninja || null;
  let source = ninjaVersion ? 'probe' : 'none';
  if (!ninjaVersion && recorded) {
    ninjaVersion = recorded.version || previous?.resolved?.ninjaVersion || null;
    source = 'env.json';
  }
  const resolvedNinjaPath = ninjaPath || recorded?.path || previous?.resolved?.ninjaPath || null;
  const longPathsEnabled =
    longPaths.enabled !== null ? longPaths.enabled : (recorded?.longPathsEnabled ?? previous?.resolved?.longPathsEnabled ?? null);

  const reason = statusReason({ ninjaVersion, probed: Boolean(ninjaVersion), ninjaPath: resolvedNinjaPath, cmakeVersion, longPaths, longPathsEnabled });
  const status = reason.level;

  return {
    status,
    reason: reason.message,
    ninjaVersion,
    ninjaPath: resolvedNinjaPath,
    cmakeVersion,
    cmakeRoot,
    cmakeInstalled: installed,
    declaredCmake: declared,
    longPathsApplicable: longPaths.applicable,
    longPathsEnabled,
    longPathsRaw: longPaths.raw,
    probed: probed || source === 'env.json',
    probeRaw,
    source,
  };
}

/** 判据表：只有「版本够 + 长路径开着」才是 available；判不了的写 degraded，不许默认放行 */
function statusReason({ ninjaVersion, probed, ninjaPath, cmakeVersion, longPaths, longPathsEnabled }) {
  if (!cmakeVersion) {
    return { level: NINJA_STATUS.degraded, message: 'ANDROID_HOME/cmake 下没有 CMake 档位（AGP 找不到 CMAKE_MAKE_PROGRAM；先看 android-sdk 那一项）' };
  }
  if (!ninjaPath) {
    return { level: NINJA_STATUS.blocked, message: `cmake/${cmakeVersion}/bin 下没有 ninja.exe（AGP 的 CMAKE_MAKE_PROGRAM 指向它，必然失败）` };
  }
  if (!probed || !ninjaVersion) {
    return { level: NINJA_STATUS.degraded, message: `未探测到 ninja 版本（dry-run 不跑命令，且没有可沿用的 env.json）：${ninjaPath}` };
  }
  if (!ninjaVersionAtLeast(ninjaVersion)) {
    return {
      level: NINJA_STATUS.blocked,
      message: `ninja ${ninjaVersion} 无法处理 >260 字符路径（RN New Arch codegen 必然超长）`,
    };
  }
  if (longPaths.applicable && longPathsEnabled === false) {
    return {
      level: NINJA_STATUS.blocked,
      message: `ninja ${ninjaVersion} 版本够，但 LongPathsEnabled=0：新版也要探测到这个开关为 1 才放行长路径`,
    };
  }
  if (longPaths.applicable && longPathsEnabled === null) {
    return {
      level: NINJA_STATUS.degraded,
      message: `ninja ${ninjaVersion} 版本够，但读不到 LongPathsEnabled 注册表值（无法确认长路径已开）`,
    };
  }
  return {
    level: NINJA_STATUS.available,
    message: `ninja ${ninjaVersion}（≥ ${MIN_NINJA_VERSION}，支持长路径探测）${longPaths.applicable ? '；LongPathsEnabled=1' : ''}`,
  };
}

/** 可执行的修复指引（env-init 打印、package 的 BuildError.detail 复用同一份） */
export function ninjaRepairGuide(info = {}) {
  const target =
    info.ninjaPath ||
    info.path ||
    (info.cmakeVersion ? `$ANDROID_HOME/cmake/${info.cmakeVersion}/bin/ninja.exe` : '$ANDROID_HOME/cmake/<版本>/bin/ninja.exe');
  const winPath = String(target).replace(/\//g, '\\');
  const status = String(info.status || NINJA_STATUS.blocked).toUpperCase();
  const lines = [
    `[${status}] ${info.reason || `ninja ${info.ninjaVersion || '<未知版本>'} 无法处理 >260 字符路径（RN New Arch codegen 必然超长）`}`,
    `修复：下载 ninja ${RECOMMENDED_NINJA_VERSION} 覆盖 ${target}`,
    `      curl -L -o /tmp/ninja-win.zip ${NINJA_WIN_URL}`,
    '      unzip -o /tmp/ninja-win.zip -d /tmp/ninja132',
    `      cp /tmp/ninja132/ninja.exe ${target}   # 原文件先备份为 ninja.exe.bak-<版本>`,
    '影响：不换则 :app:buildCMakeRelWithDebInfo 必然失败，报 "Filename longer than 260 characters"',
    '',
    '为什么必须换 SDK 里那个文件：AGP 把 CMAKE_MAKE_PROGRAM 硬编码成上面这条路径，往 PATH 塞新 ninja 无效；',
    '调 CMAKE_OBJECT_PATH_MAX 也无效（CMake 只生成路径，从不 stat；3.22 还有 128 硬下限）。',
  ];
  if (info.longPathsApplicable && info.longPathsEnabled !== true) {
    lines.push(
      '',
      '另外 LongPathsEnabled 必须为 1（否则 1.13 的 ninja 也会拒绝）：',
      `      reg query "${LONG_PATHS_KEY}" /v LongPathsEnabled`,
      `      reg add "${LONG_PATHS_KEY}" /v LongPathsEnabled /t REG_DWORD /d 1 /f   # 需管理员，之后重开终端`,
    );
  }
  lines.push('', `备份位置：${winPath}.bak-<旧版本>；回滚就是把 .bak 覆盖回去。`);
  return lines;
}
