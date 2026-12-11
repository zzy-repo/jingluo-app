# F12 feedback（反馈草稿 / 预览 / 导出 / 提交）

逻辑模块：目录 + 公开 `index.ts`。**零 IO、零网络**：诊断采集与上传都是注入端口，
`now` 也注入（不读系统时钟）。收成一条可断言的链路：

```
draft（用户填的）→ preview（用户点「查看要上传的内容」）→ submit（只有预览过的草稿能提交）
```

三条硬约束（改代码前先读）：

1. **默认不上传隐私内容**：正文 / 联系方式只有 `allowUserContent === true` 才进载荷，
   否则 `userContent` 恒为 `null`（**不是空串** —— 空串会让人以为「传了个空字段」）；
2. **诊断必须经脱敏端口**：本层不做脱敏，只接受注入的 `FeedbackDiagnosticsPort` + `RedactorPort` 口径；
   没接端口 = 没有诊断可传（`diagnostics-missing`），绝不回落到「未脱敏的原始数据」；
3. **没有预览不提交**：`FeedbackPreview.draftFingerprint` 必须与当前草稿一致，否则要求重新预览 ——
   防的是「预览看的是 A 版、上传的却是 B 版」。

## owner（负责人）

W8-10。改动必须同步 `tests/unit/w8-10-feat-ops-protection.test.mjs` §4 的预览 / 提交 / 导出用例。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 造草稿 | `createFeedbackDraft(input, now)` | 归一 + 截断（正文 4000 / 联系方式 200 字符）；`allowUserContent` 缺省按 `false` |
| 指纹 | `feedbackDraftFingerprint(draft)` | 提交时逐字比对，不一致 = 草稿已变 |
| 预览 | `previewFeedback(draft, {diagnostics, now})` | 采集诊断 → 查未脱敏泄漏 → 生成唯一凭据；没端口/采集抛错 → `FeedbackPreviewError` |
| 泄漏探测 | `findUnredactedLeaks(value)` | 返回命中的路径清单；空数组 = 确实没命中（不等于「没脱敏」） |
| 导出 | `exportFeedbackBundle(draft, preview)` | 本机副本（可带正文）；诊断部分仍是脱敏后的视图 |
| 提交 | `submitFeedback(upload, {transport})` | 只认 `ok:true` + 非空 id 为送达；拒绝原因见 `FeedbackRefusalCode` |
| 常量 | `FEEDBACK_UPLOAD_SCHEMA_VERSION`（=1）/ `MAX_FEEDBACK_DESCRIPTION_CHARS` / `MAX_FEEDBACK_CONTACT_CHARS` | 载荷 schema 版本与长度上限，改字段必须升版本 |
| 类型 | `FeedbackDraftInput` / `FeedbackDraft` / `FeedbackDiagnostics` / `FeedbackPreview` / `FeedbackUpload` / `FeedbackRefusalCode` / `FeedbackSubmitOutcome` / 两个端口 / `FeedbackPreviewError` | 端口与 DTO |

`FeedbackRefusalCode` = `preview-required` / `diagnostics-missing` / `unredacted-diagnostics` /
`forbidden-user-content` / `transport-failed` / `transport-invalid`。

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| **草稿**（正文 / 类别 / 联系方式 / 同意位） | **本模块**（`FeedbackDraft`，页面态） | 唯一所有者；`updatedAt` 由注入的 `now()` 给 |
| **预览凭据**（指纹 / `includesUserContent` / `previewedAt`） | **本模块** | 唯一所有者；只活在当前会话，不持久化 |
| 诊断原始数据 | `services/diagnostics/**`（经 `FeedbackDiagnosticsPort.collect()`） | 只读一次；本层不缓存、不落盘；脱敏后的视图才进载荷 |
| 脱敏口径 | `services/diagnostics/**` 的 redactor | 只消费结果（`redactedCount` / `fields`），不自己实现脱敏 |
| 提交去向 / 回执 id | 服务端（经 `FeedbackSubmitPort.send`） | 不落库；只把 id 回给界面 |
| 上传载荷 schema | 后端 `POST /api/v1/feedback`（本层 `FEEDBACK_UPLOAD_SCHEMA_VERSION` 对齐） | 字段集合固定，禁止顺手加「设备 id」这类没有脱敏口径的字段 |

接线（`diagnostics/transport.http.ts`）不在本包，见 W8-10 报告「跨 WP 依赖」。

## 依赖白名单

- `../../services/diagnostics/types.ts`（`FeedbackCategory` 与诊断 DTO 类型）
- `../../services/diagnostics/ports.ts`（端口类型）
- 本目录内文件

禁止：`transport.http.ts` 之类的具体上传实现、`services/chat/**`、其他 feature、`idb`、`@capacitor/*`、
`src/app/**`、`src/components/**`、任何 `Date.now` / `Math.random`（时间与 id 全部注入）。

## 测试映射

`tests/unit/w8-10-feat-ops-protection.test.mjs` §4：

- 预览：未同意上传正文时 `userContent` 为 `null`（不是空串、不是空对象）；
- 提交：没预览不许发；预览后改了草稿要重新预览；
- 提交：脱敏失效（`findUnredactedLeaks` 命中）→ 拒绝上传，宁可让用户重试也不把密钥发出去；
- 提交：脱敏生效 → 上传成功，载荷里 `userContent` 恒为 `null` 且带回执 id；
- 提交：用户同意后才带正文；端口「成功」却没有回执 id 不算送达；
- 预览失败不伪造：没接诊断端口 / 采集抛错都要显式失败（`diagnostics-missing` / `diagnostics-failed`）；
- 导出：本机副本带正文，诊断部分仍走脱敏。
