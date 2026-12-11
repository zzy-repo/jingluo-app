/**
 * `packages/app-config/identity.mjs` 的类型声明（Issue #271 的读取器，2026-12 边界收口时从
 * `scripts/lib/appIdentity.mjs` 归位到这里）。
 *
 * 没有这个文件，`tsc`（module/moduleResolution: NodeNext）对相对路径的
 * `import ... from '<…>/packages/app-config/identity.mjs'` 会报 TS7016；缺了别处补 any —— 补这里。
 *
 * 注意：这是**构建期**入口（依赖 `node:fs`），app 代码不许 import；运行时的配置走
 * `@jingluo/app-config` 的 `getAppConfig()`。
 */

/** 仓库根（本模块在 <root>/packages/app-config/ 下，向上两级） */
export declare const REPO_ROOT: string;

/** 唯一来源：配置文件（相对仓库根） */
export declare const APP_IDENTITY_REL_PATH: string;

/** Java / Android 包名语法（小写段 + 点，至少两段） */
export declare const RE_JAVA_PACKAGE: RegExp;

/** 证书指纹：64 位小写十六进制 */
export declare const RE_CERT_SHA256: RegExp;

/** 配置不合法（缺字段 / 格式不对）：调用方应当直接失败，不许猜默认值 */
export declare class AppIdentityError extends Error {}

/** 校验后的应用身份（`loadAppIdentity()` 的返回值） */
export interface AppIdentity {
  /** 包名，同时是设备指纹（= 账号身份）的输入 */
  readonly applicationId: string;
  /** Android namespace */
  readonly namespace: string;
  /** 桌面显示名 */
  readonly label: { readonly zh: string; readonly en: string };
  /** 发行签名证书 SHA-256（更新包验签） */
  readonly expectedCertSha256: string;
  /** 是否允许更新链路走明文 http */
  readonly allowInsecureUpdateTransport: boolean;
}

export declare function identityPath(root?: string): string;

/** 逐字段校验；返回问题清单（空数组 = 合法） */
export declare function validateAppIdentity(value: unknown): string[];

/** 读配置并校验；任何不合法都抛 AppIdentityError（调用方不要兜底猜值） */
export declare function loadAppIdentity(root?: string): AppIdentity;
