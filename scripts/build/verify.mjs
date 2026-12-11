#!/usr/bin/env node
/**
 * verify.mjs —— 环节 7/7：产物校验（Issue #7）。
 *
 * 出包成功 ≠ 包能发。这一环把「包对不对」从人肉 aapt2 里搬出来，逐条判：
 *   1. applicationId  == config/appIdentity.json 的 applicationId（包名 = 设备指纹输入）
 *   2. versionName    == 根 package.json 的 version
 *   3. versionCode    == 根 package.json 的 androidVersionCode
 *   4. debuggable：release 必须 false（Issue #60：15 个已发布包曾是 debug 变体）
 *   5. 签名证书 SHA-256 == config/appIdentity.json 的 expectedCertSha256
 *   6. 体积（超过 --max-size-mb 才失败，默认只报告）
 *
 * **APK 从哪来（数据契约，不是路径约定）**，优先级从高到低：
 *   1. `--apk <path>`：人工显式指定（排查/复核单个历史包）
 *   2. `package.json`（$TMP/jingluo-build）的 `apk` 字段：**package 环节写的产物真源**
 *   3. `platformApkPath()`：上游没写交接文件时的兜底猜路径
 * 只认路径约定会让「替身 package 模块」失效 —— 替身产出 /tmp/fake.apk，verify 却仍去
 * 啃 android/app/build/outputs/... 那个旧包，然后报「APK 不存在」，把替换能力架空。
 * 消费 artifacts 之后，替身的产物会被**真的拿去验**（不是有效 APK 就报 aapt2 错误）。
 *
 * 工具来源与 build-apk.sh 一致：**只用钉住档位的 build-tools**
 * （BUILD_TOOLS_VERSION，不许通配取最大 —— 人工核对工具必须与实际出包工具同一档）。
 *
 * debuggable 判据有两条独立通道：aapt2 badging 的 application-debuggable 标记，
 * 以及现有的 scripts/check-apk-debuggable.mjs（直接读二进制 AXML，不依赖 aapt2）。
 * 两条都过才算过 —— 单条误判的代价是发一个能被 run-as 读私有数据的包。
 *
 * 失败语义：材料缺失 / 命令跑不通 → throw（拿不到产物）；
 *           APK 是真的但判据没过 → return `{ok:false, code, meta.problems}`（产物留在 artifacts 里）。
 *
 * 用法：
 *   node scripts/build/verify.mjs                                   # 消费 package.json 的 apk，否则 legacy release 默认路径
 *   node scripts/build/verify.mjs --apk path/to/app-release.apk
 *   node scripts/build/verify.mjs --platform rn --mode debug
 *   node scripts/build/verify.mjs --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMain, runCli, result } from './lib/cli.mjs';
import { BuildError } from './lib/errors.mjs';
import { exec, probe } from './lib/exec.mjs';
import { buildToolEnv, resolveAndroidHome, resolveBuildTools, resolveJavaHome } from './lib/env.mjs';
import { exists, handoff, platformApkPath, readHandoff, readIdentity, readRootPackage } from './lib/paths.mjs';

/**
 * 取 APK 路径（含来源）。来源要写进 meta / describe —— 「验的是哪个包」必须能被复核，
 * 否则「verify 通过」这四个字没有内容。
 */
export function resolveApk(ctx, files = handoff(ctx.workDir)) {
  if (ctx.flags.apk) {
    return { apk: path.resolve(String(ctx.flags.apk)), source: 'flag(--apk)', packageJson: null };
  }
  const fromPackage = readHandoff(files.packageJson);
  if (fromPackage && typeof fromPackage.apk === 'string' && fromPackage.apk.trim()) {
    return { apk: path.resolve(fromPackage.apk), source: 'package.json', packageJson: fromPackage };
  }
  return { apk: platformApkPath(ctx.platform, ctx.mode), source: 'platform-default', packageJson: fromPackage };
}

