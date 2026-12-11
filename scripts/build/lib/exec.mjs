/**
 * exec.mjs —— 所有外部命令的唯一出口（Issue #7）。
 *
 * 三件事必须集中在一个地方，否则七个模块会各自发明一套、各有各的 Windows 坑：
 *
 * 1. **`.bat` 必须经 cmd.exe**：MSYS bash 里直接 `./gradlew` 会把 CLASSPATH 打成
 *    `C:\...;D:\...` 这种半路径，gradle 报「Could not find or load main class
 *    org.gradle.wrapper.GradleWrapperMain」。所以 windows 下一律 `cmd /d /s /c "<bat> <args>"`，
 *    并用 `windowsVerbatimArguments` 把引号原样交给 cmd（自己再拼一层引号必然出错）。
 * 2. **dry-run 只打印不执行**：`ctx.dryRun` 为真时 `exec` 返回 `{executed:false}`，
 *    调用方不许依赖它的 stdout（返回值里 `stdout:''`）。
 * 3. **失败一律带码**：非 0 退出 → `BuildError(code, ...)`，detail 里放最后 20 行输出。
 *
 * 不引第三方依赖，只用 node 标准库。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { BuildError, tail } from './errors.mjs';

const IS_WIN = process.platform === 'win32';

/** 命令行渲染：只做给人看的转义，不用于实际执行 */
export function quote(value) {
  const text = String(value);
  if (text === '') return '""';
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

export function commandLine(command, args = []) {
  return [command, ...args].map(quote).join(' ');
}

/** Windows 上需要经 cmd.exe 起进程的可执行文件（.bat / .cmd） */
export function isBatchFile(command) {
  return IS_WIN && /\.(bat|cmd)$/i.test(String(command));
}

/**
 * 实际 spawn 计划。Windows + .bat → cmd.exe 包一层；其余原样。
 * `/d` 关掉 AutoRun，`/s` 让 cmd 只剥外层那一对引号（内部引号原样保留）。
 */
export function spawnPlan(command, args = []) {
  if (isBatchFile(command)) {
    const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${commandLine(command, args)}"`],
      verbatim: true,
      via: 'cmd.exe',
    };
  }
  return { command, args, verbatim: false, via: null };
}

/** 口令遮蔽：任何以 Password 结尾的键、以及 --storepass/--key-pass 形式都不许进日志 */
export function redact(text) {
  return String(text)
    .replace(/([A-Za-z]*[Pp]assword[A-Za-z]*=)\S+/g, '$1***')
    .replace(/(--(?:storepass|key-pass|store-password)[= ])\S+/g, '$1***');
}

/**
 * 跑一条命令。
 *
 * @param {object} ctx 构建上下文（要 ctx.log / ctx.dryRun）
 * @param {string} label 人看的步骤名（报错时原样带出）
 * @param {string} command 可执行文件
 * @param {string[]} args 参数
 * @param {object} opts { cwd, env, code, allowFailure, timeoutMs, stdinSafe }
 * @returns {{executed:boolean, code:number|null, stdout:string, stderr:string, command:string}}
 */
export function exec(ctx, label, command, args = [], opts = {}) {
  const {
    cwd = ctx.root,
    env = process.env,
    code = 'E_EXEC_FAILED',
    allowFailure = false,
    timeoutMs = 0,
  } = opts;

  const display = redact(commandLine(command, args));
  const plan = spawnPlan(command, args);
  ctx.log(`  $ ${display}`);
  if (plan.via) ctx.log(`    (经 ${plan.via} 起进程：MSYS 下不能直接执行 ${command})`);
  if (cwd) ctx.log(`    cwd: ${cwd}`);

  if (ctx.dryRun) {
    ctx.log('    (--dry-run：未执行)');
    return { executed: false, code: 0, stdout: '', stderr: '', command: display };
  }

  const result = spawnSync(plan.command, plan.args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    windowsVerbatimArguments: plan.verbatim,
    timeout: timeoutMs > 0 ? timeoutMs : undefined,
  });

  if (result.error) {
    throw new BuildError(code, `${label} 无法启动：${result.error.message}`, {
      command: display,
      hint: '确认该可执行文件存在，且路径不含未转义的空格',
    });
  }

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (stdout.trim()) ctx.log(`    ${stdout.trimEnd().split(/\r?\n/).slice(-15).join('\n    ')}`);
  if (stderr.trim() && result.status !== 0) {
    ctx.log(`    [stderr] ${stderr.trimEnd().split(/\r?\n/).slice(-15).join('\n    ')}`);
  }

  if (result.status !== 0 && !allowFailure) {
    throw new BuildError(code, `${label} 失败（退出码 ${result.status}）`, {
      command: display,
      exitCode: result.status,
      detail: tail(stderr || stdout),
    });
  }

  return { executed: true, code: result.status, stdout, stderr, command: display };
}

/**
 * 只为「读一行输出」的只读探测（java -version / keytool -list / aapt2 dump）。
 * 与 exec 的差别：默认 allowFailure，返回 `{ok, code, stdout, stderr}`，不抛错，
 * dry-run 时 `{ok:true, executed:false, stdout:''}` —— 调用方必须容忍空输出。
 */
export function probe(ctx, command, args = [], opts = {}) {
  try {
    const result = exec(ctx, opts.label || command, command, args, {
      ...opts,
      allowFailure: true,
      code: opts.code || 'E_EXEC_FAILED',
    });
    return { ok: result.code === 0, executed: result.executed, code: result.code, stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    return { ok: false, executed: !ctx.dryRun, code: err.exitCode ?? -1, stdout: '', stderr: err.message };
  }
}

/** 是否存在可执行文件（Windows 上补 .exe / .bat / .cmd） */
export function findExecutable(candidate, exts = IS_WIN ? ['', '.exe', '.bat', '.cmd'] : ['']) {
  for (const ext of exts) {
    const path = candidate + ext;
    try {
      if (fs.existsSync(path) && fs.statSync(path).isFile()) return path;
    } catch {
      /* 忽略：路径畸形就当没找到 */
    }
  }
  return null;
}

/** 简单的顺序执行器：按数组顺序跑，第一个失败就抛（带环节名）。 */
export function execAll(ctx, steps, opts = {}) {
  const results = [];
  for (const step of steps) {
    results.push(
      exec(ctx, step.label, step.command, step.args || [], {
        cwd: step.cwd ?? opts.cwd ?? ctx.root,
        env: step.env ?? opts.env ?? process.env,
        code: step.code || opts.code || 'E_EXEC_FAILED',
        allowFailure: step.allowFailure || false,
        timeoutMs: step.timeoutMs || opts.timeoutMs || 0,
      }),
    );
  }
  return results;
}
