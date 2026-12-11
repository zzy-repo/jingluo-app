/**
 * errors.mjs —— 七个构建模块共用的失败类型与失败码表（Issue #7）。
 *
 * 为什么要单独一个失败码：七个环节拆开跑之后，「哪一步失败」这件事只能靠**机器可读的码**
 * 说清楚。字符串里带环节名（`env-init: JDK 版本不对`）在终端里看得懂，在 CI 与编排器里
 * 就只能靠人肉 grep。所以每个模块抛错时一律带 `code`，形如 `E_ENV_JDK_TOO_OLD`，
 * 前面一段永远是环节名的大写（ENV / INSTALL / COMPILE / PREBUILD / SIGN / PACKAGE / VERIFY），
 * 后面一段说的是**具体哪条判据没过**。
 *
 * 调用方约定（见 index.mjs）：
 *   catch (err) → err.code 存在 = 已知失败（打印环节名 + 码 + 原始报错尾巴，退出码 1）
 *                 err.code 不存在 = 未预期异常（打印栈，退出码 1，码记为 E_UNEXPECTED）
 */

/** 已知失败。`code` 是机器可读失败码，`detail` 里放原始报错尾巴（给定位用）。 */
export class BuildError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'BuildError';
    this.code = code;
    /** 环节名（install / env-init / ...），由模块自己填，编排器直接拿它报账 */
    this.step = extra.step || null;
    /** 原始报错尾巴（命令输出的最后若干行），不截断内容只截长度 */
    this.detail = extra.detail || '';
    /** 失败时实际执行的命令行（不含任何口令；调用方负责遮蔽） */
    this.command = extra.command || null;
    this.exitCode = Number.isInteger(extra.exitCode) ? extra.exitCode : null;
    /** 修复提示：一句话，别写成长篇文档 */
    this.hint = extra.hint || '';
  }
}

/**
 * 失败码全表（也是 docs/BUILD.md 里那张表的来源）。
 * value = 修复提示，编排器在失败时原样打印。
 */
