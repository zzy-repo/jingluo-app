/**
 * W8-12：字节与哈希的小工具（导出器、staging、对账都要用同一份，避免三处换算不一致）。
 *
 * 为什么不直接用 `new TextEncoder()` 散在各文件：对账的含义是「两端逐字节相同」，
 * 一旦某处用了别的方式（例如 `String.length` 估字节数），两端的量纲就不一样了。
 */

const encoder = new TextEncoder()

/** 规范化 JSON 文本 → UTF-8 字节。哈希与体积估算都走这一条。 */
export const utf8Bytes = (text: string): Uint8Array => encoder.encode(text)

/**
 * 二进制字节在 staging 里的存放键（与附件的 `fileId` 命名空间分开，互不覆盖）。
 *
 * 放在 `bytes.ts` 而不是 `exporter.ts`：导出端（`exporter`）与搬运端（`targetApply`）
 * 都要用它，而 `targetApply → exporter` 会与 `exporter → ports → targetApply` 一起成环
 * （`check:cycles` 报的那条）。它只是「位置 → 键」的纯字符串拼装，与 `utf8Bytes` /
 * `originalBytes` 同族 —— 落在字节工具层，两边的依赖都变成指向本文件的单向边。
 */
export const binaryRefOf = (store: string, key: string, fieldPath: string): string =>
  `asset:${store}:${key}:${fieldPath}`

/**
 * 把旧库里「原件」的位置值转成字节。
 *
 * 三种都要认，因为同一份旧数据在不同壳里落成的形状不同：
 *  · `Blob`：WebView 里 `idb` 写进去的就是 Blob；
 *  · `Uint8Array` / `ArrayBuffer`：部分升级路径或测试夹具直接存字节。
 * 认不出来就返回 undefined —— 由调用方判损坏，**不许**当成空文件放过去。
 */
export const originalBytes = async (value: unknown): Promise<Uint8Array | undefined> => {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer())
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value)
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value)
  }
  return undefined
}

/**
 * 规范化序列化**字节数**的一次性旁存（C 工作包）。
 *
 * 为什么在这里而不是各自的文件里：同一份记录在一次导入里会被规范化序列化两次 ——
 * 导出阶段把整批记录序列化后算 store 哈希（`exporter.ts`），staging 估空间时**又**逐条序列化一遍
 * （`staging.ts` 的 `estimateStagingBytes`）。后者要的只是这份文本的 **UTF-8 字节数**，
 * 与导出阶段那次序列化一一对应，所以一次算完可以两处共用。
 *
 * 为什么存**字节数**而不是文本本身：快照里的记录对象会活到整次迁移结束（staging / 对账 / 搬运
 * 都要读它），若旁存整份文本，峰值就多出一整份「快照的全部规范化 JSON」—— 那正好是这次提提速
 * 不该付的代价。字节数是**定长数字**（每条记录几十字节的条目开销），与记录量同阶，不随字段内容膨胀。
 * 数字必须由 `utf8Bytes(text).byteLength` 算出，不能拿 `text.length` 顶替：中文标题的
 * UTF-8 长度是字符数的 3 倍，混用会让空间估算偏小到可能写满磁盘。
 *
 * 为什么用 `WeakMap` 而不是 `Map`：键是**规范化后的记录对象**本身，键被回收时数字一起走 ——
 * 不需要任何失效策略，也不会把「上一次导入的记录」留在进程里。快照若来自反序列化（没有旁存），
 * 读取方拿不到数字就自己序列化一遍，语义完全一样，只是没省下这次计算。
 */
const canonicalByteLengths = new WeakMap<object, number>()

/**
 * 内部直连导出→暂存管道（`runBridgeMigration`）专用的**一次性消费**规范化 JSON 文本旁存。
 *
 * 仅当调用方显式声明 `retainCanonicalTexts: true`（快照不暴露给外部篡改、紧接着进入 `stageSnapshot`）
 * 时写入；`sqliteStaging.putRows` 消费一行即 `delete` 释放字符串，且 `stageSnapshot` 结束时兜底清空，
 * 既省去 staging 写入阶段对全库长会话的二次递归键排序 `canonicalJson`，又不在后续阶段驻留 JSON 文本。
 */
const preparedCanonicalTexts = new WeakMap<object, string>()

/** 登记一条记录的规范化 UTF-8 字节数（导出阶段调用），并原样返回便于串联。 */
export const rememberCanonicalByteLength = (value: object, byteLength: number): number => {
  canonicalByteLengths.set(value, byteLength)
  return byteLength
}

/**
 * 取一条记录的规范化 UTF-8 字节数；没旁存过（或不是同一个对象）返回 undefined，由调用方自己序列化。
 *
 * 只回答「多长」，不回答「长什么样」：需要文本的地方（参与哈希的那份拼接）一律自己序列化，
 * 免得出现「旁存的文本」与「记录当前内容」不一致的第二种真源。
 */
export const canonicalByteLengthOf = (value: object): number | undefined => canonicalByteLengths.get(value)

/** 登记受控管道内一条不可变快照记录的规范化 JSON 文本（仅供紧随其后的 staging 一次性取走）。 */
export const rememberPreparedCanonicalText = (value: object, text: string): void => {
  preparedCanonicalTexts.set(value, text)
}

/** 一次性取走并立即释放旁存的规范化 JSON 文本；未命中返回 undefined。 */
export const takePreparedCanonicalText = (value: object): string | undefined => {
  const hit = preparedCanonicalTexts.get(value)
  if (hit !== undefined) {
    preparedCanonicalTexts.delete(value)
  }
  return hit
}

/** 兜底清理一批记录上尚未消费的规范化 JSON 文本（异常中止或自定义 StagingPort 未走 sqliteStaging 时释放内存）。 */
export const clearPreparedCanonicalTexts = (rows: Iterable<object>): void => {
  for (const row of rows) {
    preparedCanonicalTexts.delete(row)
  }
}
