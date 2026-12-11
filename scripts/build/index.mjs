#!/usr/bin/env node
/**
 * index.mjs —— 构建编排器（Issue #7）：把七个环节按顺序串起来，或者只跑其中一个。
 *
 * 七步（顺序即依赖：后一步读前一步落在磁盘上的产物，**不共享内存状态**）：
 *   install → env-init → compile → prebuild → sign → package → verify
 *
 * 用法：
 *   node scripts/build/index.mjs --all --dry-run        # 打印完整七步计划（不执行任何命令）
 *   node scripts/build/index.mjs --all                  # 串跑七步
 *   node scripts/build/index.mjs --step sign --dry-run  # 单跑某一步
 *   node scripts/build/index.mjs --from prebuild        # 从某一步续跑（前面的步骤当已完成）
 *   node scripts/build/index.mjs --list                 # 只列七步
 *   公共开关：--platform legacy|rn  --mode release|debug  --json  --work-dir <dir>
 *
 * 失败语义：任一环节抛带 code 的错误 → 立即停链，打印「环节名 + 失败码 + 原始报错尾巴」。
 * 这就是「任一环节失败能定位到环节名与原始报错」那条验收标准。
 *
 * 与 build-apk.sh 的对应关系（旧脚本四步 → 新体系七步）：
 *   步骤 1/3 pnpm build            → compile（install 前置；env-init 是它没做的预检）
 *   步骤 2/3 cap sync android      → prebuild
 *   步骤 3/3 gradlew assembleXxx   → package（gradle 内部顺带签名 → sign 是它的材料前置校验）
 *   步骤 4 debuggable 关卡 + aapt2 → verify（并补上 versionCode / 证书指纹 / 体积）
 * 旧脚本的 keystore 自动生成 → 不在新体系里做（那是「一次性本机准备」，不是构建环节）
 */

import fs from 'node:fs';
import { allowedFlags, makeCtx, parseArgs, unknownFlags } from './lib/cli.mjs';
import { BuildError, explainCode } from './lib/errors.mjs';
import { handoff } from './lib/paths.mjs';
import * as installStep from './install.mjs';
import * as envInitStep from './env-init.mjs';
import * as compileStep from './compile.mjs';
import * as prebuildStep from './prebuild.mjs';
import * as signStep from './sign.mjs';
import * as packageStep from './package.mjs';
import * as verifyStep from './verify.mjs';

/** 七步注册表：order 即依赖顺序 */
const STEPS = [
  { name: 'install', module: installStep, purpose: '依赖安装（root / rn 两种上下文）' },
  { name: 'env-init', module: envInitStep, purpose: '环境预检（JDK / SDK / Gradle / ninja 版本 / 长路径 / 磁盘）→ JSON' },
  { name: 'compile', module: compileStep, purpose: '代码编译（legacy: rspack→dist/；rn: JS bundle）' },
  { name: 'prebuild', module: prebuildStep, purpose: '原生工程生成（legacy: cap sync；rn: expo prebuild）' },
  { name: 'sign', module: signStep, purpose: '签名材料 + 证书指纹校验（不打印口令）' },
  { name: 'package', module: packageStep, purpose: '打包（gradle assembleRelease / assembleDebug）' },
  { name: 'verify', module: verifyStep, purpose: '产物校验（包名 / 版本 / debuggable / 指纹 / 体积）' },
];

const NAMES = STEPS.map((step) => step.name);

function usage() {
  return [
    '构建编排器（Issue #7）—— 七个可独立执行、可独立验证的环节',
    '',
    '  node scripts/build/index.mjs --all [--dry-run]      串跑七步（dry-run 只打印计划）',
    '  node scripts/build/index.mjs --step <name>          只跑一步',
    '  node scripts/build/index.mjs --from <name>          从某一步起续跑',
    '  node scripts/build/index.mjs --list                 列出七步',
    '',
    `  步骤名: ${NAMES.join(' / ')}`,
    `  公共开关: ${[...allowedFlags('index')].map((key) => `--${key}`).join(' ')}`,
    '  各步开关:',
    ...NAMES.map((name) => {
      const own = [...allowedFlags(name)].filter((key) => !allowedFlags('index').has(key));
      return `    ${name.padEnd(9)} ${own.map((key) => `--${key}`).join(' ') || '（无）'}`;
    }),
    '  说明: 只有登记的开关会被模块读到；打错/不认识的开关会报警告（不再静默忽略）',
  ].join('\n');
}