export const FAILURE_CODES = {
  // ── 通用 ────────────────────────────────────────────────────────────────
  E_BAD_ARGS: '参数不对：看 `node scripts/build/<模块>.mjs --help`',
  E_EXEC_FAILED: '外部命令退出码非 0：看 detail 里的最后几行',
  E_UNKNOWN_STEP: '步骤名不认识：合法值是 install / env-init / compile / prebuild / sign / package / verify',
  E_UNEXPECTED: '未预期异常：看栈',

  // ── 1. install ──────────────────────────────────────────────────────────
  E_INSTALL_PNPM_MISSING: 'pnpm 必须走 corepack：确认 C:/Users/gzb/AppData/Local/pi-node/current/node_modules/corepack/dist/pnpm.js 存在，或把 pnpm 放进 PATH',
  E_INSTALL_FAILED: '依赖安装失败：先看代理（https_proxy）与 registry 是否可达',
  E_INSTALL_NODE_MODULES_MISSING: '装完仍找不到 node_modules：确认 --scope 指对了上下文（root 或 rn）',

  // ── 2. env-init ─────────────────────────────────────────────────────────
  E_ENV_JDK_MISSING: '找不到 JDK：export JAVA_HOME=<JDK21 根目录>，或写进 build.env',
  E_ENV_JDK_TOO_OLD: 'JDK 主版本不够（gradle 8/9 + AGP 要求 21）：把 JAVA_HOME 指到 JDK 21',
  E_ENV_SDK_MISSING: '找不到 Android SDK：export ANDROID_HOME=<SDK 根目录>，或写进 build.env',
  E_ENV_BUILD_TOOLS_MISSING: 'BUILD_TOOLS_VERSION 指向的档位不存在（不允许通配取最大版本）：改 build.env 的 BUILD_TOOLS_VERSION',
  E_ENV_BUILD_TOOLS_UNPINNED: 'BUILD_TOOLS_VERSION 未设置：build-apk.sh 会硬失败，env-init 只警告（加 --strict 变致命）',
  E_ENV_DISK_LOW: '磁盘剩余空间不足构建要求：清 node_modules / gradle caches 后重试',

  // ── 机器级前置条件（env-init 判、package 拦；两边同一个码，见 lib/ninja.mjs）──
  E_NINJA_TOO_OLD: 'AGP 硬编码的 ninja < 1.13（1.10.2 无条件拒绝 >260 字符路径）：备份后用 1.13.2 覆盖 $ANDROID_HOME/cmake/<ver>/bin/ninja.exe —— 改 PATH 与 CMAKE_OBJECT_PATH_MAX 都无效',
  E_LONG_PATHS_DISABLED: 'LongPathsEnabled=0：reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem" /v LongPathsEnabled /t REG_DWORD /d 1 /f（需管理员，之后重开终端）',

  // ── 3. compile ──────────────────────────────────────────────────────────
  E_COMPILE_FAILED: '编译失败：看 rspack / metro 输出',
  E_COMPILE_OUTPUT_MISSING: '编译命令成功但产物不存在（dist/index.html 或 JS bundle）',

  // ── 4. prebuild ─────────────────────────────────────────────────────────
  E_PREBUILD_FAILED: '原生工程生成失败：RN 侧注意 prebuild-compat.cjs 垫片（非 ASCII 路径）',
  E_PREBUILD_OUTPUT_MISSING: '原生工程未生成：缺 android/app/build.gradle（rn）或 assets/public/index.html（legacy）',

  // ── 5. sign ─────────────────────────────────────────────────────────────
  E_SIGN_PROPS_MISSING: '缺 android/keystore/keystore.properties：cp keystore.properties.example 后填真值',
  E_SIGN_KEYS_INCOMPLETE: 'keystore.properties 缺键：release 四个键必须带 Release 后缀',
  E_SIGN_STORE_MISSING: 'storeFileRelease 指向的 keystore 不存在（相对路径按 android/app/ 解析）',
  E_SIGN_KEYTOOL_FAILED: 'keytool 打不开 keystore：口令或别名错',
  E_SIGN_FINGERPRINT_MISMATCH: '证书指纹 != config/appIdentity.json 的 expectedCertSha256：换证书会让已装用户无法覆盖升级',

  // ── 6. package ──────────────────────────────────────────────────────────
  E_PACKAGE_FAILED: 'gradle 打包失败：看 detail 里的 gradle 报错',
  E_PACKAGE_ARTIFACT_MISSING: 'gradle 成功但找不到 APK：确认 variant 与 outputs 目录',
  E_PACKAGE_WRAPPER_MISSING: '找不到 gradlew.bat：rn 侧先跑 prebuild；legacy 侧工程自带',
  E_PACKAGE_SIGN_CONTEXT_STALE: 'sign.json 的证书结论与当前真源/平台不一致：重跑 --step sign 再打包',

  // ── 7. verify ───────────────────────────────────────────────────────────
  E_VERIFY_APK_MISSING: '拿不到 APK：先跑 --step package 出包，或用 --apk 指定',
  E_VERIFY_AAPT2_MISSING: '打不开 aapt2：BUILD_TOOLS_VERSION 档位下没有 aapt2（人工核对工具必须与出包工具同一档）',
  E_VERIFY_AAPT2_FAILED: 'aapt2 读不出这个 APK：文件不是有效 APK（或已损坏 / 截断）',
  E_VERIFY_APKSIGNER_MISSING: '打不开 apksigner.jar：同一 build-tools 档位下应有 lib/apksigner.jar',
  E_VERIFY_APKSIGNER_FAILED: 'apksigner 跑不起来（java 缺失 / jar 不可读 / 输出无法解析）：先跑 --step env-init',
  E_VERIFY_SIGNATURE_INVALID: 'APK 未签名或签名损坏（apksigner verify 判定不通过）',
  E_VERIFY_APPID_MISMATCH: 'applicationId 与 config/appIdentity.json 不一致',
  E_VERIFY_VERSION_MISMATCH: 'versionName 与根 package.json 的 version 不一致',
  E_VERIFY_VERSIONCODE_MISMATCH: 'versionCode 与根 package.json 的 androidVersionCode 不一致',
  E_VERIFY_DEBUGGABLE: 'release 产物带 android:debuggable=true：禁止上传 / 禁止分发（Issue #60）',
  E_VERIFY_FINGERPRINT_MISMATCH: 'APK 签名证书 SHA-256 != expectedCertSha256（签名本身有效，但证书不是已发布那把）',
  E_VERIFY_SIZE_LIMIT: 'APK 体积超过 --max-size-mb 上限',
};

/** 一行说明：`E_ENV_JDK_TOO_OLD —— <hint>` */
export function explainCode(code) {
  return FAILURE_CODES[code] ? `${code} —— ${FAILURE_CODES[code]}` : `${code} —— （未登记的失败码）`;
}

/** 断言：不成立就抛带码的已知失败。 */
export function ensure(condition, code, message, extra = {}) {
  if (!condition) throw new BuildError(code, message, extra);
}

/** 把命令输出裁成「最后 n 行」，只用于报错定位，不进日志正文。 */
export function tail(text, lines = 20) {
  const all = String(text || '').trimEnd().split(/\r?\n/);
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}