/** aapt2 dump badging 的 package 行 + debuggable 标记 */
export function parseBadging(stdout) {
  const text = String(stdout || '');
  const line = text.split(/\r?\n/).find((row) => row.startsWith('package:')) || '';
  const pick = (pattern) => {
    const match = line.match(pattern);
    return match ? match[1] : null;
  };
  return {
    raw: line,
    applicationId: pick(/name='([^']*)'/),
    versionCode: Number(pick(/versionCode='([^']*)'/)),
    versionName: pick(/versionName='([^']*)'/),
    debuggable: /^application-debuggable\s*$/m.test(text),
  };
}

export function describe(ctx) {
  const picked = resolveApk(ctx);
  const buildTools = resolveBuildTools(ctx);
  return {
    title: `7/7 产物校验（${ctx.platform} / ${ctx.mode}）`,
    commands: [
      `APK：${picked.apk}（来源 ${picked.source}）`,
      `aapt2 dump badging（build-tools ${buildTools.chosen || '<未解析>'}，来源 ${buildTools.source}）→ applicationId / versionName / versionCode / debuggable`,
      `java -jar ${path.join(buildTools.dir || '<build-tools>', 'lib', 'apksigner.jar')} verify --print-certs → 证书 SHA-256`,
      'node scripts/check-apk-debuggable.mjs <apk> → 二通道复核 debuggable（直读 AXML）',
      '比对真源：config/appIdentity.json（包名 / 证书指纹）+ 根 package.json（version / androidVersionCode）',
      '体积：报告字节数；给了 --max-size-mb 才判失败',
    ],
    artifacts: [picked.apk],
  };
}

