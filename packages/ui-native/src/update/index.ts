/**
 * 应用更新模块（复刻旧版 `src/components/settings/AppUpdateField.module.css` 200 行 +
 * `src/components/update/UpdateDialog.module.css` 196 行）。
 *
 * 只导出两件东西：
 *   · `UpdateDialog`：三档状态（有新版本 / 已最新 / 检查失败）的弹窗本体，
 *     负责标题、说明列表、版本行、事实表、更新说明、下载进度条与主次按钮；
 *   · `AppUpdateField`：设置页里的「应用更新」字段行 + 挂在上面的结果弹窗。
 *
 * 三个纯函数（`updateSizeText` / `updatePublishedText` / `updateSnapshotText`）也一并导出：
 * 旧版这三段格式化分别写在 `UpdateDialog.tsx:10/18` 与 `AppUpdateField.tsx:52/81`，
 * 搬迁后仍必须只有一份口径（弹窗与设置面板的大小文案不许一处 5.2 MB 一处 5452595 B）。
 */
export {
  UpdateDialog,
  updatePublishedText,
  updateSizeText,
  updateSnapshotText,
  type UpdateDialogCache,
  type UpdateDialogDiagnostics,
  type UpdateDialogFact,
  type UpdateDialogProps,
  type UpdateDialogState,
} from './UpdateDialog.js'
export { AppUpdateField, UPDATE_CACHE_PREVIEW_ROWS, type AppUpdateFieldProps } from './AppUpdateField.js'
