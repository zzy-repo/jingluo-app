/**
 * cli.mjs —— 七个模块共用的命令行壳（Issue #7）。
 *
 * 每个模块都能 `node scripts/build/<name>.mjs` 直跑，也能被 index.mjs 当函数调。
 * 两者进的是同一个 `run(ctx)`，唯一的差别是 ctx 从哪来：CLI 从 argv 造，编排器直接给。
 * 这样「单跑」和「串跑」走的是同一条代码路径 —— 拆分才不会拆出两套语义。
 *
 * ctx 契约（模块只许依赖这些）：
 *   { root, platform: 'legacy'|'rn', dryRun, log, workDir, mode: 'release'|'debug',
 *     flags, javaHome, androidHome, buildTools }
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildError, explainCode } from './errors.mjs';
import { WORK_DIR, ROOT } from './paths.mjs';

/** 只吃 `--flag` 不取值的开关 */
const BOOLEAN_FLAGS = new Set([
  'dry-run',
  'json',
  'help',
  'strict',
  'all',
  'clean',
  'isolated',
  'quiet',
]);

/**
 * `ctx.flags` 的 schema —— 唯一出处。
 *
 * 以前 flags 是个自由字典：`--apkk a.apk` 这种拼错会被**静默忽略**，然后 verify 按默认路径
 * 取了个旧 APK 出来「校验通过」。所以这里登记全部开关，`unknownFlags()` 据此把没登记的
 * 开关报出来（编排器与单步直跑都报，不算致命）。
 */
export const GLOBAL_FLAGS = [
  'platform',
  'mode',
  'dry-run',
  'json',
  'help',
  'quiet',
  'work-dir',
  'java-home',
  'android-home',
  'build-tools',
];

/** 每个模块额外认的开关（键 = 模块名；index = 编排器自己） */
export const STEP_FLAGS = {
  index: ['step', 'from', 'all', 'list'],
  install: ['scope', 'isolated'],
  'env-init': ['strict'],
  compile: [],
  prebuild: ['clean'],
  sign: [],
  package: ['clean', 'arch'],
  verify: ['apk', 'max-size-mb'],
};

/** 某一步允许的全部开关（全局 + 该步） */
export function allowedFlags(stepName) {
  return new Set([...GLOBAL_FLAGS, ...(STEP_FLAGS[stepName] || [])]);
}

/** 没登记的开关（拼错、或不属于这一步）—— 调用方负责报警，别静默吞掉 */
export function unknownFlags(flags = {}, stepNames = []) {
  const allowed = new Set(GLOBAL_FLAGS);
  for (const name of stepNames) for (const flag of STEP_FLAGS[name] || []) allowed.add(flag);
  return Object.keys(flags).filter((key) => !allowed.has(key));
}

/** 极简参数解析：`--k v` / `--k=v` / 布尔开关 / 位置参数。unknown 交给模块自己判 */
export function parseArgs(argv = process.argv.slice(2)) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    if (BOOLEAN_FLAGS.has(body)) {
      flags[body] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[body] = true;
      continue;
    }
    flags[body] = next;
    i += 1;
  }
  return { flags, positionals };
}

/** 造 ctx。root 固定为仓库根（模块之间靠 root 拼同一批磁盘路径） */
export function makeCtx(argv, overrides = {}) {
  const { flags } = parseArgs(argv);
  const platform = String(flags.platform || overrides.platform || 'legacy');
  if (platform !== 'legacy' && platform !== 'rn') {
    throw new BuildError('E_BAD_ARGS', `--platform 只接受 legacy / rn，收到 ${platform}`);
  }
  const mode = String(flags.mode || overrides.mode || 'release');
  if (mode !== 'release' && mode !== 'debug') {
    throw new BuildError('E_BAD_ARGS', `--mode 只接受 release / debug，收到 ${mode}`);
  }
  const quiet = Boolean(flags.quiet || overrides.quiet);
  const log = (message = '') => {
    if (quiet) return;
    process.stdout.write(`${message}\n`);
  };
  return {
    root: ROOT,
    platform,
    mode,
    dryRun: Boolean(flags['dry-run'] ?? overrides.dryRun),
    workDir: path.resolve(String(flags['work-dir'] || overrides.workDir || WORK_DIR)),
    log,
    warn: (message) => process.stderr.write(`[warn] ${message}\n`),
    flags,
    javaHome: flags['java-home'] || overrides.javaHome || null,
    androidHome: flags['android-home'] || overrides.androidHome || null,
    buildTools: flags['build-tools'] || overrides.buildTools || null,
  };
}

