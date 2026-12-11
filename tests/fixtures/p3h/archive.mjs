// P3-h 夹具：带「当前版本不认识的内容」的归档（v3 结构 + 未知字段 / 未知 fragment 类型 / 未知附件字段）。
// ZIP 由 domain05 夹具的 buildZip 拼，只负责造结构。
import { strToU8 } from 'fflate'
import { TIME, manifestBytes, message, sessionFile, indexEntry, zipFile, png } from '../domain05/archive.mjs'

export { TIME, manifestBytes, png, zipFile }

/** 一个带全套未知内容的会话文件（JSON 对象，未序列化）。 */
export const unknownRichSession = (id = 'unk-s1') => {
  const file = sessionFile({
    id,
    messages: [
      message(1, null, 'USER', '你好', { future_msg_field: { a: [1, 2] } }),
      message(2, 1, 'ASSISTANT', '答案：你好 🙂', {
        fragments: [
          { type: 'THINK', content: '先想想', elapsed_secs: 1.5, future_think_field: 'x' },
          { type: 'FUTURE_AUDIO', url: 'blob:audio-1', duration_ms: 1200 },
          { type: 'RESPONSE', content: '答案：你好 🙂', future_resp_field: true },
        ],
      }),
    ],
  })
  return { ...file, future_session_field: { nested: ['k', null] } }
}

export const jsonBytes = (value) => strToU8(JSON.stringify(value))

/** 把若干会话文件对象打成合法 v3 包（manifest → 会话 → index）。version 可改成未来值。 */
export const archiveOf = (sessions, { version = 3, manifestExtra = {}, extraEntries = [] } = {}) =>
  zipFile([
    ['manifest.json', jsonBytes({ export_format_version: version, ...manifestExtra })],
    ...sessions.map((s) => [`chat_sessions/${s.id}.json`, jsonBytes(s)]),
    ['chat_session_index.json', jsonBytes(sessions.map((s) => indexEntry(s.id, { title: s.title })))],
    ...extraEntries,
  ])
