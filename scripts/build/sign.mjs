#!/usr/bin/env node
/**
 * sign.mjs —— 环节 5/7：签名材料与证书指纹校验（Issue #7）。
 *
 * 这一环**不签任何东西**（签名发生在 gradle 构建里），它负责回答一个问题：
 * 「这次构建将用哪把证书、它是不是已发布的那把」。指纹不对的后果很具体：
 * 换证书 = 已装用户无法覆盖升级，用户只能卸载重装（丢数据）。
 *
 * 三个平台各自的材料来源：
 *   legacy：android/keystore/keystore.properties 的 Release 四键（缺一个 gradle 会中止）
 *   rn：apps/mobile/android/app/debug.keystore（W14-06 的路径：把已发布证书放进 app 模块，
 *       release 构建类型就用它签，密码是 debug keystore 的常规口令）
 *
 * **口令一个字节都不打印**：口令经环境变量交给 keytool（`-storepass:env`），不进 argv、
 * 不进日志；只打印长度。keytool 不支持 :env 时回退到 argv，此时 exec 的 redact 会遮蔽。
 *
 * 判据（release 模式，缺一不可）：
 *   1. 属性文件存在、四个 Release 键齐全
 *   2. storeFileRelease 解析到的文件存在（相对路径按 android/app/ 解析 —— gradle 在 app 模块调 file()）
 *   3. keytool 能打开 keystore 并读到别名对应的证书
 *   4. 证书 SHA-256 == config/appIdentity.json 的 expectedCertSha256
 *
 * 用法：
 *   node scripts/build/sign.mjs                       # legacy release 材料校验
 *   node scripts/build/sign.mjs --platform rn
 *   node scripts/build/sign.mjs --dry-run             # 只列判据与材料位置，不跑 keytool
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import { findExecutable, probe } from './lib/exec.mjs';
import { resolveJavaHome } from './lib/env.mjs';
import { exists, handoff, P, readIdentity, writeJson } from './lib/paths.mjs';

/** release 四个必填键（与 android/app/build.gradle 的读取口径一致，后缀不许省） */
const RELEASE_KEYS = ['storeFileRelease', 'storePasswordRelease', 'keyAliasRelease', 'keyPasswordRelease'];
const DEBUG_KEYS = ['storeFileDebug', 'storePasswordDebug', 'keyAliasDebug', 'keyPasswordDebug'];