function resolveChain(flags) {
  const step = flags.step ? String(flags.step) : null;
  const from = flags.from ? String(flags.from) : null;
  const picked = [];
  if (step) {
    if (!NAMES.includes(step)) {
      throw new BuildError('E_UNKNOWN_STEP', `未知步骤 ${step}（合法值：${NAMES.join(' / ')}）`);
    }
    picked.push(...STEPS.filter((item) => item.name === step));
  } else if (from) {
    const index = NAMES.indexOf(from);
    if (index === -1) throw new BuildError('E_UNKNOWN_STEP', `--from 的步骤不认识：${from}（合法值：${NAMES.join(' / ')}）`);
    picked.push(...STEPS.slice(index));
  } else if (flags.all) {
    picked.push(...STEPS);
  }
  return picked;
}

function printPlan(ctx, chain) {
  ctx.log(`构建计划（platform=${ctx.platform}, mode=${ctx.mode}, dryRun=${ctx.dryRun}）`);
  ctx.log('─'.repeat(78));
  const all = chain.length === STEPS.length;
  chain.forEach((step, index) => {
    const ordinal = `${all ? `${index + 1}/7` : NAMES.indexOf(step.name) + 1 + '/7'}`;
    let plan = { title: '', commands: [], artifacts: [] };
    try {
      plan = step.module.describe(ctx);
    } catch (err) {
      plan = { title: `（describe 失败：${err.message}）`, commands: [], artifacts: [] };
    }
    ctx.log(`[${ordinal}] ${step.name} —— ${step.purpose}`);
    ctx.log(`      ${plan.title}`);
    for (const command of plan.commands) ctx.log(`      · ${command}`);
    if (plan.artifacts.length) ctx.log(`      产物: ${plan.artifacts.join(', ')}`);
    ctx.log('');
  });
  ctx.log('─'.repeat(78));
}

