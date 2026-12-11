#!/usr/bin/env node
/**
 * package.mjs —— 环节 6/7：打包（gradle assembleRelease / assembleDebug）（Issue #7）。
 *
 * 这一环只做「跑 gradle 出 APK」。它不编译前端（compile 环节的事）、不生成原生工程
 * （prebuild 环节的事）、不校验产物（verify 环节的事）。
 *
 * **上游结论在这里被消费，而不是各自重探**（数据契约，两条）：
 *   sign.json      → 打包前核对证书一致性：这次要用的证书是不是 sign 环节验过的那把。
 *                    sign 说 matched=false / 指纹与当前 appIdentity 不一致 / 平台不同 → 拒绝打包
 *                    （E_PACKAGE_SIGN_CONTEXT_STALE），否则「sign 过了但 package 用了另一把」
 *                    这种事只能靠事后 compare 两个 APK 才发现。
 *   env.json       → build-tools 档位沿用 env-init 解析出来的那份（resolveBuildTools 的
 *                    `source: 'env.json'` 就是这个证据），避免「预检说 37.0.0、打包按 36.0.0」的漂移。
 *                    **另一件事也在打包前拦：ninjaStatus**。AGP 硬编码的 ninja 若 < 1.13，
 *                    `:app:buildCMakeRelWithDebInfo` 会在 4 分钟后报 "Filename longer than 260
 *                    characters"，那时候改一行配置根本救不回来 —— 所以这里在调 gradle **之前**
 *                    就抛 E_NINJA_TOO_OLD 并给可执行的替换指引（判据见 lib/ninja.mjs）。
 *
 * Windows / MSYS 的硬事实：
 *   **必须 `cmd /c "gradlew.bat ..."`**。在 MSYS bash 里执行 `./gradlew` 会把 CLASSPATH
 *   拼成半 Windows / 半 POSIX 的路径，gradle 启动直接报 Could not find or load main class。
 *   exec.mjs 的 spawnPlan 已经统一处理（检测 .bat/.cmd → cmd /d /s /c）。
 *
 * legacy 侧还有一件 gradle 前置小事：写 android/local.properties 的 sdk.dir
 * （build-apk.sh 第 1 步也做这件事，内容不变就不重写，避免和 IDE 里那份来回打架）。
 *
 * 产物真源：`$TMP/jingluo-build/package.json` 里的 `apk`（**绝对路径**），verify 直接读它。
 *
 * 用法：
 *   node scripts/build/package.mjs                          # legacy release
 *   node scripts/build/package.mjs --mode debug
 *   node scripts/build/package.mjs --platform rn            # apps/mobile/android
 *   node scripts/build/package.mjs --clean                  # 先 gradle clean
 *   node scripts/build/package.mjs --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import { commandLine, exec, findExecutable } from './lib/exec.mjs';
import { buildToolEnv, resolveAndroidHome, resolveBuildTools, resolveJavaHome } from './lib/env.mjs';
import { NINJA_STATUS, ninjaRepairGuide, surveyNinja } from './lib/ninja.mjs';
import { exists, handoff, platformAndroidDir, platformApkPath, P, readHandoff, readIdentity, writeJson } from './lib/paths.mjs';

function planOf(ctx) {
  const androidDir = platformAndroidDir(ctx.platform);
  const task = ctx.mode === 'debug' ? 'assembleDebug' : 'assembleRelease';
  const gradlew = findExecutable(path.join(androidDir, 'gradlew'), ['.bat', '']);
  const args = [task, '--console=plain'];
  if (ctx.flags.clean) args.unshift('clean');
  if (ctx.platform === 'rn') {
    args.push('-Pandroid.overridePathCheck=true');
    const arch = ctx.flags.arch || 'arm64-v8a,x86_64';
    args.push(`-PreactNativeArchitectures=${arch}`);
  }
  return {
    androidDir,
    task,
    apk: platformApkPath(ctx.platform, ctx.mode),
    gradlew,
    steps: [
      {
        label: `gradle ${args[0] === 'clean' ? 'clean ' : ''}${task}`,
        command: gradlew || path.join(androidDir, 'gradlew.bat'),
        args,
        cwd: androidDir,
        code: 'E_PACKAGE_FAILED',
      },
    ],
  };
}

/** legacy：把 SDK 路径钉进 gradle（内容不变就不重写） */
function ensureLocalProperties(ctx, androidHome) {
  if (ctx.platform !== 'legacy' || !androidHome) return { written: false, reason: 'skip' };
  const file = path.join(P.legacyAndroid, 'local.properties');
  const line = `sdk.dir=${androidHome.replace(/\\/g, '/')}`;
  const current = exists(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  if (current === line) return { written: false, reason: 'unchanged', file };
  if (ctx.dryRun) return { written: false, reason: 'dry-run', file, wouldWrite: line };
  fs.writeFileSync(file, `${line}\n`, 'utf8');
  return { written: true, reason: 'updated', file, line };
}

/**
 * 核对 sign.json 的证书结论（不重探 keystore：证书是 sign 环节的结论，这里只做一致性判断）。
 * 返回 {present, source, sha256, matched, ok, problems[]}；problems 非空 = 不许打包。
 */
export function checkSignContext(ctx, files = handoff(ctx.workDir)) {
  const sign = readHandoff(files.signJson);
  const identity = readIdentity();
  if (!sign) return { present: false, source: 'none', ok: true, problems: [] };

  const problems = [];
  if (sign.matched === false) problems.push('sign.json 记录 matched=false（证书指纹与真源不符）');
  if (sign.expectedCertSha256 && sign.expectedCertSha256 !== identity.expectedCertSha256) {
    problems.push(
      `sign.json 的 expectedCertSha256=${sign.expectedCertSha256} 与当前 config/appIdentity.json=${identity.expectedCertSha256} 不一致`,
    );
  }
  if (sign.platform && sign.platform !== ctx.platform) {
    problems.push(`sign.json 是 ${sign.platform} 那次验的，本次打包 ${ctx.platform}`);
  }
  return {
    present: true,
    source: files.signJson,
    platform: sign.platform ?? null,
    mode: sign.mode ?? null,
    storeFile: sign.storeFile ?? null,
    alias: sign.alias ?? null,
    sha256: sign.sha256 ?? null,
    matched: sign.matched ?? null,
    ok: problems.length === 0,
    problems,
  };
}

/**
 * 打包前的 ninja 前置校验：**上游结论优先，没有才现场探测**。
 *
 * 读 env.json 的 ninjaStatus（env-init 写的）；env.json 不存在时（七步可单跑的既有边界）
 * 现场跑一次 `ninja --version` + `reg query LongPathsEnabled`，免得「只跑 --step package」
 * 这条路绕过校验。两处都判不出来时返回 degraded（不静默放行）。
 */
export function checkNinjaContext(ctx, files = handoff(ctx.workDir)) {
  const envJson = readHandoff(files.envJson);
  const recorded = envJson ? envJson.ninja?.status || envJson.resolved?.ninjaStatus || null : null;
  if (recorded) {
    return {
      present: true,
      source: files.envJson,
      status: recorded,
      version: envJson.ninja?.version ?? envJson.resolved?.ninjaVersion ?? null,
      path: envJson.ninja?.path ?? envJson.resolved?.ninjaPath ?? null,
      longPathsEnabled: envJson.ninja?.longPathsEnabled ?? envJson.resolved?.longPathsEnabled ?? null,
      cmakeVersion: envJson.ninja?.cmakeVersion ?? null,
      reason: envJson.ninja?.reason || null,
      applicable: true,
    };
  }
  const live = surveyNinja(ctx, { fromEnvJson: false });
  return {
    present: false,
    source: 'live',
    status: live.status,
    version: live.ninjaVersion,
    path: live.ninjaPath,
    longPathsEnabled: live.longPathsEnabled,
    cmakeVersion: live.cmakeVersion,
    reason: live.reason,
    applicable: live.longPathsApplicable,
  };
}

export function describe(ctx) {
  const plan = planOf(ctx);
  const files = handoff(ctx.workDir);
  const sign = checkSignContext(ctx, files);
  const ninja = checkNinjaContext(ctx, files);
  const buildTools = resolveBuildTools(ctx);
  const commands = [
    ctx.platform === 'legacy'
      ? `前置：写 android/local.properties 的 sdk.dir（内容不变则不动）`
      : `前置：无（rn 侧靠 JAVA_HOME / ANDROID_HOME 环境变量，prebuild 生成的工程自带 gradlew.bat）`,
    ninja.status === NINJA_STATUS.available
      ? `前置：ninja ${ninja.version} 可用（≥ 1.13，支持长路径；来源 ${ninja.source}）`
      : `前置：ninja ${ninja.version || '<未探测>'} status=${ninja.status}（来源 ${ninja.source}）→ 真跑会抛 E_NINJA_TOO_OLD，并给替换指引`,
    sign.present
      ? `前置：读 ${files.signJson} 核对证书一致性（matched=${sign.matched}，sha256=${sign.sha256 || '<未解析>'}）`
      : `前置：${files.signJson} 不存在（跳过证书一致性核对，只报告）`,
    `build-tools 档位 ${buildTools.chosen || '<未解析>'}（来源 ${buildTools.source}）`,
    plan.gradlew
      ? `${plan.steps[0].label} → ${commandLine(plan.steps[0].command, plan.steps[0].args)}（cwd=${plan.androidDir}）`
      : `${plan.steps[0].label} → 找不到 ${path.join(plan.androidDir, 'gradlew.bat')}（先跑 --step prebuild）`,
    `输出：APK → ${plan.apk}；交接 → ${files.packageJson}（含 apk 绝对路径）`,
  ];
  return { title: `6/7 打包（gradle ${plan.task}，经 cmd /c 起 gradlew.bat）`, commands, artifacts: [plan.apk, files.packageJson] };
}

export async function run(ctx) {
  ctx.log(`== package：打包（platform=${ctx.platform}, mode=${ctx.mode}）==`);
  const files = handoff(ctx.workDir);
  const plan = planOf(ctx);
  const java = resolveJavaHome(ctx);
  const sdk = resolveAndroidHome(ctx);
  const buildTools = resolveBuildTools(ctx);
  const sign = checkSignContext(ctx, files);
  const ninja = checkNinjaContext(ctx, files);

  ctx.log(`  build-tools 档位: ${buildTools.chosen}（来源 ${buildTools.source}）`);
  ctx.log(
    `  ninja: ${ninja.status}（${ninja.version || '<未探测>'} @ ${ninja.path || '<未定位>'}；来源 ${ninja.source}）—— 要求 ≥ 1.13，否则长路径必然失败`,
  );
  if (sign.present) {
    ctx.log(`  sign.json: ${files.signJson}（matched=${sign.matched}，sha256=${sign.sha256 || '<dry-run 未执行 keytool>'}）`);
  } else {
    ctx.warn(`没有 ${files.signJson}：跳过证书一致性核对（建议先 --step sign）`);
  }

  const wouldFail = !plan.gradlew
    ? 'E_PACKAGE_WRAPPER_MISSING'
    : !sign.ok
      ? 'E_PACKAGE_SIGN_CONTEXT_STALE'
      : ninja.status !== NINJA_STATUS.available
        ? 'E_NINJA_TOO_OLD'
        : null;

  if (!sign.ok) {
    if (ctx.dryRun) {
      ctx.log(`  ! sign.json 与当前真源/平台不一致（真跑会失败并给 E_PACKAGE_SIGN_CONTEXT_STALE）：`);
      sign.problems.forEach((item) => ctx.log(`    - ${item}`));
    } else {
      throw new BuildError('E_PACKAGE_SIGN_CONTEXT_STALE', 'sign.json 的证书结论与当前构建不一致，拒绝打包', {
        detail: sign.problems.join('\n'),
        hint: '重跑 node scripts/build/sign.mjs（证书/真源/平台变了之后旧结论就不能用）',
      });
    }
  }

  if (!plan.gradlew && !ctx.dryRun) {
    throw new BuildError('E_PACKAGE_WRAPPER_MISSING', `找不到 gradlew：${path.join(plan.androidDir, 'gradlew.bat')}`, {
      hint: ctx.platform === 'rn' ? '先跑 --step prebuild（rn 侧 android/ 由 prebuild 生成）' : '确认仓库里 android/ 完整',
    });
  }

  // ninja 前置：不满足就不要开始 —— 否则 4 分钟后在 ninja 层报 260 字符，看起来像路径配错
  if (ninja.status !== NINJA_STATUS.available) {
    const guide = ninjaRepairGuide(ninja);
    if (ctx.dryRun) {
      ctx.log('  ! ninja 前置不满足（真跑会立刻抛 E_NINJA_TOO_OLD，而不是等 gradle 报 260 字符）：');
      guide.forEach((line) => ctx.log(`    ${line}`));
    } else {
      throw new BuildError('E_NINJA_TOO_OLD', `ninja 前置不满足（status=${ninja.status}），拒绝开始打包：${ninja.reason || '判据未过'}`, {
        detail: guide.join('\n'),
        hint: '换掉 AGP 硬编码的 ninja（备份后用 1.13.2 覆盖）——见 docs/BUILD.md「Windows 长路径与 ninja 版本」',
      });
    }
  }

  const localProps = ensureLocalProperties(ctx, sdk.home);
  ctx.log(`  local.properties: ${localProps.reason}${localProps.file ? `（${localProps.file}）` : ''}`);

  const env = buildToolEnv(java.home, sdk.home, {
    BUILD_TOOLS_VERSION: buildTools.chosen || '',
  });

  for (const step of plan.steps) {
    exec(ctx, step.label, step.command, step.args, { cwd: step.cwd, env, code: step.code, timeoutMs: 0 });
  }

  if (ctx.dryRun) {
    if (wouldFail) ctx.log(`  ! 真跑会失败：${wouldFail}`);
    return result([], {
      task: plan.task,
      apk: plan.apk,
      planOnly: true,
      localProperties: localProps.reason,
      buildTools: buildTools.chosen,
      buildToolsSource: buildTools.source,
      ninjaStatus: ninja.status,
      ninjaVersion: ninja.version,
      ninjaSource: ninja.source,
      signContext: { present: sign.present, matched: sign.matched, ok: sign.ok, source: sign.source },
      wouldFail,
    });
  }

  if (!exists(plan.apk)) {
    throw new BuildError('E_PACKAGE_ARTIFACT_MISSING', `gradle 返回成功但找不到 APK：${plan.apk}`, {
      hint: '确认 variant 与 outputs 目录名（release → app-release.apk / debug → app-debug.apk）',
    });
  }
  const apk = path.resolve(plan.apk);
  const bytes = fs.statSync(apk).size;
  ctx.log(`  APK: ${apk}（${bytes} 字节）`);

  // 产物真源：verify 读这里的 apk，而不是自己按平台猜路径
  const meta = {
    platform: ctx.platform,
    mode: ctx.mode,
    task: plan.task,
    apk,
    bytes,
    gradleWrapper: plan.gradlew,
    javaHome: java.home,
    androidHome: sdk.home,
    buildTools: buildTools.chosen,
    buildToolsSource: buildTools.source,
    ninja: { status: ninja.status, version: ninja.version, path: ninja.path, source: ninja.source },
    signContext: {
      present: sign.present,
      source: sign.source,
      sha256: sign.sha256,
      matched: sign.matched,
      alias: sign.alias,
      storeFile: sign.storeFile,
    },
    writtenAt: new Date().toISOString(),
  };
  writeJson(files.packageJson, meta);
  ctx.log(`  交接: ${files.packageJson}（apk=${apk}）`);
  return result([apk, files.packageJson], { ...meta, packageJson: files.packageJson });
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'package',
    help: 'package.mjs —— 打包：node scripts/build/package.mjs [--platform legacy|rn] [--mode release|debug] [--clean] [--arch a,b] [--dry-run]',
  });
}
