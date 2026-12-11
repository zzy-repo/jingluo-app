// P3-h 夹具：本地 Session 形状的「含未知内容」会话（未来字段统一以 future 开头，便于负控与泄漏扫描）。
const att = (id, extra = {}) => ({ id, serverId: null, name: `${id}.bin`, size: 3, isImage: false, mimeType: 'audio/ogg', ...extra })

/** 未知内容的标记串：导出 / 转换结果里出现任何一个都说明未知内容被保留了。 */
export const UNKNOWN_MARKERS = ['futureSessionField', 'futureMsgField', 'future_block', 'futureBlockField', 'futureKind', 'futureAttachmentField']

export const unknownLocalSession = (id = 'ev-1') => ({
  id, title: `演进-${id}`, createdAt: 1_760_000_000_000, updatedAt: 1_760_000_001_000,
  rootMessageId: 'u1',
  futureSessionField: { nested: [1, 'x', null, { deep: true }], empty: [], zero: 0, no: false },
  messages: [
    {
      id: 'u1', role: 'user', content: '问题 🙂', createdAt: 1_760_000_000_000, parentId: null, selectedChildId: 'a1',
      files: [att('f1', { futureKind: 'audio', futureAttachmentField: { sampleRate: 44100 } })],
      futureMsgField: 'keep-me',
    },
    {
      id: 'a1', role: 'assistant', createdAt: 1_760_000_000_500, model: null, prefix: false, status: 'done', parentId: 'u1',
      blocks: [
        { type: 'thinking', thinking: '想', elapsedSeconds: 1 },
        { type: 'future_block', payload: { a: [1, 2, 3] }, futureBlockField: 'x' },
        { type: 'text', text: '答案', futureBlockField: 'on-known-block' },
      ],
      futureMsgField: { reply: true },
    },
  ],
})