async function main() {
  const argv = process.argv.slice(2);
  const { flags } = parseArgs(argv);
  if (flags.help || argv.length === 0) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (flags.list) {
    STEPS.forEach((step, index) => process.stdout.write(`${index + 1}. ${step.name.padEnd(9)} ${step.purpose}\n`));
    return;
  }

  let ctx;
  try {
    ctx = makeCtx(argv);
  } catch (err) {
    process.stderr.write(`✗ index [${err.code || 'E_BAD_ARGS'}] ${err.message}\n`);
    process.exitCode = 2;
    return;
  }

  let chain;
  try {
    chain = resolveChain(flags);
  } catch (err) {
    process.stderr.write(`✗ index [${err.code}] ${err.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (chain.length === 0) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  printPlan(ctx, chain);

  const stray = unknownFlags(ctx.flags, ['index', ...NAMES]);
  if (stray.length) {
    ctx.warn(`不认识的开关（没有任何模块读它，已忽略）：${stray.map((key) => `--${key}`).join(' ')}`);
    ctx.warn(`  合法开关见 --help`);
  }

  const records = [];
  for (const [index, step] of chain.entries()) {
    const started = Date.now();
    ctx.log(`\n${'='.repeat(78)}`);
    ctx.log(`▶ ${step.name}（${index + 1}/${chain.length}）${ctx.dryRun ? ' [dry-run]' : ''}`);
    ctx.log('='.repeat(78));
    try {
      const outcome = (await step.module.run(ctx)) || {};
      // ok:false = 「跑完了但判据没过」（模块自己判定，见 lib/cli.mjs 的 result()），
      // 与 throw「执行没完成」同样是失败，同样停链 —— 但产物仍留在 record.artifacts 里。
      const ok = outcome.ok !== false;
      const record = {
        step: step.name,
        ok,
        artifacts: outcome.artifacts || [],
        meta: outcome.meta || {},
        ms: Date.now() - started,
        ...(ok ? {} : { code: outcome.code || 'E_UNEXPECTED', message: outcome.message || '模块判定失败' }),
      };
      if (ok) {
        records.push(record);
        const wouldFail = record.meta.wouldFail;
        ctx.log(`✓ ${step.name} ok（${record.ms}ms）${wouldFail ? `  ! 真跑会失败：${wouldFail}` : ''}`);
      } else {
        records.push(record);
        reportFailure(step.name, record, records);
        process.exitCode = 1;
        await writeReport(ctx, records);
        return;
      }
    } catch (err) {
      const code = err.code || 'E_UNEXPECTED';
      const record = { step: step.name, ok: false, code, message: err.message, ms: Date.now() - started };
      records.push(record);
      reportFailure(step.name, { ...record, hint: err.hint, detail: err.detail, command: err.command, stack: err.stack }, records);
      process.exitCode = 1;
      await writeReport(ctx, records);
      return;
    }
  }

  await writeReport(ctx, records);
  const summary = records.map((item) => `${item.step}:${item.ok ? 'ok' : 'fail'}`).join(' ');
  // dry-run 全绿 ≠ 没问题：缺材料的步骤会把「真跑会抛的码」放在 meta.wouldFail 里，这里必须显式报出来
  const wouldFails = records.filter((item) => item.meta && item.meta.wouldFail);
  ctx.log(`\n${'='.repeat(78)}`);
  ctx.log(`全部完成（${chain.length} 步）：${summary}${ctx.dryRun ? '  [dry-run：未执行任何真实命令]' : ''}`);
  if (wouldFails.length) {
    ctx.log(`! dry-run 计划里 ${wouldFails.length} 步真跑会失败：`);
    wouldFails.forEach((item) => ctx.log(`    ${item.step} → ${item.meta.wouldFail}`));
  }
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: records.every((item) => item.ok),
          dryRun: ctx.dryRun,
          wouldFail: wouldFails.map((item) => ({ step: item.step, code: item.meta.wouldFail })),
          records,
        },
        null,
        2,
      ) + '\n',
    );
  }
}

function reportFailure(name, info, records) {
  const code = info.code || 'E_UNEXPECTED';
  process.stderr.write(`\n${'='.repeat(78)}\n`);
  process.stderr.write(`✗ 环节 ${name} 失败 [${code}]\n`);
  process.stderr.write(`  消息: ${info.message || '（无）'}\n`);
  if (info.command) process.stderr.write(`  命令: ${info.command}\n`);
  if (info.hint) process.stderr.write(`  修复: ${info.hint}\n`);
  if (info.detail) process.stderr.write(`  原始输出（末 20 行）:\n${info.detail.replace(/^/gm, '    ')}\n`);
  if (code === 'E_UNEXPECTED' && info.stack) process.stderr.write(`${info.stack}\n`);
  process.stderr.write(`  ${explainCode(code)}\n`);
  process.stderr.write(`  已完成的步骤: ${records.filter((item) => item.ok).map((item) => item.step).join(' → ') || '<无>'}\n`);
  process.stderr.write(`  续跑命令: node scripts/build/index.mjs --from ${name}\n`);
}

async function writeReport(ctx, records) {
  if (ctx.dryRun) return;
  try {
    const files = handoff(ctx.workDir);
    fs.mkdirSync(files.dir, { recursive: true });
    const file = files.runJson;
    fs.writeFileSync(
      file,
      JSON.stringify({ platform: ctx.platform, mode: ctx.mode, at: new Date().toISOString(), records }, null, 2) + '\n',
      'utf8',
    );
    ctx.log(`运行报告: ${file}`);
  } catch (err) {
    ctx.warn(`写运行报告失败（不影响构建结果）：${err.message}`);
  }
}

await main();
