#!/usr/bin/env node
/**
 * install.mjs —— 环节 1/7：依赖安装（Issue #7）。
 *
 * 只做一件事：把「装依赖」这件事从构建流程里单独拎出来，并且**区分两种上下文**：
 *   --scope root（默认，legacy 壳）    根工作区：pnpm install，覆盖 packages/* 与 apps/*
 *   --scope rn                        RN 侧：只针对 apps/mobile 装（-C apps/mobile）
 *   加 --isolated（仅 rn）             连 workspace 也不认，当成独立仓库装（--ignore-workspace）
 *
 * 为什么必须区分：根工作区装了不等于 RN 侧能用（apps/mobile 有自己的依赖面），
 * 反过来 RN 侧装失败也不该拖住 legacy 壳的编译。把两者塞进一个 `pnpm install` 里，
 * 出问题时就分不清是「谁的依赖坏了」。
 *
 * 硬事实（别改）：pnpm 必须走 corepack 的那份 js —— 本机 PATH 里没有可用 pnpm。
 *
 * 用法：
 *   node scripts/build/install.mjs                          # 根工作区
 *   node scripts/build/install.mjs --scope rn               # RN 侧
 *   node scripts/build/install.mjs --scope rn --isolated    # RN 侧独立装
 *   node scripts/build/install.mjs --dry-run                # 只打印计划
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import { commandLine, exec } from './lib/exec.mjs';
import { resolvePnpm } from './lib/env.mjs';

function scopeOf(ctx) {
  const scope = String(ctx.flags.scope || (ctx.platform === 'rn' ? 'rn' : 'root'));
  if (scope !== 'root' && scope !== 'rn') {
    throw new BuildError('E_BAD_ARGS', `--scope 只接受 root / rn，收到 ${scope}`);
  }
  return scope;
}

function planOf(ctx) {
  const scope = scopeOf(ctx);
  const pnpm = resolvePnpm();
  const isolated = Boolean(ctx.flags.isolated);
  const cwd = scope === 'rn' ? path.join(ctx.root, 'apps', 'mobile') : ctx.root;
  // cwd 已经切到 apps/mobile，就不要再加 -C（-C 是相对进程 cwd 解析的，会变成 apps/mobile/apps/mobile）
  const args = [...pnpm.prefix, 'install', '--frozen-lockfile=false'];
  if (isolated && scope === 'rn') args.push('--ignore-workspace');
  return {
    scope,
    isolated,
    cwd,
    steps: [
      {
        label: `pnpm install（scope=${scope}${isolated ? '，isolated' : ''}）`,
        command: pnpm.command,
        args,
        cwd,
        code: 'E_INSTALL_FAILED',
      },
    ],
    expectModules: path.join(cwd, 'node_modules'),
    pnpm,
  };
}

export function describe(ctx) {
  const plan = planOf(ctx);
  return {
    title: '1/7 依赖安装（两种上下文：根工作区 / RN 侧）',
    commands: plan.steps.map((step) => `${step.label} → ${commandLine(step.command, step.args)}（cwd=${step.cwd}）`),
    artifacts: [`${path.relative(ctx.root, plan.expectModules)}/`],
  };
}

export async function run(ctx) {
  ctx.log('== install：依赖安装 ==');
  const plan = planOf(ctx);
  ctx.log(`  scope=${plan.scope}  cwd=${plan.cwd}`);
  if (!plan.pnpm.ok && !ctx.dryRun) {
    throw new BuildError('E_INSTALL_PNPM_MISSING', `找不到 corepack 的 pnpm.js（${plan.pnpm.entry || 'C:/Users/gzb/AppData/Local/pi-node/current/node_modules/corepack/dist/pnpm.js'}），PATH 里也没有可用的 pnpm`);
  }
  if (!plan.pnpm.ok) ctx.log('  (corepack 的 pnpm.js 不存在，计划里退回 PATH 的 pnpm)');

  for (const step of plan.steps) {
    exec(ctx, step.label, step.command, step.args, { cwd: step.cwd, code: step.code, timeoutMs: 0 });
  }

  if (ctx.dryRun) {
    const wouldFail = plan.pnpm.ok ? null : 'E_INSTALL_PNPM_MISSING';
    if (wouldFail) ctx.log(`  ! 真跑会失败：${wouldFail}`);
    return result([], { scope: plan.scope, planOnly: true, expectModules: plan.expectModules, wouldFail });
  }

  if (!fs.existsSync(plan.expectModules)) {
    throw new BuildError('E_INSTALL_NODE_MODULES_MISSING', `安装结束但找不到 ${plan.expectModules}`);
  }

  return result([plan.expectModules], {
    scope: plan.scope,
    pnpm: plan.pnpm.source,
    lockfile: fs.existsSync(path.join(ctx.root, 'pnpm-lock.yaml')),
  });
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'install',
    help: 'install.mjs —— 依赖安装：node scripts/build/install.mjs [--scope root|rn] [--isolated] [--dry-run]',
  });
}
