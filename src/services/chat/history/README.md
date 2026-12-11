# 历史导入导出

chat-demo 使用 `export_format_version: 3` 的历史会话 ZIP，导出文件名为 `deepseek_data-日期.zip`。字段定义见 [format.ts](./format.ts)，实际校验规则见 [schema.ts](./schema.ts)。

## 归档结构

导出按以下顺序写入：

```text
manifest.json                                      格式版本，必须是首个条目
chat_sessions/{session_id}.json                    全部会话 JSON（含消息树）
chat_session_index.json                            会话索引
chat_sessions/{session_id}_files/{file_id}_{file_name}  全部图片原件
```

导入也支持“会话 JSON → 该会话图片”交错排列、索引在末尾的顺序。`user.json` 可位于 manifest 与会话之间，导入时跳过；本项目不导出账号信息。图片按 `FILE.export_path` 匹配。

可选字段允许缺省；时间接受以 `Z` 结尾、带可选小数秒的 UTC 时间。校验后只保留已定义字段，未知类型或无法解析的内容片段直接丢弃；容器和元数据字段不合法仍会导致导入失败。

## 导入与替换

1. 用户确认覆盖后，先读取首个条目检查格式与版本；不符合时直接失败，不中止正在生成的回答。
2. 检查通过后停止生成，导入期间禁止修改会话。逐条解析会话并写入 IndexedDB 暂存区，按 `FILE.is_image` 保留图片身份，再读取图片原件并回填 MIME。图片按文件 ID 去重；字节识别仅补充具体 MIME，无法识别时仍按图片处理。
3. 校验索引与会话一一对应、消息树和 ZIP 完整性后，在同一个事务中用暂存内容替换全部本地会话与附件。校验或提交失败时保留原有记录；中断遗留的暂存在下次导入前清理。

消息树以 `id` / `parent_id` 还原，父消息 ID 必须小于子消息 ID、角色交替、根为提问。`current_message_id` 决定当前分支；其他节点默认选中 ID 最大的子消息。缺失原件的附件保留文件名和大小，不进入后续请求；有原件的导入图片在首次用于请求时上传。

导入时一次性转换为正式消息，正文、思考用时、模板标识、工具结果与阅读链接签名都保存在本地消息字段中，不保留原始消息副本。展示、请求与导出统一读取这份消息。只支持当前数据格式，不提供旧数据库迁移。

## 展示与上下文

- 展示提问、正文、思考、附件，以及搜索、打开网页、页内查找步骤。搜索状态和查找词存在时用于展示；`READ_LINK` 有合法 URL 时展示链接与标题，仅含签名的记录用于请求上下文。展示链接仅接受 HTTP / HTTPS。
- `TIP`、`CONTENT_RISK`、`PARTIAL_FILE_READ`、`TOOL_IMAGE_SEARCH` 等没有对应展示的内容直接丢弃，不显示占位或提示；工具分组等未映射到本地消息的元数据也不保留。完整转换规则见 [toLocal.ts](./toLocal.ts)。
- `FINISHED` 转成已完成，`INCOMPLETE` / `WIP` 转成已停止，`FAILED` / `CONTEXT_LENGTH_EXCEEDED` / `TIMEOUT` 转成错误，`CONTENT_FILTER` 转成拒绝。思考与搜索开关保存在回复中。
- 错误回复的模板文案显示为红字和感叹号提示，正文和思考独立展示。拒绝及其他非错误模板使用正文样式，拒绝回复丢弃普通正文和思考，可复制模板，不能重新生成。模板统一单独展示，不混入工具步骤前的说明文字。
- 错误与模板回复保留在消息树中，其所在轮次不进入后续请求上下文。
- 已完成或已停止、有正文、非拒绝且不含服务端模板的回复可以进入上下文。
- 续写统一由本地消息的 `prefix` 与回复状态、内容决定：新生成的回复设置 `prefix: true`，导入的回复统一设置 `prefix: false`，不能继续生成。模板回复与含工具块的回复也不能续写。`prefix` 不发送到 API；只有允许续写的回复才会作为末尾 assistant 发送。
- 请求从当前消息回传正文及 `READ_LINK` 工具块中的签名、URL 和标题，供服务端恢复网页上下文。历史思考和其他工具块不回传，见 [../reply.ts](../reply.ts)。

## 导出范围

导出完整消息树与当前分支，只附带本地存在的图片原件；非图片附件仅有元数据。所有消息都从当前正式消息转换为归档片段，包含搜索状态、页内查找词、模板正文、思考用时，以及成功阅读链接结果的签名、URL 和标题。导入后修改的内容、状态和附件以当前值为准，不回写原始归档。具体映射见 [toArchive.ts](./toArchive.ts)。

本地错误和拒绝提示以导出时的界面语言写入 `TEMPLATE_RESPONSE`，导入后保留文案且不参与上下文；正常空回复和达到长度上限的回复不补造提示。已有模板原样保留，重复导出不会重复追加这些提示。

导出开始时保留列表和已加载会话的内存快照，未打开的会话再逐条从 IndexedDB 读取，不写入界面详情缓存。读取期间会话被删除而无法取得内容时，整次导出失败；导出标题采用开始时的列表快照。

归档不保存 API Key 或应用设置，也不能完整恢复本地运行状态：正文引用角标、非图片附件原件、模型、思考签名、原工具调用 ID、结构化错误信息（类型、状态码及重试操作等）、用量明细、非当前分支的选择，以及 `latestReminder` 快照不会保留。新提问的快照按当前设置生成。

## 模块与 ZIP 支持

