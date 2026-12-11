#!/usr/bin/env node
/**
 * env-init.mjs —— 环节 2/7：环境初始化与预检（Issue #7）。
 *
 * **纯只读**：不写 build.env、不写 local.properties、不装 SDK 组件。它只回答一个问题：
 * 「这台机器现在能不能出包」，并且把答案写成机器可读的 JSON（stdout + $TMP/jingluo-build/env.json）。
 *
 * 检查项（缺一条都可能让后面六个环节报一个看不懂的错）：
 *   1. node 主版本（engines.node）
 *   2. JDK：JAVA_HOME 能否解析、bin/java 是否存在、主版本 >= 21
 *   3. ANDROID_HOME：目录存在、platforms / build-tools / ndk / platform-tools 清单
 *   4. build-tools：档位**必须钉住**（BUILD_TOOLS_VERSION 未设置 → 警告；--strict 下致命）
 *   5. Gradle：当前平台 wrapper 声明的版本（legacy 8.14.3 / rn 9.4.1）+ gradlew 是否在位
 *   6. **ninja 版本**：AGP 硬编码的那个 `cmake/<ver>/bin/ninja.exe` 必须 ≥ 1.13
 *      （< 1.13 无条件拒绝 >260 字符路径 → RN New Arch 必然失败，见 lib/ninja.mjs）
 *   7. LongPathsEnabled 注册表值（必须为 1；否则新版 ninja 也照样拒绝）
 *   8. 磁盘剩余空间（默认要求 ≥ 2 GiB）
 *   9. 代理环境变量（本机直连 github / maven 不通，缺代理时只是警告）
 *  10. **环境冲突静态检测**：spawn `scripts/check-env-conflicts.mjs --json`，把 worktree 之间的
 *      store 嵌套 / store 撞车 / 断链 / 共享可变目录结论写进 env.json 的 `envConflicts`。
 *      **不引依赖、不装包、不改配置**；结论为 fail 时 env-init 判 `blocked`（不抛异常，
 *      让 package 的前置检查去拦），warn 只记录。
 *
 * 取值顺序与 build-apk.sh 一致：环境变量 > build.env > 本机兜底候选，来源记进 JSON。
 *
 * 用法：
 *   node scripts/build/env-init.mjs                 # 检查 + 打印 JSON
 *   node scripts/build/env-init.mjs --json           # 同上（本来也打 JSON）
 *   node scripts/build/env-init.mjs --strict         # BUILD_TOOLS 未钉住也算失败
 *   node scripts/build/env-init.mjs --platform rn
 */

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import {
  REQUIRED,
  declaredNodeMajor,
  nodeMajor,
  probeDisk,
  probeJavaMajor,
  resolveAndroidHome,
  resolveBuildTools,
  resolveJavaHome,
  surveyGradle,
  surveySdk,
} from './lib/env.mjs';
import { handoff, exists, stateDirInfo, writeJson, ROOT } from './lib/paths.mjs';
import { NINJA_STATUS, MIN_NINJA_VERSION, ninjaRepairGuide, surveyNinja } from './lib/ninja.mjs';

/** 磁盘门槛（MiB）：legacy 只跑 gradle 出包，rn 还要拉 RN 依赖与 NDK 产物 */
const MIN_FREE_MB = { legacy: 2048, rn: 4096 };

/**
 * 环境冲突**静态检测**：spawn `scripts/check-env-conflicts.mjs --json`，只认它的退出码与 JSON。
 *
 * 为什么走子进程而不是 import：那个脚本是能被 CI / 人手工直跑的独立入口，它的表格输出与
 * 退出码本身就是契约；import 进来会把两套口径焊死。这里只关心：
 *   退出码（0=没有 fail，1=有 fail）+ `{status, fails, warns}` 三个字段。
 *
 * 异常一律降级为 `unknown`（按 warn 记）：预检不能因为一个附加检查把自己搞成假失败。
 * 结论为 fail 时**不抛异常** —— 由调用方把 env-init 判成 blocked，让 package 的前置检查去拦。
 */