export async function run(ctx) {
  ctx.log(`== verify：产物校验（platform=${ctx.platform}, mode=${ctx.mode}）==`);
  const files = handoff(ctx.workDir);
  const picked = resolveApk(ctx, files);
  const apk = picked.apk;
  const identity = readIdentity();
  // R NLAB=1 是实验包（apps/mobile/app.config.ts 的 RNLAB_APPLICATION_ID）：
  // 包名与签名都用实验室身份，拿生产真源比对必然红。这里改用实验包的期望值，
  // 但**不放宽** versionName / versionCode / debuggable 的校验，并显式标注实验模式，
  // 避免「红了就跳过」掩盖真问题。
  const isRnlab = process.env.RNLAB === '1'
  const expectedApplicationId = isRnlab ? 'com.example.jingluo.rnlab' : identity.applicationId
  const expectedCertSha256 = isRnlab ? null : identity.expectedCertSha256
  const pkg = readRootPackage();
  const java = resolveJavaHome(ctx);
  const sdk = resolveAndroidHome(ctx);
  const buildTools = resolveBuildTools(ctx);
  const apksignerJar = buildTools.dir ? path.join(buildTools.dir, 'lib', 'apksigner.jar') : null;
  const maxBytes = ctx.flags['max-size-mb'] ? Number(ctx.flags['max-size-mb']) * 1024 * 1024 : 0;

  ctx.log(`  APK: ${apk}（来源 ${picked.source}）`);
  ctx.log(`  build-tools 档位: ${buildTools.chosen}（来源 ${buildTools.source}，钉住=${buildTools.pinned || '<未钉>'}）`);
  if (picked.packageJson && picked.source === 'package.json') {
    const stale = picked.packageJson.platform !== ctx.platform || picked.packageJson.mode !== ctx.mode;
    if (stale) {
      ctx.warn(
        `package.json 是 ${picked.packageJson.platform}/${picked.packageJson.mode} 那次的产物，本次要验 ${ctx.platform}/${ctx.mode}` +
          '（重跑 --step package，或用 --apk 指定）',
      );
    }
  }

  // dry-run：把「真跑会死在哪」提前说出来，别让 CI 的 dry-run 全绿等于没验
  let wouldFail = null;
  if (!exists(apk)) wouldFail = 'E_VERIFY_APK_MISSING';
  else if (!buildTools.aapt2) wouldFail = 'E_VERIFY_AAPT2_MISSING';
  else if (!apksignerJar || !exists(apksignerJar)) wouldFail = 'E_VERIFY_APKSIGNER_MISSING';

  if (!ctx.dryRun && wouldFail === 'E_VERIFY_APK_MISSING') {
    throw new BuildError('E_VERIFY_APK_MISSING', `APK 不存在：${apk}（来源 ${picked.source}）`, {
      hint:
        picked.source === 'package.json'
          ? 'package 环节写的 apk 已经不在了：重跑 --step package，或用 --apk 指定'
          : '先跑 --step package 出包，或用 --apk 指定',
    });
  }
  if (!ctx.dryRun && wouldFail === 'E_VERIFY_AAPT2_MISSING') {
    throw new BuildError('E_VERIFY_AAPT2_MISSING', `build-tools ${buildTools.chosen || '<未解析>'} 下没有 aapt2`, {
      hint: 'BUILD_TOOLS_VERSION 必须指向已安装档位（不允许通配）',
    });
  }
  if (ctx.dryRun && wouldFail) ctx.log(`  ! 真跑会失败：${wouldFail}`);

  const env = buildToolEnv(java.home, sdk.home);
  let badging = null;
  let certSha256 = null;
  let debuggableByAx = null;
  let bytes = null;

  if (!ctx.dryRun) {
    // ── 1. aapt2 badging（读不出 = 这个文件不是有效 APK，别报成通用执行失败） ──
    const badgingOut = exec(ctx, 'aapt2 dump badging', buildTools.aapt2, ['dump', 'badging', apk], {
      env,
      code: 'E_VERIFY_AAPT2_FAILED',
    });
    badging = parseBadging(badgingOut.stdout);
    ctx.log(`  badging: ${badging.raw || '<未解析>'}`);
    if (!badging.applicationId) {
      throw new BuildError('E_VERIFY_AAPT2_FAILED', `aapt2 badging 里读不到 package 行（${apk} 不是有效 APK？）`, {
        detail: badgingOut.stdout.split(/\r?\n/).slice(0, 10).join('\n'),
      });
    }

    // ── 2. 签名证书 ────────────────────────────────────────────────────
    if (!apksignerJar || !exists(apksignerJar)) {
      throw new BuildError('E_VERIFY_APKSIGNER_MISSING', `找不到 ${apksignerJar || '<build-tools>/lib/apksigner.jar'}`);
    }
    const signer = probe(ctx, java.javaBin, ['-jar', apksignerJar, 'verify', '--print-certs', apk], {
      env,
      label: 'apksigner verify --print-certs',
    });
    if (!signer.ok) {
      const text = `${signer.stderr || ''}\n${signer.stdout || ''}`;
      const detail = text.split(/\r?\n/).filter(Boolean).slice(-10).join('\n');
      // 「验签没通过（APK 未签名 / 签名损坏）」与「apksigner 根本跑不起来」是两件事：
      // 前者要重新出包，后者是环境/工具问题 —— 混成一个码就得靠人读日志分。
      const rejected = /DOES NOT VERIFY|No signature found|not signed|ERROR \(/i.test(text);
      if (rejected) {
        throw new BuildError('E_VERIFY_SIGNATURE_INVALID', 'apksigner 验签不通过：APK 未签名或签名损坏', { detail });
      }
      throw new BuildError('E_VERIFY_APKSIGNER_FAILED', 'apksigner 跑不起来（java / jar / 输出异常）', { detail });
    }
    const match = (signer.stdout || '').match(/SHA-256 digest:\s*([0-9a-fA-F:]+)/);
    certSha256 = match ? match[1].replace(/:/g, '').toLowerCase() : null;

    // ── 3. debuggable 二通道 ───────────────────────────────────────────
    const ax = probe(ctx, process.execPath, [path.join(ctx.root, 'scripts', 'check-apk-debuggable.mjs'), apk, '--quiet'], {
      env,
      label: 'check-apk-debuggable.mjs',
    });
    // 退出码 0 = 无 debuggable 标记；1 = 有；2 = 判不出来（同样当作有问题）
    debuggableByAx = ax.code === 0 ? false : ax.code === 1 ? true : null;

    bytes = fs.statSync(apk).size;
    ctx.log(`  证书 SHA-256: ${certSha256 || '<未解析>'}`);
    ctx.log(`  debuggable（aapt2）: ${badging.debuggable}; debuggable（AXML）: ${debuggableByAx === null ? '<判不出>' : debuggableByAx}`);
    ctx.log(`  大小: ${bytes} 字节（${(bytes / 1024 / 1024).toFixed(2)} MiB）`);
  }

  const problems = [];
  if (!ctx.dryRun) {
    if (badging.applicationId !== expectedApplicationId) {
      problems.push({
        code: 'E_VERIFY_APPID_MISMATCH',
        message: `applicationId=${badging.applicationId} != ${expectedApplicationId}${isRnlab ? '（实验包模式）' : ''}`,
      });
    }
    if (badging.versionName !== pkg.version) {
      problems.push({
        code: 'E_VERIFY_VERSION_MISMATCH',
        message: `versionName=${badging.versionName} != package.json version=${pkg.version}`,
      });
    }
    if (badging.versionCode !== pkg.versionCode) {
      problems.push({
        code: 'E_VERIFY_VERSIONCODE_MISMATCH',
        message: `versionCode=${badging.versionCode} != package.json androidVersionCode=${pkg.versionCode}`,
      });
    }
    // debuggable：release 必须干净；debug 必须带标记（否则说明构建类型选错了）
    if (ctx.mode === 'release') {
      if (badging.debuggable || debuggableByAx === true || debuggableByAx === null) {
        problems.push({
          code: 'E_VERIFY_DEBUGGABLE',
          message: `release 产物 debuggable（aapt2=${badging.debuggable}，AXML=${debuggableByAx}）：禁止上传 / 禁止分发（Issue #60）`,
        });
      }
    } else if (!badging.debuggable && debuggableByAx === false) {
      ctx.log('  ! debug 变体不带 debuggable 标记：确认 --mode 是否选对（不影响交付，仅提示）');
    }
    if (expectedCertSha256 !== null && certSha256 !== expectedCertSha256) {
      const code = 'E_VERIFY_FINGERPRINT_MISMATCH';
      const message = `证书 SHA-256=${certSha256 || '<未解析>'} != expectedCertSha256=${identity.expectedCertSha256}`;
      if (ctx.mode === 'release') problems.push({ code, message });
      else ctx.log(`  ! ${message}（debug 变体只提示）`);
    }
    if (maxBytes > 0 && bytes > maxBytes) {
      problems.push({ code: 'E_VERIFY_SIZE_LIMIT', message: `APK ${bytes} 字节 > 上限 ${maxBytes} 字节` });
    }
  }

  const meta = {
    platform: ctx.platform,
    mode: ctx.mode,
    apk,
    apkSource: picked.source,
    packageJson: picked.source === 'package.json' ? files.packageJson : null,
    bytes,
    maxBytes: maxBytes || null,
    applicationId: badging?.applicationId ?? null,
    expectedApplicationId,
    versionName: badging?.versionName ?? null,
    expectedVersionName: pkg.version,
    versionCode: badging?.versionCode ?? null,
    expectedVersionCode: pkg.versionCode,
    debuggable: badging?.debuggable ?? null,
    debuggableByAx,
    certSha256,
    expectedCertSha256,
    rnlabExperiment: isRnlab,
    buildTools: buildTools.chosen,
    buildToolsSource: buildTools.source,
    wouldFail,
    checked: ctx.dryRun ? [] : ['applicationId', 'versionName', 'versionCode', 'debuggable', 'signature', 'size'],
    problems,
    passed: problems.length === 0,
  };

  if (problems.length > 0) {
    // 不 throw：APK 存在且可读，产物留在 artifacts 里；判据没过以 ok:false 表达
    return result([apk], meta, {
      ok: false,
      code: problems[0].code,
      message: `产物校验未通过：${problems.map((item) => item.message).join('；')}`,
    });
  }

  return result(ctx.dryRun ? [] : [apk], meta);
}

if (isMain(import.meta.url)) {
  await runCli(run, {
    name: 'verify',
    help: 'verify.mjs —— 产物校验：node scripts/build/verify.mjs [--platform legacy|rn] [--mode release|debug] [--apk <path>] [--max-size-mb N] [--dry-run]',
  });
}
