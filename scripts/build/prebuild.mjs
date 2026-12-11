#!/usr/bin/env node
/**
 * prebuild.mjs —— 环节 4/7：原生工程生成 / 同步（Issue #7）。
 *
 * 「生成或更新 android/」这件事在两个平台上是两个命令，但语义是同一个位置：
 *   legacy（Capacitor 壳）：`pnpm exec cap sync android`
 *     把 dist/ 同步进 android/app/src/main/assets/public，并同步插件与 gradle 依赖
 *     —— 这就是 build-apk.sh 的「步骤 2/3」，也是旧脚本里唯一会动原生工程的环节。
 *   rn（Expo）：`expo prebuild --platform android --no-install`
 *     从 app.config.ts 生成 apps/mobile/android/。
 *     必须带 NODE_OPTIONS=--require apps/mobile/plugins/prebuild-compat.cjs 垫片
 *     （本仓库路径含非 ASCII：不带它 fs.cpSync 静默失效、tinyglobby 死循环，
 *      见 plugins/prebuild-compat.cjs 与 W14-06-REPORT.md）。
 *
 * 这一环**只生成原生工程**，不编译、不打包、不签名。产物是目录，不是 APK。
 *
 * 用法：
 *   node scripts/build/prebuild.mjs                 # legacy：cap sync android
 *   node scripts/build/prebuild.mjs --platform rn    # rn：expo prebuild
 *   node scripts/build/prebuild.mjs --platform rn --clean   # 先删 apps/mobile/android 再生成
 *   node scripts/build/prebuild.mjs --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import { commandLine, exec } from './lib/exec.mjs';
import { buildToolEnv, resolveAndroidHome, resolveExpoCli, resolveJavaHome, resolvePnpm } from './lib/env.mjs';
import { exists, P } from './lib/paths.mjs';

const COMPAT_SHIM = path.join(P.mobile, 'plugins', 'prebuild-compat.cjs');

function planOf(ctx) {
  if (ctx.platform === 'legacy') {
    const pnpm = resolvePnpm();
    return {
      artifact: path.join(P.legacyAndroid, 'app', 'src', 'main', 'assets', 'public', 'index.html'),
      artifactDir: P.legacyAndroid,
      meta: { variant: 'legacy', sync: 'cap sync android' },
      steps: [
        {
          label: 'cap sync android（dist → assets/public）',
          command: pnpm.command,
          args: [...pnpm.prefix, 'exec', 'cap', 'sync', 'android'],
          cwd: ctx.root,
          code: 'E_PREBUILD_FAILED',
        },
      ],
    };
  }

  const expoCli = resolveExpoCli(P.mobile);
  const env = buildToolEnv(resolveJavaHome(ctx).home, resolveAndroidHome(ctx).home);
  // NODE_OPTIONS 由 node 自己解析，其中的 \ 会被当转义吃掉
  // （实测 D:\\\\repos\\\\... 变成 D:repos...，报 Cannot find module）。
  // 统一用正斜杠：Windows 的 node / cmd 都接受，且无需再包引号。
  const COMPAT_SHIM_OPT = COMPAT_SHIM.replace(/\\/g, '/')
  env.NODE_OPTIONS = env.NODE_OPTIONS
    ? `${env.NODE_OPTIONS} --require ${COMPAT_SHIM_OPT}`
    : `--require ${COMPAT_SHIM_OPT}`;
  return {
    artifact: path.join(P.mobileAndroid, 'app', 'build.gradle'),
    artifactDir: P.mobileAndroid,
    meta: { variant: 'rn', prebuild: 'expo prebuild --platform android', compatShim: COMPAT_SHIM },
    clean: Boolean(ctx.flags.clean),
    steps: [
      {
        label: 'expo prebuild --platform android --no-install',
        command: process.execPath,
        args: expoCli ? [expoCli, 'prebuild', '--platform', 'android', '--no-install'] : ['<未解析到 @expo/cli>', 'prebuild'],
        cwd: P.mobile,
        env,
        code: 'E_PREBUILD_FAILED',
        skip: !expoCli,
      },
    ],
  };
}

export function describe(ctx) {
  const plan = planOf(ctx);
  const commands = [];
  if (plan.clean) commands.push(`rm -rf ${plan.artifactDir}（--clean）`);
  commands.push(
    ...plan.steps.map((step) =>
      step.skip
        ? `${step.label} → 解析不到 @expo/cli（apps/mobile 依赖未装）`
        : `${step.label} → ${commandLine(step.command, step.args)}（cwd=${step.cwd}）`,
    ),
  );
  if (plan.meta.compatShim) commands.push(`NODE_OPTIONS 追加 --require ${plan.meta.compatShim}`);
  return {
    title: `4/7 原生工程生成 / 同步（${ctx.platform === 'legacy' ? 'cap sync android' : 'expo prebuild'}）`,
    commands,
    artifacts: [plan.artifactDir],
  };
}

export async function run(ctx) {
  ctx.log(`== prebuild：原生工程生成 / 同步（platform=${ctx.platform}）==`);
  const plan = planOf(ctx);

  if (plan.clean) {
    ctx.log(`  清理 ${plan.artifactDir}`);
    if (ctx.dryRun) {
      ctx.log('    (--dry-run：未删除)');
    } else if (exists(plan.artifactDir)) {
      fs.rmSync(plan.artifactDir, { recursive: true, force: true });
    }
  }

  for (const step of plan.steps) {
    if (step.skip) {
      if (ctx.dryRun) {
        ctx.log(`  ! ${step.label}：解析不到 @expo/cli，真跑会失败（先跑 --step install --scope rn）`);
        continue;
      }
      throw new BuildError('E_PREBUILD_FAILED', '解析不到 apps/mobile 里的 @expo/cli（RN 侧依赖没装？）', {
        hint: '先跑 node scripts/build/install.mjs --scope rn',
      });
    }
    if (ctx.platform === 'legacy' && !exists(plan.artifact) && !ctx.dryRun) {
      // 同步是「拿 dist/ 去灌原生工程」，dist/ 不存在时 cap sync 也会失败，但报错不直观
      if (!exists(P.distIndex)) {
        throw new BuildError('E_PREBUILD_OUTPUT_MISSING', `dist/index.html 不存在：cap sync 无内容可同步（先跑 --step compile）`);
      }
    }
    exec(ctx, step.label, step.command, step.args, { cwd: step.cwd, env: step.env || process.env, code: step.code });
  }

  if (ctx.dryRun) {
    const wouldFail = plan.steps.some((step) => step.skip)
      ? 'E_PREBUILD_FAILED'
      : ctx.platform === 'legacy' && !exists(P.distIndex)
        ? 'E_PREBUILD_OUTPUT_MISSING'
        : null;
    if (wouldFail) ctx.log(`  ! 真跑会失败：${wouldFail}`);
    return result([], { ...plan.meta, planOnly: true, wouldFail });
  }

  if (!exists(plan.artifactDir)) {
    throw new BuildError('E_PREBUILD_OUTPUT_MISSING', `命令成功但原生工程目录不存在：${plan.artifactDir}`);
  }
  if (!exists(plan.artifact)) {
    throw new BuildError('E_PREBUILD_OUTPUT_MISSING', `原生工程生成了，但缺关键文件：${plan.artifact}`, {
      hint: ctx.platform === 'rn' ? 'prebuild 没跑完或 compat 垫片缺失' : 'cap sync 没把 dist/ 同步进去',
    });
  }

  ctx.log(`  原生工程就位: ${plan.artifactDir}`);
  return result([plan.artifactDir], { ...plan.meta, artifactDir: plan.artifactDir });
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'prebuild',
    help: 'prebuild.mjs —— 原生工程生成：node scripts/build/prebuild.mjs [--platform legacy|rn] [--clean] [--dry-run]',
  });
}
