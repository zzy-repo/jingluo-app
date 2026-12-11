/**
 * W5/D2 任务 3 —— App 侧**离线 Mermaid 资产描述**（图形工作宿主唯一允许执行的脚本）
 *
 * App 只负责"把随包字节交上去 + 声明它是什么"；**是否可信由 SDK 裁决**：
 * `@whalefall/renderer/native` 的 `validateGraphicsWorkHostAsset()` 会把这个描述与
 * 锁定常量（`GRAPHICS_WORK_HOST_LOCKED_ASSET`）逐字段比较，不一致直接拒绝启动工作宿主。
 *
 * 三个要点：
 * 1. `source` 只能是 `'bundled-offline'` —— `remote` / `inline-user-script` 一律被 SDK 拒；
 * 2. `sha256` / `scriptCspHash` / `byteLength` 由
 *    `docs/evidence/w5/d2/scripts/t3-offline-mermaid-asset.mjs` 从**真实字节**算出并写进
 *    `offline-mermaid/manifest.json`，运行期**不得**改写；
 * 3. `scriptCspHash` 会被原样写进工作宿主文档的 CSP `script-src`，哈希不匹配则 WebView
 *    **拒绝执行** —— 这是"绝不执行用户 JS"的浏览器级兜底。
 */

import manifest from './offline-mermaid/manifest.js';

/**
 * 交给 SDK 的资产描述（字段与 `GraphicsWorkHostAsset` 一一对应）。
 *
 * 注意：这里必须是**冻结常量**，不允许由运行时参数拼出来 —— 否则"锁定"就名存实亡。
 */
export const MERMAID_OFFLINE_ASSET = Object.freeze({
  assetId: manifest.assetId,
  version: manifest.version,
  sha256: manifest.sha256,
  scriptCspHash: manifest.scriptCspHash,
  byteLength: manifest.bytes,
  source: 'bundled-offline',
});

/** 资产摘要（诊断栏/证据用；全部来自生成清单，不是手写常量） */
export function offlineMermaidAssetSummary() {
  return Object.freeze({
    assetId: manifest.assetId,
    version: manifest.version,
    bytes: manifest.bytes,
    sha256: manifest.sha256,
    scriptCspHash: manifest.scriptCspHash,
    upstream: manifest.upstream,
    license: manifest.license,
    forbidsRuntimeNetwork: true,
    allowsUserScript: false,
  });
}

/**
 * App 侧的脚本投递方式建议。
 *
 * - `inline-locked-text`：把 `offline-mermaid/mermaid.min.js` 的**文本**交给 SDK，由 SDK 内联进文档，
 *   CSP 用 `scriptCspHash` 精确放行 —— 安全上限最高（字节级锁定 + 浏览器强制）；
 * - `bundled-asset-url`：以随包本地 URL 引入（`file:` / `asset:`），文档带 `integrity` 属性，
 *   CSP 只放行这一个 URL。用于 Metro 只能给到 URL 而不能给到文本的场景。
 *
 * 两种方式的共同点：**永远不联网、永远不执行用户脚本**。
 */
export const GRAPHICS_SCRIPT_DELIVERY = Object.freeze({
  preferred: 'inline-locked-text',
  fallback: 'bundled-asset-url',
  requireIntegrity: true,
  forbidNetwork: true,
});