| 文件                                                                           | 职责                           |
| ------------------------------------------------------------------------------ | ------------------------------ |
| [format.ts](./format.ts)、[schema.ts](./schema.ts)                             | 归档类型与字段校验             |
| [toLocal.ts](./toLocal.ts)、[toArchive.ts](./toArchive.ts)                     | 归档与本地消息转换             |
| [importArchive.ts](./importArchive.ts)、[exportArchive.ts](./exportArchive.ts) | 条目读取、暂存与归档组装       |
| [zipReader.ts](./zipReader.ts)、[zipWriter.ts](./zipWriter.ts)                 | ZIP 读写及路径、大小、CRC 校验 |
| [../backup.ts](../backup.ts)                                                   | 导入导出入口与串行队列         |

支持单卷 ZIP32 的 STORE / DEFLATE，导出使用 STORE。ZIP64、加密、分卷及非 UTF-8 的非 ASCII 文件名不支持；条目名统一按 NFC 比较。不另设业务大小上限，但受 ZIP32 容量和浏览器资源限制，导出会生成完整下载 Blob。

## 加密归档封装格式（P3-g）

加密是对上面 ZIP 的一层**外壳**：输入是 `exportArchive` 产出的字节，输出是 `.jlenc` 形态的字节；解密输出逐字节等于原 ZIP，可直接交给 `importArchive`。未加密路径不变（`exportArchive` / `importArchive` / ZIP 字节均未改动）。实现见 [encryptedArchive.ts](./encryptedArchive.ts)，WebView 适配器见 [encryptedArchiveWebCrypto.ts](./encryptedArchiveWebCrypto.ts)。本期尚未接线到 backup.ts / UI。

方案（ADR 裁定）：口令经 PBKDF2-HMAC-SHA256（随机盐）派生 KEK；KEK 用 AES-256-GCM 包裹随机生成的 CEK；CEK 用 AES-256-GCM 加密内容。不引入新依赖，密码学经注入的 `CryptoPort`。

头部字段（大端；v1 头长 111 字节）：

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 8 | 魔数 | ASCII `JLENCARC`，与 ZIP 的 `PK` 不冲突；`isEncryptedArchive` 只看它 |
| 8 | 2 | 头部版本 | 当前 1；未知版本 → `unsupported-version`，且不跑 KDF |
| 10 | 2 | 头长 | v1 = 31 + KDF 参数长 + 12 + 48 |
| 12 | 1 | 加密算法 | 1 = AES-256-GCM |
| 13 | 12 | 内容 nonce | 随机 |
| 25 | 4 | 明文长度 | 用于区分截断与篡改 |
| 29 | 1 | KDF 标识 | 1 = PBKDF2-HMAC-SHA256 |
| 30 | 1 | KDF 参数长 | PBKDF2：4 + 盐长（16–64，写入固定 16） |
| 31 | 4 | 迭代次数 | 下限 100000（代码强制，低于即拒绝），默认 600000，上限 10000000 |
| 35 | 16 | 盐 | 随机 |
| 51 | 12 | 包裹 nonce | 随机 |
| 63 | 48 | 包裹后的 CEK | AES-256-GCM(KEK, CEK)，含 16 字节 tag |
| 111 | 明文长度 + 16 | 内容密文 ‖ tag | AES-256-GCM(CEK) |

认证（AAD）：内容 GCM 的 AAD = 魔数、版本、算法、内容 nonce、明文长度（不含 KDF 与包裹字段，所以轮换不必重加密）；包裹 GCM 的 AAD = 头部中除包裹后 CEK 外的全部字节 + 内容 tag。因此头部任一字节、密文任一字节被改，都会在包裹或内容认证处失败。口令按 NFKC 归一后以 UTF-8 编码（跨平台输入法组合形式不同也能互通）。

错误类别（`EncryptedArchiveError.kind`）：`wrong-passphrase-or-corrupt`（口令错、空口令、魔数错、任何篡改，统一一个类别与文案，不当判别口令的预言机）、`unsupported-version`（未知头部版本 / 算法 / KDF，或迭代次数超上限）、`weak-params`（迭代次数低于下限，即使认证通过也拒绝，防降级）、`truncated`（长度不足）、`invalid-input`（调用方参数错误，只出现在加密 / 轮换的参数检查和非字节输入）。校验全部先于 KDF 执行。

密钥轮换：`rewrapArchive` 只用旧口令解出 CEK、用新口令（新盐 / 新 nonce）重新包裹，密文段逐字节不变，旧口令对新文件失效。取舍：CEK 不变，所以拿着**旧文件副本**加旧口令的人仍能解出内容；需要吊销已泄露的旧副本时，应解密后重新加密（新 CEK）。轮换只校验头部与内容 tag，不解密内容主体。

升级到 Argon2 的兼容路径：头部版本保持 1，新增 KDF 标识 2（Argon2id）与其参数块（内存 / 迭代 / 并行度 / 盐，头长随参数长度变化，解析按头长与 KDF 参数长，不硬编码偏移）。旧客户端读到 KDF 标识 2 返回 `unsupported-version`；新客户端继续识别标识 1，旧归档无需迁移，轮换时可顺带升级到新 KDF。内容算法升级同理使用新的算法标识。若头部布局本身需要变化，则提升头部版本。

已知答案：固定随机序列（CEK 01–20、盐 21–30、包裹 nonce 31–3c、内容 nonce 3d–48，十六进制）下的输出字节写死在 `tests/unit/p3g-encrypted-archive.test.mjs`，并由 `tests/helpers/p3g-reference.mjs` 独立实现对账。
