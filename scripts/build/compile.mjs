#!/usr/bin/env node
/**
 * compile.mjs —— 环节 3/7：代码编译（Issue #7）。
 *
 * 两种平台两条路，这一环只负责「源码 → 可执行的 JS 产物」，不碰原生工程：
 *
 *   legacy（Capacitor 壳）：跑 scripts/build.mjs（= 等价 `pnpm build`，rspack），
 *     产物 dist/，断言 dist/index.html 存在（build-apk.sh 也是这么断言的）。
 *   rn（Expo/RN）：跑 expo `export:embed`，产物是离线 JS bundle + assets，
 *     **输出到工作目录**（$TMP/jingluo-build/rn/），不写 apps/mobile/ ——
 *     apps/mobile 有别的代理在改，而且 gradle 的 createBundleReleaseJsAndAssets
 *     在 package 环节会自己再打一次 bundle（RN 官方链路）。本环节的 bundle 是
 *     「能独立验证编译通不通」的那份证据，不是打包的输入。
 *
 * 产物记录（交接）：`$TMP/jingluo-build/compile.json` ——
 * `{artifact, outputDir, bytes, sha256, files[], fileCount}`。
 * 以前 paths.mjs 声明了 compileJson 却没人写（声明即谎言）：编译产物「是哪一份、多大、
 * 哈希多少」只能靠事后去 dist/ 数文件，出包之后完全无法回溯。现在它真的写了，
 * 而且 `files[]` 是**相对 outputDir 的清单**，可以直接对比两次编译。
 *
 * 用法：
 *   node scripts/build/compile.mjs                    # legacy：rspack → dist/
 *   node scripts/build/compile.mjs --platform rn      # rn：JS bundle → $TMP
 *   node scripts/build/compile.mjs --dry-run
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import { commandLine, exec } from './lib/exec.mjs';
import { resolveExpoCli } from './lib/env.mjs';
import { exists, handoff, P, writeJson } from './lib/paths.mjs';

/** 文件清单上限：够看结构，也不至于把 compile.json 写成几 MB */
const FILE_LIST_LIMIT = 500;

function planOf(ctx) {
  if (ctx.platform === 'legacy') {
    const out = P.distIndex;
    return {
      artifact: out,
      meta: { variant: 'legacy', output: out },
      steps: [
        {
          label: 'rspack 构建（等价 pnpm build）',
          command: process.execPath,
          args: [path.join(ctx.root, 'scripts', 'build.mjs')],
          cwd: ctx.root,
          env: { ...process.env, NODE_ENV: 'production' },
          code: 'E_COMPILE_FAILED',
        },
      ],
      outputDir: P.dist,
    };
  }

  const bundleDir = path.join(ctx.workDir, 'rn');
  const bundle = path.join(bundleDir, 'index.android.bundle');
  const assets = path.join(bundleDir, 'assets');
  const expoCli = resolveExpoCli(P.mobile);
  const args = expoCli
    ? [
        expoCli,
        'export:embed',
        '--platform',
        'android',
        '--dev',
        'false',
        '--bundle-output',
        bundle,
        '--assets-dest',
        assets,
      ]
    : ['<未解析到 @expo/cli>', 'export:embed', '--platform', 'android', '--dev', 'false'];
  return {
    artifact: bundle,
    meta: { variant: 'rn', output: bundle, expoCli },
    steps: [
      {
        label: 'expo export:embed（RN 离线 JS bundle）',
        command: process.execPath,
        args,
        cwd: P.mobile,
        env: { ...process.env, NODE_ENV: 'production' },
        code: 'E_COMPILE_FAILED',
        skip: !expoCli,
      },
    ],
    outputDir: bundleDir,
  };
}

/** 目录下的文件清单（相对路径 + 字节数），排序后截断 */
function listFiles(dir, limit = FILE_LIST_LIMIT) {
  const out = [];
  let total = 0;
  const walk = (current, prefix) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), rel);
        continue;
      }
      total += 1;
      if (out.length < limit) {
        let bytes = null;
        try {
          bytes = fs.statSync(path.join(current, entry.name)).size;
        } catch {
          /* 读不到大小就记 null */
        }
        out.push({ path: rel, bytes });
      }
    }
  };
  walk(dir, '');
  return { files: out, fileCount: total, truncated: total > out.length };
}

function sha256Of(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

export function describe(ctx) {
  const plan = planOf(ctx);
  const files = handoff(ctx.workDir);
  return {
    title: `3/7 代码编译（${ctx.platform === 'legacy' ? 'rspack → dist/' : 'RN JS bundle → 工作目录'}）`,
    commands: [
      ...plan.steps.map((step) =>
        step.skip
          ? `${step.label} → 解析不到 @expo/cli（apps/mobile 依赖未装）`
          : `${step.label} → ${commandLine(step.command, step.args)}（cwd=${step.cwd}）`,
      ),
      `产物：${plan.artifact}`,
      `交接：${files.compileJson}（outputDir / 文件清单 / sha256）`,
    ],
    artifacts: [plan.artifact, files.compileJson],
  };
}

export async function run(ctx) {
  ctx.log(`== compile：代码编译（platform=${ctx.platform}）==`);
  const plan = planOf(ctx);
  const files = handoff(ctx.workDir);

  const wouldFail = plan.steps.some((step) => step.skip) ? 'E_COMPILE_FAILED' : null;

  for (const step of plan.steps) {
    if (step.skip) {
      if (ctx.dryRun) {
        ctx.log(`  ! ${step.label}：解析不到 @expo/cli，真跑会失败（先跑 --step install --scope rn）`);
        continue;
      }
      throw new BuildError('E_COMPILE_FAILED', '解析不到 apps/mobile 里的 @expo/cli（RN 侧依赖没装？）', {
        hint: '先跑 node scripts/build/install.mjs --scope rn',
      });
    }
    if (ctx.platform === 'rn') fs.mkdirSync(plan.outputDir, { recursive: true });
    exec(ctx, step.label, step.command, step.args, { cwd: step.cwd, env: step.env, code: step.code });
  }

  if (ctx.dryRun) {
    if (wouldFail) ctx.log(`  ! 真跑会失败：${wouldFail}`);
    return result([], { ...plan.meta, planOnly: true, compileJson: files.compileJson, wouldFail });
  }

  if (!exists(plan.artifact)) {
    throw new BuildError('E_COMPILE_OUTPUT_MISSING', `编译命令返回成功，但产物不存在：${plan.artifact}`);
  }
  const size = fs.statSync(plan.artifact).size;
  const sha256 = sha256Of(plan.artifact);
  const listing = listFiles(plan.outputDir);
  ctx.log(`  产物: ${plan.artifact}（${size} 字节，sha256=${sha256 ? sha256.slice(0, 16) : '<读不到>'}…）`);

  const compileMeta = {
    platform: ctx.platform,
    mode: ctx.mode,
    variant: plan.meta.variant,
    artifact: plan.artifact,
    outputDir: plan.outputDir,
    bytes: size,
    sha256,
    ...listing,
    generatedAt: new Date().toISOString(),
  };
  writeJson(files.compileJson, compileMeta);
  ctx.log(`  交接: ${files.compileJson}（${listing.fileCount} 个文件）`);

  return result([plan.artifact, files.compileJson], { ...plan.meta, bytes: size, sha256, ...listing, compileJson: files.compileJson });
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'compile',
    help: 'compile.mjs —— 代码编译：node scripts/build/compile.mjs [--platform legacy|rn] [--dry-run]',
  });
}
