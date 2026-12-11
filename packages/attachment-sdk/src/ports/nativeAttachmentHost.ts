/**
 * 原生附件抽取宿主的契约（JNI / XCFramework 那一侧要实现的形状）。
 *
 * 为什么不是直接让它实现 `ParserPort`：`ParserPort` 是**同步可判**的（`accepts` 同步、`parse` 只吃
 * bytes），而原生侧要暴露的是「本引擎支持哪些格式 + 引擎版本 + 一次抽取调用」。两层之间由
 * `adapters/native.ts` 做映射，原生实现就不必知道契约层的错误分类与预算口径。
 *
 * 两个字段**必须同步可得**（不能是 Promise）：
 *   · `formats` —— `ParserPort.accepts` 是同步的（`selectParser` 在 `await` 之前就调用它，
 *     见 packages/contracts/src/attachments.ts:146-156），登记时给不出格式表就没法参与选路；
 *   · `engineVersion` —— 它要进 `parserVersion`，而 `parserVersion` 在**构造期**就要算好
 *     （注册表用它拼缓存键 `sha256@parserVersion`）。给成 Promise 会迫使整个工厂变异步，
 *     而工厂的调用点 `useChatAttachments.ts:57` 在 `useMemo` 里是同步的。
 * 原生模块用 `getConstants()` 一类同步常量出口提供这两项即可。
 */

export type NativeAttachmentFormat =
  | 'pdf'
  | 'docx'
  | 'doc'
  | 'xlsx'
  | 'xls'
  | 'pptx'
  | 'ppt'
  | 'txt'
  | 'md'
  | 'html'

/**
 * 原生侧的失败分类。**故意比契约的五档多两档**：
 *   · `cancelled` —— 用户中途放弃，不是文件的问题；
 *   · `native-crash` —— 抽取器崩了（Rust panic / 原生异常），也不是文件的问题。
 * 契约只有五档（`ParserErrorCode`），映射见 `internal/errorMap.ts`：两档都折进 `corrupt`，
 * 但**原码保留在 `detail.reason`**，否则排查时无法区分「文件坏了」和「引擎崩了」。
 */
export type NativeParseFailureCode =
  | 'encrypted'
  | 'corrupt'
  | 'unsupported'
  | 'too-large'
  | 'no-capability'
  | 'cancelled'
  | 'native-crash'

export type NativeParseRequest = {
  /**
   * 原件字节。当前**只能**走这条路：契约层的 `ParserInput` 没有 `uri` 字段
   * （packages/contracts/src/attachments.ts:70-79），所以调用方已经把文件读进 JS 堆了。
   * 想让原生侧直接吃 `file://` 省掉这次全量读取，需要给 `ParserInput` 加一个可选 `uri`
   * —— 那是契约扩展，不在本包职权内，见 README 的「已知边界」。
   */
  readonly bytes: Uint8Array
  readonly name: string
  readonly mimeType: string
  /** 字符预算：原生侧应据此提前停止累积，而不是先抽出 200MB 再让 JS 侧拒绝。 */
  readonly maxChars: number
}

export type NativeParseResult =
  | {
      readonly ok: true
      readonly format: NativeAttachmentFormat
      readonly text: string
      /** 嵌入对象被丢弃、字体缺失、扫描页无文本层等可解释的降级，逐条给人看。 */
      readonly warnings: readonly string[]
    }
  | {
      readonly ok: false
      readonly code: NativeParseFailureCode
      readonly detail?: Readonly<Record<string, string | number>>
    }

export type NativeAttachmentHost = {
  /**
   * 引擎版本。★ 必须如实上报：
   * 它进 `parserVersion`（`xberg-pdf@xberg-1.5.5`）进而进缓存键，谎报或写死常量会让
   * 「引擎升级后老缓存盖住新行为」——这正是 packages/contracts/src/attachments.ts:97-99
   * 明令禁止的形态（同 sha256 必须靠版本区分语义）。
   *
   * **语义：这是个「描述符」，不是逐格式版本的权威来源。** 类型仍是 `string`（不改签名），两种写法：
   *   · 标量 `'xberg-1.5.5'` —— 老形态，本宿主声明的**所有**格式共用这一个引擎版本；
   *   · 映射 `'xlsx=calamine-0.39.0;txt=builtin-text-1;md=builtin-text-1'` —— 逐格式给版本
   *     （一个宿主可以同时带几种引擎）。key 必须是真格式名且不许重复，坏项直接抛装配错误。
   *
   * 逐格式的**权威版本**是各端口自己的 `parserVersion`（`calamine-xlsx@calamine-0.39.0`）：
   * 「这份正文谁产出的、按哪个版本缓存」请看 `parserVersion`，不要去解析
   * `AttachmentParser.engineVersion` 这个字符串。值以 `ERR:` 开头或为空 = 该引擎没编进来，
   * **不许**拼进 `parserVersion`。
   */
  readonly engineVersion: string
  /** 本宿主**真正**支持的格式；不支持的格式不要声明（声明了就等于抢走了降级路径的机会）。 */
  readonly formats: readonly NativeAttachmentFormat[]
  /**
   * 一次抽取。`signal` 为将来预留：`ParserPort.parse` 目前没有取消通道，
   * 本包调用时不会传（见 README「已知边界」）。实现方必须容忍 undefined。
   */
  readonly parse: (request: NativeParseRequest, signal?: AbortSignal) => Promise<NativeParseResult>
  /** 可选：原生侧若支持真取消，暴露出来供将来的取消通道使用。当前无人调用。 */
  readonly cancel?: (requestId: string) => Promise<void>
}