/**
 * CLI 出口：跑 run(ctx)，打印结果 / 失败码，设置退出码。
 * 约定：成功打印 `{ ok: true, artifacts, meta }` 的 JSON 摘要（--json 时打全文）；
 *       `ok:false` 视为「判定失败」（不是异常，但退出码 1，理由见 result()）；
 *       抛错按 `✗ <模块> [CODE] 消息` + hint + detail，退出码 1。
 */
export async function runCli(run, options = {}) {
  const name = options.name || 'build-step';
  let ctx;
  try {
    ctx = makeCtx(process.argv.slice(2), options);
  } catch (err) {
    process.stderr.write(`✗ ${name} [${err.code || 'E_BAD_ARGS'}] ${err.message}\n`);
    process.exitCode = 2;
    return null;
  }

  const unknown = unknownFlags(ctx.flags, [name]);
  if (unknown.length) ctx.warn(`${name} 不认识的开关（已忽略）：${unknown.map((key) => `--${key}`).join(' ')}`);

  if (ctx.flags.help) {
    process.stdout.write(`${options.help || `${name}：见 docs/BUILD.md`}\n`);
    process.stdout.write(`  认的开关: ${[...allowedFlags(name)].map((key) => `--${key}`).join(' ')}\n`);
    return null;
  }

  try {
    const result = await run(ctx);
    const payload = { ok: result?.ok !== false, step: name, dryRun: ctx.dryRun, ...result };
    if (payload.ok === false) {
      process.stderr.write(`\n✗ ${name} 判定失败 [${payload.code || 'E_UNEXPECTED'}] ${payload.message || '见 meta'}\n`);
      if (payload.meta) process.stderr.write(`  meta: ${JSON.stringify(payload.meta)}\n`);
      process.exitCode = 1;
      return payload;
    }
    if (ctx.flags.json) {
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    } else {
      process.stdout.write(`\n✓ ${name} ok${ctx.dryRun ? '（dry-run：未做任何实际改动）' : ''}\n`);
      if (payload.artifacts?.length) process.stdout.write(`  artifacts: ${payload.artifacts.join(', ')}\n`);
      if (payload.meta?.wouldFail) process.stdout.write(`  ! 真跑会失败：${payload.meta.wouldFail}\n`);
      if (payload.meta && Object.keys(payload.meta).length) {
        process.stdout.write(`  meta: ${JSON.stringify(payload.meta)}\n`);
      }
    }
    return payload;
  } catch (err) {
    const code = err.code || 'E_UNEXPECTED';
    process.stderr.write(`\n✗ ${name} 失败 [${code}] ${err.message}\n`);
    if (err.command) process.stderr.write(`  命令: ${err.command}\n`);
    if (err.hint) process.stderr.write(`  修复: ${err.hint}\n`);
    if (err.detail) process.stderr.write(`  原始输出（末 20 行）:\n${err.detail.replace(/^/gm, '    ')}\n`);
    if (code === 'E_UNEXPECTED' && err.stack) process.stderr.write(`${err.stack}\n`);
    process.stderr.write(`  ${explainCode(code)}\n`);
    process.exitCode = 1;
    return null;
  }
}

/**
 * 一步的标准化返回：模块内部统一用它，保证 artifacts/meta 形状一致。
 *
 * `ok` 语义（第三参）：
 *   `result()`                        → ok:true：这一步做完了，产物可信
 *   `result([], meta, {ok:false})`    → 判定失败：命令跑完了、产物也在，但**判据没过**
 *                                       （例如 verify 的 APK 是真 APK 但版本号不对）。
 *                                       编排器据此记 fail、退出码 1、停链；
 *                                       artifacts 仍然返回 —— 失败的证据要能被人拿到。
 *   throw BuildError                  → 执行失败：命令没跑通 / 材料缺失（拿不到产物）
 *
 * 为什么不一律 throw：verify 这类环节失败时 APK **是存在的**，throw 会把产物吞掉，
 * 调用方只能去猜路径；而「跑不完」和「判不过」本来也是两件事，混成一个信号就分不清。
 */
export function result(artifacts = [], meta = {}, overrides = {}) {
  const ok = overrides.ok !== false;
  return {
    ok,
    ...(ok ? {} : { code: overrides.code || 'E_UNEXPECTED', message: overrides.message || '' }),
    artifacts: artifacts.filter(Boolean),
    meta,
  };
}

/**
 * 是不是被直接当脚本跑的（`node scripts/build/x.mjs`）？
 * 七个模块都支持 CLI 直跑，但被 index.mjs import 时必须**只导出不执行** ——
 * 靠这个判定，别用 process.argv[1].endsWith('x.mjs') 那种在当前目录下会误判的写法。
 */
export function isMain(moduleUrl = import.meta.url, argv = process.argv) {
  if (!argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(moduleUrl)) === path.resolve(argv[1]);
  } catch {
    return false;
  }
}
