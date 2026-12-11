/**
 * 外部导入端口（W13-04 子项 D 的第二半）：系统「用鲸落打开」/ 分享进入的文件 → 草稿附件。
 *
 * 为什么这是个**端口**而不是一段处理逻辑：外部入口在 Web / Android / iOS 上完全不同
 * （`postMessage` / Android `Intent.ACTION_SEND` / iOS `Share Extension` + App Group），
 * 而且它们都会在**应用还没准备好的时候**到达 —— 端口的存在就是为了把这些差异关在平台层，
 * 让「外部文件怎么进草稿」在上层是一条可测试的流水线。
 *
 * 契约里三件刻意的事：
 *  1. **懒读取**：分享进来的是 URI，不是字节。`readBytes()` 是函数而不是 `bytes` 字段，
 *     否则平台层只能「先读进内存再交出去」，一个大视频就会在冷启动路径上炸掉；
 *  2. **每条请求都有 `requestId`**：一次分享可能带多个文件，处理进度与「这条被拒了」的反馈
 *     都要能对上号（不然用户看到「导入失败」却不知道是哪一个）；
 *  3. **拒绝必须带原因**（`reject(request, reason)`），不接受「悄悄丢掉」。
 *     外部导入最常见的失败是「文件名空」「0 字节」「超大」，每一种的补救动作都不同。
 *
 * 本文件只放**契约 + 内存 fake**（fake 供上层与用例使用）；真实平台实现在
 * `apps/mobile/src/infrastructure/platform/**`，属别的包的范围。
 */

/** 外部入口来源。分来源是为了能做「同一次分享去重」与排查「哪个入口有问题」。 */
export type ExternalImportSource = 'open-with' | 'share' | 'clipboard-files'

export type ExternalImportRequest = {
  /** 唯一 id（由平台层生成；同一次分享的多个文件各一条） */
  readonly requestId: string
  readonly source: ExternalImportSource
  /** 原始文件名（可能为空串 —— 平台层拿不到时不要编一个，交给下方校验统一拒） */
  readonly name: string
  readonly mimeType: string
  /** 懒读取原文字节；失败时应抛错（调用方按 `read-failed` 拒绝） */
  readonly readBytes: () => Promise<Uint8Array>
  /** 来源 URI / 路径，用于审计与去重（可选：有些平台只给字节流） */
  readonly sourceUri?: string
}

/** 拒绝原因。每一种对应一个不同的补救动作，不能折叠成「导入失败」。 */
export type ExternalImportRejectReason =
  /** 文件名为空：缺原件时界面只剩名称可显示，没名字等于无法降级展示 */
  | 'name-missing'
  /** 0 字节：不是「空文件」，是坏数据 */
  | 'empty-file'
  /** 超过单份原件上限：整份拒绝（截断后的摘要与原文件不一致） */
  | 'too-large'
  /** 读字节失败（权限被回收 / URI 失效 / 磁盘错误） */
  | 'read-failed'
  /** 当前渠道不支持该类型（例如官方渠道下的文档附件，见 `providerCapabilityGate`） */
  | 'unsupported'
  /** 用户自己取消 */
  | 'user-cancelled'

export type ExternalImportRejection = {
  readonly requestId: string
  readonly reason: ExternalImportRejectReason
  /** 补充说明（进日志与调试面板；永不为空） */
  readonly detail: string
}

/**
 * 端口契约。`drain` 一次取走当前排队的全部请求 —— 外部入口通常是「一批」到达的
 * （多选分享、连续两次「用鲸落打开」），一次一条会让两次导入交错成半个草稿。
 */
export type ExternalImportPort = {
  /** 取走并清空队列（没有请求时返回空数组，不阻塞、不抛错） */
  readonly drain: () => Promise<readonly ExternalImportRequest[]>
  /** 看一眼队首但不消费（冷启动判断「要不要显示导入提示」用） */
  readonly peek: () => Promise<ExternalImportRequest | undefined>
  /** 拒绝一条请求并记账（**必须**调用；静默丢弃会让用户以为文件进了草稿） */
  readonly reject: (request: ExternalImportRequest, reason: ExternalImportRejectReason, detail: string) => Promise<void>
  /** 最近的拒绝记录（供「导入失败」提示与诊断面板读取） */
  readonly rejections: () => Promise<readonly ExternalImportRejection[]>
}

/** 校验后的可落地结果：交给 `addAttachment` 的三个字段 + 字节。 */
export type MaterializedExternalImport = {
  readonly name: string
  readonly mimeType: string
  readonly bytes: Uint8Array
}

export type MaterializeResult =
  | { readonly ok: true; readonly value: MaterializedExternalImport }
  | { readonly ok: false; readonly reason: ExternalImportRejectReason; readonly detail: string }

/**
 * 把一条请求「落地」成可入库的字节 + 元数据。
 *
 * 返回**判别联合**而不是抛错：这里的失败是正常业务分支（用户分享了一个 0 字节文件），
 * 上层要按原因分别处理（提示 / 跳过 / 换渠道），用异常表达会逼着调用方写 try/catch。
 */
export const materializeExternalImport = async (
  request: ExternalImportRequest,
  options: { readonly maxBytes: number }
): Promise<MaterializeResult> => {
  if (request.name.trim() === '') {
    return { ok: false, reason: 'name-missing', detail: '平台层没有给出文件名，无法作为附件收录' }
  }
  let bytes: Uint8Array
  try {
    bytes = await request.readBytes()
  } catch (error) {
    return {
      ok: false,
      reason: 'read-failed',
      detail: `读取原件失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (bytes.byteLength === 0) {
    return { ok: false, reason: 'empty-file', detail: '原件为 0 字节' }
  }
  if (bytes.byteLength > options.maxBytes) {
    return {
      ok: false,
      reason: 'too-large',
      detail: `原件 ${bytes.byteLength} 字节，超过上限 ${options.maxBytes} 字节`,
    }
  }
  return {
    ok: true,
    value: { name: request.name, mimeType: request.mimeType === '' ? 'application/octet-stream' : request.mimeType, bytes },
  }
}

export type ExternalImportPortFake = ExternalImportPort & {
  /** 压入一条请求（返回补齐了 `requestId` 的完整请求，便于用例断言） */
  readonly enqueue: (
    request: Omit<ExternalImportRequest, 'requestId'> & { readonly requestId?: string }
  ) => ExternalImportRequest
  /** 当前排队条数 */
  readonly pending: () => number
}

/** 内存实现：顺序队列 + 拒绝账本。没有定时器、没有 IO，因此用例完全确定。 */
export const createExternalImportPortFake = (): ExternalImportPortFake => {
  const queue: ExternalImportRequest[] = []
  const rejections: ExternalImportRejection[] = []
  let seq = 0

  return {
    enqueue: (request) => {
      seq += 1
      const full: ExternalImportRequest = {
        ...request,
        requestId: request.requestId === undefined || request.requestId === '' ? `ext-${seq}` : request.requestId,
      }
      queue.push(full)
      return full
    },
    pending: () => queue.length,
    drain: async () => {
      const taken = queue.splice(0, queue.length)
      return taken
    },
    peek: async () => queue[0],
    reject: async (request, reason, detail) => {
      rejections.push({ requestId: request.requestId, reason, detail: detail === '' ? reason : detail })
    },
    rejections: async () => [...rejections],
  }
}