function surveyEnvConflicts(ctx) {
  const script = path.join(ROOT, 'scripts', 'check-env-conflicts.mjs');
  if (!exists(script)) return { status: 'unknown', fails: [], warns: [], error: `缺少 ${script}` };
  const probe = spawnSync(process.execPath, [script, '--json'], {
    cwd: ctx.root,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (probe.error) return { status: 'unknown', fails: [], warns: [], error: probe.error.message };
  let parsed = null;
  try {
    parsed = JSON.parse(String(probe.stdout || ''));
  } catch (err) {
    return {
      status: 'unknown',
      fails: [],
      warns: [],
      error: `check-env-conflicts 的 JSON 解析失败：${err.message}；stderr=${String(probe.stderr || '').slice(-300)}`,
    };
  }
  const status = ['clean', 'warn', 'fail'].includes(parsed.status)
    ? parsed.status
    : probe.status === 1
      ? 'fail'
      : 'unknown';
  return {
    status,
    fails: Array.isArray(parsed.fails) ? parsed.fails : [],
    warns: Array.isArray(parsed.warns) ? parsed.warns : [],
    exitCode: probe.status,
    worktrees: Array.isArray(parsed.worktrees) ? parsed.worktrees.map((item) => item.dir) : [],
    sharedSafe: Array.isArray(parsed.sharedSafe) ? parsed.sharedSafe : [],
  };
}

export function describe(ctx) {
  const minMb = MIN_FREE_MB[ctx.platform] || MIN_FREE_MB.legacy;
  const envJson = handoff(ctx.workDir).envJson;
  return {
    title: '2/7 环境初始化与预检（只读，输出 JSON）',
    commands: [
      `JDK：解析 JAVA_HOME → 跑一次 \`java -version\` 读主版本（要求 ≥ ${REQUIRED.javaMajor}）`,
      'Android SDK：解析 ANDROID_HOME → 列 platforms / build-tools / ndk / platform-tools',
      'build-tools：BUILD_TOOLS_VERSION 必须钉住（未设置 = 警告，--strict 下失败）',
      'Gradle：读当前平台 gradle-wrapper.properties 的 distributionUrl 版本',
      `ninja：定位 AGP 实际会用的 $ANDROID_HOME/cmake/<ver>/bin/ninja.exe，跑 --version；< ${MIN_NINJA_VERSION} → blocked（长路径必然失败）`,
      'LongPathsEnabled：reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem /v LongPathsEnabled（必须为 1）',
      `磁盘：剩余空间 ≥ ${minMb} MiB`,
      '环境冲突：spawn scripts/check-env-conflicts.mjs --json（worktree 之间的 store 嵌套 / store 撞车 / 断链 / 共享可变目录）→ env.json 的 status + envConflicts；fail 判 blocked 但不抛异常',
      `输出：${envJson}`,
      `数据通道按 worktree 隔离（${stateDirInfo().worktreeId}；JINGLUO_BUILD_STATE_DIR 可覆盖），旧 $TMP/jingluo-build/*.json 只读兜底`,
    ],
    artifacts: [envJson],
  };
}

/**
 * 多 worktree 并发时的隔离边界提示（不是检查项，纯提示）。
 *
 * 数据通道已经在 paths.mjs 里按 worktree 拆开了；这里要补的是**缓存**这一层：
 * Metro 的 FileStore 默认落在 `os.tmpdir()/metro-cache`，**跨 worktree 是同一条**，
 * 两个 dev server 同时往同一份 shard 里写就会互相读到对方的增量。
 * 实测（本机 Node v22 + MSYS bash）：`os.tmpdir()` 只认 **TEMP**，设 TMP / TMPDIR 不生效 ——
 * 所以命令里给的写法是 `TEMP=...`，不是 `TMP=...`。
 */
function isolationHints(ctx, files) {
  const info = stateDirInfo();
  const lines = [
    '  ── 隔离边界（多 worktree 并发时看这里）──',
    `  数据通道: ${files.dir}（本 worktree 私有；来源 ${info.source}）` +
      (info.source === 'env' ? '，由 JINGLUO_BUILD_STATE_DIR 覆盖' : ''),
    '  Metro 缓存: 默认 $TMP/metro-cache，跨 worktree 共享 → 并发起 dev server 时给每个 worktree 一个独立 TEMP：',
    '    cmd:  set TEMP=D:\\repos\\<worktree>\\.tmp && set TMP=%TEMP% && npx expo start --clear',
    '    bash: TEMP=/d/repos/<worktree>/.tmp npx expo start --clear',
    '    （实测 os.tmpdir() 只读 TEMP，TMP / TMPDIR 设了不生效；--clear 每次重建本进程缓存）',
    '  产物: 各 worktree 自己的 dist/ 与 apps/mobile/android/app/build/，天然隔离；绝不可写 D:/repos/jingluo/dist',
    '  判据与清单: docs/ENV-ISOLATION.md',
  ];
  for (const line of lines) ctx.log(line);
}

export async function run(ctx) {
  ctx.log('== env-init：环境初始化与预检（只读）==');
  const strict = Boolean(ctx.flags.strict);
  const files = handoff(ctx.workDir);
  const checks = [];
  const failures = [];
  const warnings = [];

  const record = (id, level, message, data = {}) => {
    checks.push({ id, level, message, ...data });
    if (level === 'fail') failures.push({ id, message });
    if (level === 'warn') warnings.push({ id, message });
    const mark = level === 'ok' ? '✓' : level === 'warn' ? '!' : '✗';
    ctx.log(`  ${mark} ${id}: ${message}`);
  };

  // ── 1. node ────────────────────────────────────────────────────────────
  const node = nodeMajor();
  const wantNode = Math.max(REQUIRED.nodeMajor, declaredNodeMajor());
  record(
    'node',
    node.major >= wantNode ? 'ok' : 'warn',
    `node v${node.version}（要求 ≥ ${wantNode}；engines 只警告不硬失败，与 build-apk.sh 一致）`,
    { major: node.major, required: wantNode },
  );

  // ── 2. JDK ────────────────────────────────────────────────────────────
  const java = resolveJavaHome(ctx);
  if (ctx.dryRun) {
    record('jdk', 'ok', `JAVA_HOME=${java.home || '<未解析>'}（来源 ${java.source}；dry-run 不跑 java -version）`, {
      home: java.home,
      source: java.source,
    });
  } else if (!java.ok) {
    record('jdk', 'fail', `找不到可用的 JDK：JAVA_HOME=${java.home || '<空>'}（来源 ${java.source}）`, {
      home: java.home,
      source: java.source,
      code: 'E_ENV_JDK_MISSING',
    });
  } else {
    const probe = probeJavaMajor(ctx, java.javaBin);
    const required = Number(process.env.REQUIRED_JAVA_MAJOR || REQUIRED.javaMajor);
    const level = !probe.ok ? 'fail' : probe.major >= required ? 'ok' : 'fail';
    record(
      'jdk',
      level,
      `${probe.raw || '<读不出版本>'}（主版本 ${probe.major ?? '?'}，要求 ≥ ${required}）`,
      { home: java.home, source: java.source, major: probe.major, required, javaBin: java.javaBin },
    );
  }

  // ── 3. Android SDK ────────────────────────────────────────────────────
  const sdk = resolveAndroidHome(ctx);
  const survey = surveySdk(sdk.ok ? sdk.home : null);
  record(
    'android-sdk',
    sdk.ok ? 'ok' : 'fail',
    sdk.ok
      ? `ANDROID_HOME=${sdk.home}（来源 ${sdk.source}）；platforms=[${survey.platforms.join(', ')}]`
      : `找不到 Android SDK：ANDROID_HOME=${sdk.home || '<空>'}（来源 ${sdk.source}）`,
    { home: sdk.home, source: sdk.source, platforms: survey.platforms, exists: survey.exists },
  );
  record(
    'platform-tools',
    survey.adb ? 'ok' : 'warn',
    survey.adb ? `adb 就位：${survey.adb}` : 'platform-tools/adb 缺失（只影响真机安装，不影响出包）',
    { adb: survey.adb },
  );
  record(
    'cmdline-tools',
    survey.cmdlineTools ? 'ok' : 'warn',
    survey.cmdlineTools ? `cmdline-tools/latest 就位` : 'cmdline-tools/latest 缺失（sdkmanager 不可用；本仓库出包不依赖它）',
    { cmdlineTools: survey.cmdlineTools },
  );
  if (survey.ndk.length === 0) {
    record('ndk', 'warn', 'ANDROID_HOME/ndk 下没有 NDK 档位（legacy 壳不需要；RN 新架构构建需要）', { ndk: [] });
  } else {
    record('ndk', 'ok', `NDK 档位=[${survey.ndk.join(', ')}]`, { ndk: survey.ndk });
  }

  // ── 4. build-tools（必须钉住）─────────────────────────────────────────
  const buildTools = resolveBuildTools(ctx, { fromEnvJson: false });
  if (!buildTools.pinnedOk) {
    record(
      'build-tools',
      strict ? 'fail' : 'warn',
      buildTools.pinned
        ? `BUILD_TOOLS_VERSION=${buildTools.pinned} 的目录不存在；已安装=[${buildTools.installed.join(', ')}]`
        : `BUILD_TOOLS_VERSION 未设置（build-apk.sh 会硬失败）；已安装=[${buildTools.installed.join(', ')}]，本次临时按最高档 ${buildTools.highest} 探测`,
      { pinned: buildTools.pinned, installed: buildTools.installed, chosen: buildTools.chosen, code: 'E_ENV_BUILD_TOOLS_MISSING' },
    );
  } else {
    record('build-tools', 'ok', `口径钉住 ${buildTools.pinned}（aapt2=${buildTools.aapt2 || '缺失'}）`, {
      pinned: buildTools.pinned,
      installed: buildTools.installed,
      aapt2: buildTools.aapt2,
    });
  }

  // ── 5. Gradle ─────────────────────────────────────────────────────────
  const gradle = surveyGradle(ctx.platform);
  if (!gradle.androidDirExists) {
    record(
      'gradle',
      ctx.platform === 'rn' ? 'warn' : 'fail',
      ctx.platform === 'rn'
        ? `${gradle.androidDir} 还不存在（rn 侧由 prebuild 环节生成，属预期）`
        : `找不到原生工程目录 ${gradle.androidDir}`,
      { wrapperVersion: null, androidDir: gradle.androidDir },
    );
  } else {
    record(
      'gradle',
      gradle.gradlew ? 'ok' : 'fail',
      `wrapper=${gradle.wrapperVersion || '<未声明>'}；gradlew=${gradle.gradlew || '<缺失>'}；local.properties sdk.dir=${gradle.sdkFromLocalProperties || '<无>'}`,
      {
        wrapperVersion: gradle.wrapperVersion,
        gradlew: gradle.gradlew,
        androidDir: gradle.androidDir,
        sdkFromLocalProperties: gradle.sdkFromLocalProperties,
      },
    );
  }

  // ── 6. ninja 版本（AGP 硬编码的那个文件；< 1.13 必然死在长路径上）────────
  // 这一项不是「锦上添花」：它能让 4 分钟后的 gradle 报一句看起来像路径配置的错。
  // 判据见 lib/ninja.mjs：ninja 1.10.2 无条件 `path.size() > MAX_PATH` → 拒绝；
  // 1.13.1+ 才先探测 ntdll!RtlAreLongPathsEnabled。
  const ninja = surveyNinja(ctx, { fromEnvJson: false });
  const ninjaBlocked = ninja.status === NINJA_STATUS.blocked;
  record(
    'ninja',
    ninja.status === NINJA_STATUS.available ? 'ok' : ninjaBlocked && !ctx.dryRun ? 'fail' : 'warn',
    `${ninja.reason}（要求 ≥ ${MIN_NINJA_VERSION}；cmake=${ninja.cmakeVersion || '<无>'}，来源 ${ninja.source}）`,
    {
      status: ninja.status,
      version: ninja.ninjaVersion,
      path: ninja.ninjaPath,
      cmakeVersion: ninja.cmakeVersion,
      cmakeInstalled: ninja.cmakeInstalled,
      declaredCmake: ninja.declaredCmake,
      source: ninja.source,
      ...(ninjaBlocked ? { code: 'E_NINJA_TOO_OLD' } : {}),
    },
  );
  if (ninjaBlocked) {
    // 修复指引直接打在终端上：这是唯一能让「零手工修补」这个缺口有交代的地方
    for (const line of ninjaRepairGuide(ninja)) ctx.log(`  ${line}`);
  }

  // ── 7. LongPathsEnabled（即使 ninja 是新版，开关为 0 也照样失败）─────────
  record(
    'long-paths',
    ninja.longPathsEnabled === true ? 'ok' : ninja.longPathsEnabled === false ? (ctx.dryRun ? 'warn' : 'fail') : 'warn',
    ninja.longPathsEnabled === true
      ? 'LongPathsEnabled=1（长路径已开）'
      : ninja.longPathsEnabled === false
        ? 'LongPathsEnabled=0：换新版 ninja 也会失败（它要求这个开关为 1）'
        : '读不到 LongPathsEnabled（dry-run 不跑 reg query，或该注册表值不存在）',
    { enabled: ninja.longPathsEnabled, applicable: ninja.longPathsApplicable, raw: ninja.longPathsRaw },
  );

  // ── 8. 磁盘 ───────────────────────────────────────────────────────────
  const minMb = MIN_FREE_MB[ctx.platform] || MIN_FREE_MB.legacy;
  const disk = probeDisk(path.parse(ctx.root).root || ctx.root, minMb);
  record(
    'disk',
    disk.ok === false ? 'fail' : 'ok',
    disk.freeMb === null ? `测不到剩余空间（不判失败）；要求 ≥ ${minMb} MiB` : `剩余 ${disk.freeMb} MiB（要求 ≥ ${minMb} MiB）`,
    { freeMb: disk.freeMb, minMb },
  );

  // ── 9. 代理（本机直连不通）────────────────────────────────────────────
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY || null;
  record('proxy', proxy ? 'ok' : 'warn', proxy ? `代理=${proxy}` : '未设置 https_proxy/http_proxy（本机直连 github / maven 不通）', {
    proxy,
  });

  // ── 10. 环境冲突静态检测（check-env-conflicts.mjs，只读，不装包）─────────
  // 为什么放在预检里：store 嵌套 / store 撞车这类问题一旦成立，后面任何一次 install 都会
  // 静默打断别的 worktree 的链接，而报错会出现在**别的**环节（Metro / tsc / gradle），
  // 定位成本极高。这里提前一次性把配置层面的冲突打出来。
  const envConflicts = surveyEnvConflicts(ctx);
  const conflictLevel =
    envConflicts.status === 'fail' ? 'blocked' : envConflicts.status === 'warn' ? 'warn' : envConflicts.status === 'clean' ? 'ok' : 'warn';
  record(
    'env-conflicts',
    conflictLevel,
    envConflicts.status === 'fail'
      ? `阻断：${envConflicts.fails.length} 条 fail 冲突（${envConflicts.fails.map((item) => item.rule).join(', ')}）`
      : envConflicts.status === 'warn'
        ? `${envConflicts.warns.length} 条 warn：${envConflicts.warns.map((item) => item.rule).join(', ')}`
        : envConflicts.status === 'clean'
          ? `无冲突（已检查 ${envConflicts.worktrees.length} 个 worktree${envConflicts.sharedSafe.length ? `；全局 CAS 共享安全 ${envConflicts.sharedSafe.length} 处` : ''}）`
          : `检测未完成：${envConflicts.error || '未知原因'}`,
    {
      status: envConflicts.status,
      fails: envConflicts.fails,
      warns: envConflicts.warns,
      ...(envConflicts.error ? { error: envConflicts.error } : {}),
    },
  );
  if (envConflicts.status === 'fail') {
    ctx.log('  !! 环境冲突阻断（env-init 不抛异常，交由 package 的前置检查拦截）：');
    for (const item of envConflicts.fails) ctx.log(`     ✗ [${item.rule}] ${item.message}`);
  }

  const meta = {
    platform: ctx.platform,
    generatedAt: new Date().toISOString(),
    dryRun: Boolean(ctx.dryRun),
    // 预检总状态：blocked = 配置层面已有 fail 冲突（不抛异常，交给 package 的前置检查拦）
    status: envConflicts.status === 'fail' ? 'blocked' : 'ok',
    // 环境冲突结论（scripts/check-env-conflicts.mjs）：{ status, fails[], warns[] }
    envConflicts: {
      status: envConflicts.status,
      fails: envConflicts.fails,
      warns: envConflicts.warns,
    },
    resolved: {
      node: node.version,
      javaHome: java.home,
      javaHomeSource: java.source,
      androidHome: sdk.home,
      androidHomeSource: sdk.source,
      buildToolsVersion: buildTools.chosen,
      buildToolsPinned: buildTools.pinned,
      gradleWrapper: gradle.wrapperVersion,
      proxy,
      // 机器级前置条件（不进版本库，只在这台机器上成立）：下游 package 直接读这四个键判死
      ninjaVersion: ninja.ninjaVersion,
      ninjaPath: ninja.ninjaPath,
      longPathsEnabled: ninja.longPathsEnabled,
      ninjaStatus: ninja.status,
    },
    // 同一份结论的第二处落点：`ninja` 块给人看细节（判据、候选档位、注册表原值）
    ninja: {
      status: ninja.status,
      version: ninja.ninjaVersion,
      path: ninja.ninjaPath,
      longPathsEnabled: ninja.longPathsEnabled,
      cmakeVersion: ninja.cmakeVersion,
      reason: ninja.reason,
      source: ninja.source,
    },
    details: {
      platforms: survey.platforms,
      ndk: survey.ndk,
      buildToolsInstalled: buildTools.installed,
      diskFreeMb: disk.freeMb,
      cmakeInstalled: ninja.cmakeInstalled,
      ninjaProbe: ninja.probeRaw || null,
      longPathsRaw: ninja.longPathsRaw || null,
    },
    checks,
    warnings,
    failures,
  };

  // dry-run 也要说清「真跑会不会死在环境上」：预检本身不跑命令，缺件必须显式标记
  const wouldFail = !ctx.dryRun
    ? null
    : envConflicts.status === 'fail'
      ? 'E_ENV_STORE_CONFLICT'
      : !java.ok
        ? 'E_ENV_JDK_MISSING'
        : !sdk.ok
          ? 'E_ENV_SDK_MISSING'
          : !buildTools.ok
            ? 'E_ENV_BUILD_TOOLS_MISSING'
            : ninja.status === NINJA_STATUS.blocked
              ? 'E_NINJA_TOO_OLD'
              : disk.ok === false
                ? 'E_ENV_DISK_LOW'
                : null;
  meta.wouldFail = wouldFail;

  if (!ctx.dryRun) {
    writeJson(files.envJson, meta);
    ctx.log(`  已写 ${files.envJson}`);
  }

  if (failures.length > 0) {
    const first = failures[0];
    const code =
      first.id === 'jdk'
        ? 'E_ENV_JDK_TOO_OLD'
        : first.id === 'android-sdk'
          ? 'E_ENV_SDK_MISSING'
          : first.id === 'build-tools'
            ? 'E_ENV_BUILD_TOOLS_MISSING'
            : first.id === 'ninja'
              ? 'E_NINJA_TOO_OLD'
              : first.id === 'long-paths'
                ? 'E_LONG_PATHS_DISABLED'
                : first.id === 'disk'
                  ? 'E_ENV_DISK_LOW'
                  : 'E_ENV_SDK_MISSING';
    throw new BuildError(code, `环境预检未通过：${failures.map((item) => item.message).join('；')}`, {
      detail: JSON.stringify(meta.checks.filter((c) => c.level === 'fail'), null, 2) +
        (ninja.status === NINJA_STATUS.blocked ? `\n\n${ninjaRepairGuide(ninja).join('\n')}` : ''),
      hint: ninja.status === NINJA_STATUS.blocked ? `换掉 AGP 硬编码的 ninja：见 docs/BUILD.md「Windows 长路径与 ninja 版本」` : '',
    });
  }

  if (!ctx.dryRun || ctx.flags.json) {
    ctx.log('');
    ctx.log(`  JSON（机器可读，同 ${files.envJson}）：`);
    ctx.log(JSON.stringify(meta, null, 2).replace(/^/gm, '  '));
  } else {
    ctx.log(`  (dry-run：完整 JSON 只在真跑 / --json 时打印；解析结果 ${JSON.stringify(meta.resolved)})`);
  }

  ctx.log('');
  isolationHints(ctx, files);

  if (wouldFail) ctx.log(`  ! 真跑会失败：${wouldFail}`);

  return result(ctx.dryRun ? [] : [files.envJson], {
    platform: ctx.platform,
    javaHome: java.home,
    androidHome: sdk.home,
    buildTools: buildTools.chosen,
    buildToolsSource: buildTools.source,
    gradleWrapper: gradle.wrapperVersion,
    ninjaStatus: ninja.status,
    ninjaVersion: ninja.ninjaVersion,
    ninjaPath: ninja.ninjaPath,
    longPathsEnabled: ninja.longPathsEnabled,
    warnings: warnings.length,
    envJson: ctx.dryRun ? null : files.envJson,
    wouldFail,
    status: meta.status,
    envConflicts: envConflicts.status,
  });
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'env-init',
    help: 'env-init.mjs —— 环境预检（只读）：node scripts/build/env-init.mjs [--platform legacy|rn] [--strict] [--json]',
  });
}