/** 解析 .properties（只认 KEY=VALUE 与 # 注释；值里的 # 不特殊处理，与 java Properties 一致） */
function parseProperties(file) {
  const out = {};
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** storeFile* 的相对路径基准是 android/app/（gradle 在 app 模块里调 file()） */
function resolveStorePath(platform, value) {
  if (!value) return null;
  if (path.isAbsolute(value)) return value;
  const base = platform === 'rn' ? path.join(P.mobileAndroid, 'app') : path.join(P.legacyAndroid, 'app');
  return path.resolve(base, value);
}

/**
 * 用 keytool 读证书 SHA-256。
 * 口令走 `-storepass:env`（不进 argv）；该 JDK 不支持时回退 `-storepass`（exec 会打码）。
 */
function readFingerprint(ctx, keystore, alias, password) {
  const java = resolveJavaHome(ctx);
  const keytool = java.home ? findExecutable(path.join(java.home, 'bin', 'keytool')) : null;
  if (!keytool) {
    throw new BuildError('E_SIGN_KEYTOOL_FAILED', '找不到 keytool（需要 JDK 21 的 bin/keytool）', {
      hint: '把 JAVA_HOME 指到 JDK 21 根目录',
    });
  }
  const base = ['-list', '-v', '-keystore', keystore, '-alias', alias];
  const envAttempt = probe(ctx, keytool, [...base, '-storepass:env', 'JINGLUO_KS_PASS'], {
    env: { ...process.env, JINGLUO_KS_PASS: password },
    label: 'keytool -list（口令走环境变量）',
  });
  const result_ = envAttempt.ok
    ? envAttempt
    : probe(ctx, keytool, [...base, '-storepass', password], { label: 'keytool -list' });
  if (!result_.executed) return { executed: false, sha256: null };
  if (!result_.ok) {
    throw new BuildError('E_SIGN_KEYTOOL_FAILED', `keytool 打不开 ${path.basename(keystore)}（口令或别名错？）`, {
      detail: (result_.stderr || '').split(/\r?\n/).slice(-8).join('\n'),
    });
  }
  // keytool 输出形如：SHA256: E7:C5:BA:...
  const match = result_.stdout.match(/SHA256:\s*([0-9A-Fa-f:]{32,})/);
  const sha256 = match ? match[1].replace(/:/g, '').toLowerCase() : null;
  return { executed: true, sha256 };
}

/** 收集本平台需要的签名材料 */
function collectMaterial(ctx) {
  if (ctx.platform === 'rn') {
    const candidates = [
      path.join(P.mobileAndroid, 'app', 'debug.keystore'),
      path.join(os.homedir(), '.android', 'debug.keystore'),
    ];
    return {
      kind: 'rn-debug-keystore',
      propsFile: null,
      candidates,
      found: candidates.find((file) => exists(file)) || null,
      password: 'android', // debug keystore 的常规口令（W14-06 复用已发布证书时也是它）
      alias: 'androiddebugkey',
    };
  }
  const propsFile = P.keystoreProps;
  const props = exists(propsFile) ? parseProperties(propsFile) : null;
  return { kind: 'legacy-keystore-properties', propsFile, props };
}

export function describe(ctx) {
  const material = collectMaterial(ctx);
  const signJson = handoff(ctx.workDir).signJson;
  const lines =
    material.kind === 'rn-debug-keystore'
      ? [
          `材料：${material.candidates.join(' 或 ')}`,
          `候选命中：${material.found || '<无>'}；别名 ${material.alias}（口令走环境变量，不打印）`,
          '判据：读证书 SHA-256 → 与 config/appIdentity.json 的 expectedCertSha256 比对',
          `输出：${signJson}`,
        ]
      : [
          `材料：${material.propsFile}`,
          `判据 1：${RELEASE_KEYS.join(' / ')} 四键齐全`,
          '判据 2：storeFileRelease 解析到的文件存在（相对 android/app/）',
          '判据 3：keytool 能打开 keystore 并读到别名证书（口令走环境变量，不打印）',
          '判据 4：证书 SHA-256 == config/appIdentity.json 的 expectedCertSha256',
          `输出：${signJson}`,
        ];
  return { title: '5/7 签名材料与证书指纹校验（只读，不打印口令）', commands: lines, artifacts: [signJson] };
}

export async function run(ctx) {
  ctx.log(`== sign：签名材料与指纹校验（platform=${ctx.platform}, mode=${ctx.mode}）==`);
  const identity = readIdentity();
  const expected = identity.expectedCertSha256;
  const material = collectMaterial(ctx);
  const files = handoff(ctx.workDir);

  if (material.kind === 'rn-debug-keystore') {
    if (!material.found) {
      if (ctx.dryRun) {
        ctx.log(`  ! 候选都不存在：${material.candidates.join(' / ')}（dry-run：只报告，不失败）`);
        return result([], {
          platform: 'rn',
          planOnly: true,
          keystore: null,
          expectedCertSha256: expected,
          wouldFail: 'E_SIGN_STORE_MISSING',
        });
      }
      throw new BuildError('E_SIGN_STORE_MISSING', `找不到 keystore：${material.candidates.join(' / ')}`, {
        hint: 'rn 侧 debug.keystore 需要先放进 apps/mobile/android/app/（W14-06 的证书复用步骤）',
      });
    }
    ctx.log(`  材料: ${material.found}（别名 ${material.alias}）`);
    const fp = ctx.dryRun
      ? { executed: false, sha256: null }
      : readFingerprint(ctx, material.found, material.alias, material.password);
    const matched = fp.sha256 ? fp.sha256 === expected : null;
    if (matched === false) {
      throw new BuildError('E_SIGN_FINGERPRINT_MISMATCH', `证书指纹不符：APK 会签成非发布证书`, {
        detail: `实际 ${fp.sha256}\n期望 ${expected}`,
      });
    }
    if (matched === null) ctx.log('  ! 读不到指纹（口令未知）：留给 verify 环节从 APK 侧复核');
    const meta = { platform: 'rn', keystore: material.found, alias: material.alias, sha256: fp.sha256, expected, matched };
    if (!ctx.dryRun) writeJson(files.signJson, meta);
    return result(ctx.dryRun ? [] : [files.signJson], { ...meta, signJson: ctx.dryRun ? null : files.signJson });
  }

  if (!material.props) {
    // dry-run 的意义就是「把计划说清楚」，材料没准备好时报告而不失败
    if (ctx.dryRun) {
      ctx.log(`  ! 缺 ${material.propsFile}（dry-run：只报告判据，不失败）`);
      ctx.log(`    真跑会失败并给出 E_SIGN_PROPS_MISSING`);
      return result([], {
        platform: ctx.platform,
        mode: ctx.mode,
        planOnly: true,
        propsFile: material.propsFile,
        propsPresent: false,
        expectedCertSha256: expected,
        wouldFail: 'E_SIGN_PROPS_MISSING',
      });
    }
    throw new BuildError('E_SIGN_PROPS_MISSING', `缺 ${material.propsFile}`, {
      hint: 'cp android/keystore/keystore.properties.example android/keystore/keystore.properties 后填真值（别提交）',
    });
  }

  const keys = ctx.mode === 'release' ? RELEASE_KEYS : DEBUG_KEYS;
  const missing = keys.filter((key) => !material.props[key]);
  // 只打印键名与口令长度，绝不打印口令本身
  const shape = keys.map((key) => {
    const value = material.props[key] || '';
    const isSecret = /password/i.test(key);
    return `${key}=${isSecret ? `***(${value.length} 字符)` : value || '<空>'}`;
  });
  ctx.log(`  属性文件: ${material.propsFile}`);
  shape.forEach((line) => ctx.log(`    ${line}`));

  if (missing.length > 0) {
    if (ctx.dryRun) {
      ctx.log(`  ! 缺键：${missing.join(', ')}（dry-run：只报告，不失败；真跑给 E_SIGN_KEYS_INCOMPLETE）`);
      return result([], {
        platform: ctx.platform,
        mode: ctx.mode,
        planOnly: true,
        propsFile: material.propsFile,
        missingKeys: missing,
        expectedCertSha256: expected,
        wouldFail: 'E_SIGN_KEYS_INCOMPLETE',
      });
    }
    throw new BuildError('E_SIGN_KEYS_INCOMPLETE', `keystore.properties 缺键：${missing.join(', ')}`, {
      hint: 'release 四个键必须带 Release 后缀（storeFileRelease / storePasswordRelease / keyAliasRelease / keyPasswordRelease）',
    });
  }

  const suffix = ctx.mode === 'release' ? 'Release' : 'Debug';
  const storeFile = resolveStorePath(ctx.platform, material.props[`storeFile${suffix}`]);
  const alias = material.props[`keyAlias${suffix}`];
  const password = material.props[`storePassword${suffix}`];
  ctx.log(`  storeFile → ${storeFile}`);
  ctx.log(`  keyAlias  → ${alias}`);

  if (!storeFile || !exists(storeFile)) {
    if (ctx.dryRun) {
      ctx.log(`  ! storeFile${suffix} 指向的文件不存在：${storeFile || '<未配置>'}（dry-run：只报告，不失败）`);
      return result([], {
        platform: ctx.platform,
        mode: ctx.mode,
        planOnly: true,
        propsFile: material.propsFile,
        storeFile,
        storePresent: false,
        alias,
        expectedCertSha256: expected,
        wouldFail: 'E_SIGN_STORE_MISSING',
      });
    }
    throw new BuildError('E_SIGN_STORE_MISSING', `storeFile${suffix} 指向的文件不存在：${storeFile}`, {
      hint: 'storeFile* 的相对路径按 android/app/ 解析，推荐写绝对路径',
    });
  }

  const fp = ctx.dryRun ? { executed: false, sha256: null } : readFingerprint(ctx, storeFile, alias, password);
  const matched = fp.sha256 ? fp.sha256 === expected : null;
  ctx.log(`  证书 SHA-256: ${fp.sha256 || '<dry-run 未执行 keytool>'}`);
  ctx.log(`  期望 SHA-256: ${expected}`);

  if (matched === false) {
    const severity =
      ctx.mode === 'release'
        ? new BuildError('E_SIGN_FINGERPRINT_MISMATCH', '证书指纹 != 已发布证书：换证书会让已装用户无法覆盖升级', {
            detail: `实际 ${fp.sha256}\n期望 ${expected}`,
          })
        : null;
    if (severity) throw severity;
    ctx.log('  ! debug 材料指纹与已发布证书不一致：build.gradle 会自动忽略 debug 签名配置（历史行为）');
  }

  const meta = {
    platform: ctx.platform,
    mode: ctx.mode,
    propsFile: material.propsFile,
    storeFile,
    alias,
    sha256: fp.sha256,
    expectedCertSha256: expected,
    matched,
    secretsPrinted: false,
  };
  if (!ctx.dryRun) writeJson(files.signJson, meta);
  ctx.log('  口令未打印（keytool 走 -storepass:env，不进 argv / 不进日志）');
  return result(ctx.dryRun ? [] : [files.signJson], { ...meta, signJson: ctx.dryRun ? null : files.signJson });
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'sign',
    help: 'sign.mjs —— 签名材料与指纹校验：node scripts/build/sign.mjs [--platform legacy|rn] [--mode release|debug] [--dry-run]',
  });
}
