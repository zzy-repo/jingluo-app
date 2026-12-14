import { zh as consumeContractZh } from './fragments/consume-contract.js'
import { zh as w14_02Zh } from './fragments/w14-02.js'
import { zh as w14_03Zh } from './fragments/w14-03.js'
import { w14_04Zh } from './fragments/w14-04.js'
import { w14_05_zh as w14_05Zh } from './fragments/w14-05.js'
import { w17_lane5_zh as w17_lane5Zh } from './fragments/w17-lane5.js'
import { zh as w17_lane4Zh } from './fragments/w17-lane4.js'
import { w17Lane6Zh } from './fragments/w17-lane6.js'
import { mobileChatCopyZh } from './fragments/mobile-chat-copy.js'
import { wave2UnifyZh } from './fragments/wave2-unify.js'

export const zh = {
  welcomeMessageChat250808: '今天有什么可以帮到你？',
  /** #125：返回上一层的动作词。旧版基准 `back: '返回'`（`92b87a24:src/i18n/zh.ts:50`） */
  back: '返回',
  contentCaveat: '内容由 AI 生成，请仔细甄别',
  expandSiderbarButton: '打开边栏',
  collapseSiderbarButton: '收起边栏',
  newChat: '开启新对话',
  untitledChat: '新对话',
  sessionLoading: '正在加载对话...',
  sessionListLoadFailed: '对话列表加载失败，请重试',
  sessionDeleteFailed: '删除对话失败，请重试',
  // 置顶 / 取消置顶失败：抽屉里与删除走同一条 `actionError` 提示，此前这条路径把异常吞掉了。
  sessionPinFailed: '置顶或取消置顶失败，请重试',
  chatNoApiKeyHint: '请先在 设置 → 账户与消费 → 模型来源 选好渠道并填上访问凭证后再发送',
  settings: '设置',
  appName: '鲸落',
  deleteSessionModalContentTitle: '永久删除对话',
  deleteSessionWithFilesDescription: '删除后，该对话及其中上传的文件将不可恢复。确认删除吗？',
  cancel: '取消',
  delete: '删除',
  sessionItemMenuRenameOption: '重命名',
  sessionItemMenuPinOption: '置顶会话',
  sessionItemMenuUnpinOption: '取消置顶',
  sessionPinnedLabel: '已置顶',
  sessionPinnedGroup: '置顶会话',
  more: '更多',
  close: '关闭',
  sessionHistoryTimelineLabelToday: '今天',
  sessionHistoryTimelineLabelYesterday: '昨天',
  sessionHistoryTimelineLabel7days: '7 天内',
  sessionHistoryTimelineLabel30days: '30 天内',
  copy: '复制',
  copied: '已复制',
  copyFailed: '复制失败，请长按或选中文本后复制',
  // 代码块「下载」失败：文件没写下来，此前这条路径只挂了 `.catch`，返回值里的 ok:false 被忽略。
  codeDownloadFailed: '代码下载失败，请重试',
  // 「从此处分支」要先取回整份会话对象，取不到时对话框不弹 —— 这条提示补的就是那个空档。
  creativeBranchName: '分支名称',
  creativeBranchSource: '分支来源：{title}',
  creativeBranchSourceUnavailable: '原会话不可用',
  creativeBranchReturn: '回到原会话',
  chatBranchFromHereFailed: '「从此处分支」打不开，请重试',
  // Web 非安全上下文（http 非 localhost）无 crypto.subtle：主界面照常启动，**加密**备份/恢复不可用（绝不降级明文）；
  // 但主界面另有一条**用户主动触发、明确标注不设密码**的普通 ZIP 导出仍然可用 —— 文案必须说清这两件事，
  // 不能笼统写成「导出不可用」（那会把仍然存在的能力说成不存在）。
  backupCryptoUnavailableInsecureContext:
    '当前是非安全连接（HTTP），浏览器不提供加密能力：加密备份/恢复不可用；普通 ZIP 导出仍会生成未加密文件（请勿分享敏感内容）',
  // 模型选择没读出来：本轮请求会落回上一档 / 默认模型，用户必须知道不是自己选错了。
  chatModelSelectionReadFailed: '没读到当前模型选择，本轮可能仍用上一档模型',
  reauthPromptTitle: '登录已过期，请重新登录',
  reauthPromptAction: '重新登录',
  feedbackDiagnosticsCopy: '复制最近故障诊断',
  feedbackDiagnosticsHint: '仅复制最近的故障代码和时间。不包含聊天、密钥或文件路径，不会上传。',
  feedbackDiagnosticsAvailable: '有近期故障诊断可复制。',
  feedbackDiagnosticsEmpty: '没有近期故障诊断。',
  feedbackDiagnosticsCopyFailed: '无法复制故障诊断，请重试。',
  send: '发送',
  scrollToBottom: '回到底部',
  scrollToBottomHasNew: '回到底部（有新内容）',
  editMessage: '编辑消息',
  editInput: '正在编辑此条消息（发送后将从此处重新生成）',
  regenerate: '重新生成',
  continueGenerating: '继续生成',
  waitingForNetwork: '正在等待网络连接',
  changeApiKey: '更换访问凭证',
  /** 错误提示条里的「打开设置」入口（#347 / #353）：模型与接口配置都在「数据管理」 */
  openSettingsEntry: '打开设置',
  openModelsEntry: '去模型来源',
  topUp: '前往充值',
  messageSearchSummary: '1 个网页',
  messageSearchSummaries: '{count} 个网页',
  searchResult: '搜索结果',
  toolSearchIntro: '搜索',
  imageSearching: '图像搜索中...',
  searchIncomplete: '搜索未完成',
  toolSearchFail: '联网搜索暂不可用',
  toolSearchNoResult: '未搜索到合适内容',
  messageSearchNoResult: '未搜索到相关内容',
  toolSearch1Result: '搜索到 1 个网页',
  toolSearchResults: '搜索到 {count} 个网页',
  messageSearchResult: '已阅读 1 个网页',
  messageSearchResults: '已阅读 {count} 个网页',
  toolOpenOneIntro: '浏览 1 个页面',
  toolOpensIntro: '浏览 {count} 个页面',
  toolOpenFail: '浏览页面失败',
  toolOpenFailTooltip: '浏览失败',
  toolOpenViewAll: '查看全部',
  toolFindFail: '查找失败',
  toolFindIntro: '查找关键词',
  readingLink: '正在阅读',
  commonNetworkErrorToast: '网络异常，请检查你的网络状况',
  /**
   * Key 失效（#374）：以前只有这一句「无效或已被删除」，把「格式错 / 不存在 / 被轮换」
   * 三种完全不同的处境说成同一件事。现在这一句只当**上游没说清原因**时的兜底，
   * 细分文案见下面 replyApiKey* 四个 key。
   */
  replyInvalidApiKey: '上游拒绝了这份访问凭证，但没说明具体原因（可能无效、已过期或不属于当前服务地址）',
  /** 凭证格式不对（#374）：本地就能判，请求根本没发出去 */
  replyApiKeyFormatWrong:
    '当前填写的访问凭证格式不对（含空格、换行，或长度不像一份凭证），请求还没有发到上游',
  /** Key 不存在 / 已被服务端删除（#374） */
  replyApiKeyNotFound: '这份访问凭证无效或已被删除（上游查不到它：没绑定成功，或已被服务端删除）',
  /**
   * Key 被轮换 / 吊销（#374 的 `rotated` 档）。
   *
   * #451 校对（与 #357 对齐）：本机设置里的「重置额度」（`/rotate`）**不换 Key**、只重算额度，
   * 所以这条失效**不是**用户在这里点出来的 —— 是服务端那边把旧 Key 作废了。旧文案那句
   * 「换 Key 时旧 Key 会立即作废」是 #90 时代的说法，留着会让用户以为「点了重置把我的 Key 弄废了」。
   */
  replyApiKeyRotated:
    '这份访问凭证已被轮换或吊销，旧的已经失效（本机「重置额度」只重算额度、不换凭证，所以是服务端那边作废的）；可以在「内置渠道」里按设备码重新取回当前凭证，或直接换一份新凭证',
  /** 提示里的凭证身份：只说尾 4 位，让用户确认「是哪份凭证出问题」（#374） */
  replyApiKeyTailNote: '（当前凭证尾号 {tail}）',
  /**
   * 换凭证之前的提醒（#374）：用户最怕的是「换凭证把额度弄丢」，
   * 所以文案必须说清额度归账号 / 设备、并且先在额度面板确认当前账号。
   */
  replyApiKeyQuotaNote:
    '换凭证会影响额度归属，请先在额度面板确认当前账号，再决定是否更换',
  /** Key 失效提示里的「先看额度」入口（#374）：落到额度面板 / 充值页，不动 Key */
  openQuotaPanel: '查看额度',
  replyInsufficientBalance: '余额或额度不足，无法继续生成（不要重试，充值后再发）',
  /** 额度不足提示里的出路入口（#299）：复用「额度与卡密」弹层，充值套餐与卡密兑换都在里面 */
  quotaTopUpEntry: '去充值 / 兑换卡密',
  replyRateLimited: '请求过于频繁（临时限流，可以重试）：等一会儿再发，或点重新生成',
  completionServerBusyToast: '服务器繁忙，请稍后再试',
  /** 回答失败时的「服务器繁忙」（#324）：显式写明可重试，与终态错误的「不要重试」区分开 */
  replyServerBusy: '服务器繁忙，属于临时故障，回答没有完成，可以重试（点重新生成）',
  replyUnknownError: '回答没有完成，出现了未知错误，可以重新生成',
  /** 上下文超出模型上限（#122）：重试没用，给两条能走的路 */
  replyContextLimit:
    '这段对话已经超出模型的上下文上限，这次请求没能发出去。可以开一个新会话继续，或者删掉几条较早的消息后再试',
  replyStreamInterrupted:
    '连接中断，回答没有接收完整；已收到的内容已保留，属于临时故障，可以重试（点重新生成）',
  /** 空响应（#324）：上游 200 却什么内容都没给，换条连接通常就好 */
  replyEmptyStream: '上游这次没有返回任何内容（空响应）；属于临时故障，可以重试（点重新生成）',
  /** 内容安全拦截（#324）：原文重发一定还是被拦，所以明说不要重试 */
  replyContentFiltered:
    '这条内容被上游安全审核拦截了：改一下措辞或删掉敏感内容再发。原来的内容不要重试，重发同样会被拦',
  /**
   * 模型不存在 / 已下线（#324 / #339）：带上**实际发出的模型名**与上游给出的可用列表。
   * 内置渠道（官方）设置页没有模型行，所以文案要明说「升级到已修复版本」而不是让人去改设置。
   */
  replyModelInvalid:
    '当前模型「{model}」在上游不可用（模型名可能已下线）；上游可用模型：{models}。DeepSeek 官方渠道用的是内置模型，设置里没有这一行，升级到已修复版本即可；其它渠道请在设置里换一个模型再发，重试同一个请求不会有变化（不要重试）',
  /** 上游那句话里没有可解析的列表时（#339） */
  replyModelInvalidNoModels: '上游未提供列表',
  /** 回复里没记录模型名（导入的历史回复）时（#339） */
  replyModelUnknownName: '未记录',
  /** 其它被上游拒绝的请求（#347）：400 / 422 参数错误里上游**没说清字段**时用 */
  replyBadRequest:
    '请求参数有误（{status}）：重试不会有变化，请检查设置里的模型与接口配置（不要重试）',
  /**
   * 参数 / 字段不合法且上游**点出了字段名**（#347 / #353）：把字段直接写进文案，
   * 用户才知道该改哪一项，而不是被笼统地叫去「检查设置」。
   */
  replyParamInvalid:
    '请求参数有误（{status}）：上游指出字段「{field}」不合法，重试不会有变化（不要重试）',
  /**
   * 其余被上游拒绝的 4xx（#347）：403 / 404 / 405 / 409 / 415。
   * 文案不再猜原因（这类状态里既有权限、也有路径与方法），只说「上游拒绝了请求」，
   * 具体原因放在折叠区的上游原文里。
   */
  replyUpstreamRejected:
    '上游拒绝了这条请求（{status}）：重试不会有变化（不要重试）；展开下面的上游原文可以看到具体原因，或点「复制诊断信息」反馈给我们',
  /** 流内错误帧没有 HTTP 状态码时，文案里的状态占位（#347） */
  replyUpstreamStatusUnknown: '上游未给出状态码',
  /** 折叠区开关：默认收起，用户主动展开才看到上游原文（#347 / #353） */
  upstreamDetailToggle: '查看上游原文',
  /** 未识别但**有**状态码 / 上游 code（#324）：把可自证的信息摆出来，并按是否可重试分两档文案 */
  replyUnclassifiedRetryable: '回答没有完成：{detail}，属于临时故障，可以重试（点重新生成）',
  replyUnclassifiedFatal:
    '回答没有完成：{detail}，重试不会有变化（不要重试），请先检查设置，或用「复制诊断信息」反馈给我们',
  replyWaitingFirstToken: '正在等待响应',
  replyWaitingSlow: '服务响应较慢，仍在等待',
  replyWaitingStalled: '等待时间有些长，请稍后重试',
  /** 首字前的阶段名（#328）：和三档提示一起显示，秒数由 waitElapsed 注入，不写死 */
  waitStagePreparing: '正在准备请求',
  waitStageUploading: '正在上传附件',
  waitStageConnecting: '正在连接上游，等待响应',
  waitStageAwaitingFirstToken: '已连接，等待模型首字',
  waitStageThinking: '模型正在思考',
  waitElapsed: '已等待 {seconds}s',
  /** 自动重试进度：请求失败后不会静默卡住（#105） */
  chatRetrying: '正在第 {attempt} 次重试（共 {limit} 次）',
  replyRefused: '你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。',
  messageThinkDuration: '已思考（用时 {count} 秒）',
  messageThinkDurationPlural: '已思考（用时 {count} 秒）',
  messageThinkIncomplete: '思考未完成',
  deepSearchSearching: '正在搜索',
  groupTitleToolOpen: '正在浏览网页',
  messageThinking: '正在思考',
  historyImportLinkFailed: '导入没成功 (´；ω；`)：{message}',
  backupInvalidJson: '文件不是有效的 JSON',
  backupUnrecognized: '无法识别该文件，请选择 DeepSeek 导出的历史对话 ZIP 文件',
  backupNewerVersion: '文件版本过新，请升级后再导入',
  backupInvalidVersion: '文件版本无效，无法导入',
  backupIncomplete: '文件内容不完整，无法导入',
  backupInvalidBranches: '文件中的消息分支已损坏，无法导入',
  backupInvalidFiles: '文件中的附件数据已损坏，无法导入',
  backupManifestNotFirst: '导入包的第一个文件是「{found}」，不是必需的「{expected}」；请选择 DeepSeek 导出的原始 ZIP，不要解压后重新打包',
  backupEmptyArchive: 'ZIP 里没有任何文件，请选择 DeepSeek 导出的历史对话 ZIP 文件',
  backupArchiveDamaged: 'ZIP 结构损坏：读取第 {index} 个文件「{entry}」时校验失败，文件可能被截断或被其它工具重新打包',
  backupArchiveUnreadable: 'ZIP 结构损坏：读不到文件目录，文件可能被截断或被其它工具重新打包',
  backupEntryOutOfOrder: '第 {index} 个文件「{entry}」排在会话「{session}」之后，却不属于该会话的图片目录；会话索引还没读到，无法判断它属于哪个会话。请选择 DeepSeek 导出的原始 ZIP，不要解压后重排文件',
  backupEntryUnreferenced: '第 {index} 个文件「{entry}」既不是会话文件，也不属于任何已导入会话的图片目录；导入包可能被重排或改过名，请选择 DeepSeek 导出的原始 ZIP',
  settingsLocalePreference: '语言',
  settingsTtsVoice: '朗读音色',
  settingsTtsVoiceStella: '海星（女声）',
  settingsTtsVoiceTide: '暗潮（男声）',
  settingsLocation: '位置信息',
  settingsLocationProvince: '请选择省份/地区',
  settingsLocationCity: '请选择市',
  settingsLocationRegion: '请选择国家或地区',
  settingDialogAsideDataOptionLabel: '数据管理',
  avatarMenuSettingsDialogThemeItemLabel: '主题',
  settingsUiThemeClassicOption: '经典',
  settingsUiThemeLiquidGlassOption: '液态玻璃',
  avatarMenuSettingsDialogThemeSelectLightOption: '浅色',
  avatarMenuSettingsDialogThemeSelectDarkOption: '深色',
  avatarMenuSettingsDialogThemeSelectSystemOption: '跟随系统',
  // 设置改版（iOS 风格「分组列表 + 二级页」）：分组标题与一级行。**逐字照抄旧版**
  // `D:/all_project/wt-rel/src/i18n/zh.ts:288-298`，迁移时整块丢了，导致切 English 后
  // 设置页只剩中文（#90）。
  settingsGroupAccount: '账户',
  settingsGroupData: '数据',
  settingsGroupApp: '应用',
  settingsGroupAnnouncement: '公告',
  settingsGroupAbout: '关于',
  settingsRowAppearance: '外观',
  settingsRowGeneral: '通用',
  settingsRowVoice: '语音',
  settingsRowFont: '字体',
  settingsRowAnnouncement: '公告栏',
  settingsSocialLabel: '开发团队社媒',
  settingsRowHelpFeedback: '帮助与反馈',
  settingsSocialFreeNotice:
    '本软件的安装完全免费。如有人向你收取下载费用或安装费用，请通过这个渠道联系我们举报。',
  accountConsumeTitle: '账户与消费',
  apiKeyStart: '输入访问凭证开始使用',
  apiKeyVerifying: '正在验证...',
  confirm: '确定',
  apiKeyInvalid: '访问凭证无效，请检查后重试',
  apiKeyVerificationFailed: '校验失败：{message}',
  historyImport: '导入历史会话',
  historyImportDescription: '选择 DeepSeek 导出的 ZIP，再决定如何处理已有会话。',
  historyImportChooseZip: '选择 ZIP 文件',
  historyExportEmptySelection: '没有勾选任何会话，无法导出',
  // 侧栏「历史对话」那一行的标题（多选态底部操作条，设计稿 2026-11）。取自基准 92b87a24 的
  // `src/i18n/zh.ts:346`，值与措辞逐字照抄。
  historySiderTitle: '历史对话',
  // 侧栏搜索框（基准 `92b87a24` 的 `Sider.tsx:236-260` + `.searchRow` / `.searchInput` /
  // `.searchClear` / `.searchEmpty`，`Sider.module.css:107-190`）。三条 key 在基准 `src/i18n/zh.ts:348-350`
  // 本来就有，本仓缺；值与措辞逐字照抄基准。
  sessionSearchPlaceholder: '搜索会话标题...',
  sessionSearchClear: '清除搜索',
  sessionSearchEmpty: '没有找到匹配的会话',
  historyExportSelectedCount: '已选 {count} 条',
  historyExportSelectedEmpty: '请先勾选要导出的会话',
  historySelectModeEnter: '选择',
  historySelectAll: '全选',
  historyExportSelected: '导出选中',
  historyExportedSelectedCount: '已导出 {count} 条会话',
  historyImportedOne: '已导入 1 个会话',
  shareBrowserConfirm: '确认导入此分享',
  shareBrowserDescription: '是否将此 DeepSeek 分享导入本机？',
  shareProgressOpen: '正在打开官方分享链接…',
  shareProgressRead: '正在读取分享会话…',
  shareProgressValidate: '正在校验会话与导入内容…',
  shareProgressWrite: '正在保存会话…',
  shareAlreadyImported: '此分享已导入，未新增会话。',
  shareLoading: '正在导入…',
  shareInvalid: '请输入完整的 HTTPS 会话分享链接，路径应为 /share/分享编号。',
  shareUnofficial: '仅支持 chat.deepseek.com 的官方分享链接。',
  shareUnavailable: '分享不存在或已取消。',
  shareUnreadable: '无法读取分享内容，格式可能已变更。',
  shareFetchFailed: '未能读取分享，请检查网络或稍后重试。',
  shareRateLimited: '分享服务暂时限制了请求，请稍后重试。',
  shareBusy: '请等待当前回复或历史导入完成后再试。',
  shareSaveFailed: '会话保存失败，请检查本地存储后重试。',
  historyImportFromUrl: '从链接导入',
  historyImportUrlStart: '导入',
  historyImportUrlDescription:
    '粘贴 DeepSeek 导出的 ZIP 下载链接或官方会话分享链接，自动识别并导入。',
  historyImportUrlRestarted: '该链接不支持断点续传，已从头重新下载',
  historyImportUrlResumed: '已从上次中断的地方继续下载（已下载 {done}）',
  historyImportCancelled: '导入已取消',
  historyImportUrlWebHint: '网页版无法直接下载导出链接，请手动下载 ZIP 后上传。',
  historyExportFailed: '导出失败：{message}',
  historyExporting: '导出中…',
  historyExportEmptyNoSessions: '当前没有可导出的对话',
  exportAllLabel: '导出所有历史对话',
  historyExportDescription:
    '包含所有历史对话及本地图片原件；其他附件仅保留文件信息，不包含访问凭证。',
  exportAllDownload: '下载',
  isolatedRecoveryTitle: '当前处于临时恢复工作区',
  isolatedRecoveryDescription:
    '上次启动时旧版聊天记录未能一次性完成读取，原聊天记录仍保留在本机且未被删除。点击下方按钮可立即重试自动迁移（当前临时工作区中的新记录会自动合并）；若下方检测到旧版自动备份，也可先导出 ZIP 再通过「选择 ZIP 文件」导入恢复。',
  isolatedRecoveryRetryAction: '立即重试恢复原记录',
  legacyAutoBackupExportLabel: '导出旧版本机自动备份',
  legacyAutoBackupExportDescription:
    '检测到本机存有旧版自动备份包（最新一份 {size}）。可直接导出为标准 ZIP 文件保存，或通过上方「选择 ZIP 文件」导入恢复对话。',
  legacyAutoBackupExportAction: '导出旧版备份 ZIP',
  legacyAutoBackupExportBusy: '正在导出旧版自动备份…',
  legacyAutoBackupExportDoneShared:
    '已导出旧版自动备份：{fileName}。保存后可通过上方「选择 ZIP 文件」导入恢复。',
  legacyAutoBackupExportDoneCached:
    '旧版自动备份已导出到应用缓存：{fileName}（本机没有可用的分享面板）。',
  /**
   * 「历史消费」空态（#144 验收第 1 条）。
   *
   * 逐字取自基准 `src/i18n/zh.ts:1223-1224`（wt-rel @ 92b87a2）。这一页记的是**模型使用扣费**
   * （`/api/v1/usage`），不是购买订单 —— 两者不是一回事，所以标题/副文案都不许改口径。
   */
  accountConsumeHistoryEmpty: '暂无消费记录',
  accountConsumeHistoryEmptyHint: '使用模型后的扣费会显示在这里',
  /**
   * 「数据备份与恢复」六项（#144 验收第 2 条）。
   *
   * 逐字取自基准 `src/i18n/zh.ts:473-530`（wt-rel @ 92b87a2，`BackupField.tsx` 那一版）。
   * 只搬本次真正上屏的词条；基准里其余状态句（空间不足 / 恢复被拒 等）等端口补齐后再按基准补。
   */
  backupSectionTitle: '数据备份与恢复',
  backupAutoLabel: '自动备份',
  backupAutoDescription: '开启后，应用会自动保存一份备份；备份只保存在这台设备上',
  backupAutoCadence: '每 3 小时',
  backupLastLabel: '最近一次备份',
  backupLastNone: '还没有备份',
  backupStatusLabel: '当前状态',
  backupStatusIdle: '一切正常',
  backupStatusNever: '还没有备份过，建议现在备份一次',
  backupStatusRunningNoPercent: '正在备份…',
  backupStatusRestoringNoPercent: '正在恢复…',
  backupStatusReadFailed: '暂时读不到备份情况，请稍后再试',
  backupSpaceLabel: '备份占用空间',
  backupSpaceValue: '{size}（共 {count} 份）',
  backupSpaceNone: '还没有占用空间',
  backupNow: '立即备份',
  backupNowBusy: '备份中…',
  backupNowDone: '备份完成，已保存 {size}',
  backupRestore: '恢复备份',
  backupRestorePickTitle: '选择要恢复的备份',
  backupRestoreEmpty: '还没有可以恢复的备份',
  backupRestoreItemLine: '{time} · {size} · {count} 个对话',
  backupRestoreItemLineNoCount: '{time} · {size}',
  backupRestoreUnusable: '这份备份不完整，无法用于恢复',
  backupRestoreConfirmTitle: '恢复前请确认',
  backupRestoreConfirmReplace: '将用这份备份替换本机当前数据。',
  backupRestoreConfirmSafety: '恢复前会先为当前数据做一份安全备份，万一恢复失败可以回到现在的状态。',
  backupRestoreConfirmTime: '备份时间：{time}',
  backupRestoreConfirmSize: '备份大小：{size}',
  backupRestoreConfirmCount: '备份内容：{count} 个对话',
  backupRestoreConfirmIntegrity: '完整性检查：通过',
  backupRestoreConfirmAction: '确认恢复',
  backupRestoreDone: '已恢复完成',
  upload: '上传',
  uploadFileStatusFailed: '上传失败',
  /** 该渠道没有 Files API（#303）：入口禁用时的提示，以及上传路径走到这里时的失败原因 */
  uploadChannelUnsupported: '当前渠道不支持文件上传，附件入口已不可用',
  chatInputPlaceholderChat: '请输入消息',
  deactivatedThinkTooltip: '先思考后回答，解决推理问题',
  thinkingSwitch: '深度思考',
  deactivatedSearchTooltip: '按需搜索网页',
  search: '智能搜索',
  uploadMaxMBSize: '单个文件大小超过限制（{size}MB），请调整后重试',
  dragFileToUpload: '文件拖动到此处即可上传',
  dragFileDesc: '最多 {count} 个，每个 {size}MB',
  voiceInput: '语音输入',
  voiceInputTimer: '录音中 {seconds}s',
  voiceInputStop: '结束录音并转写',
  voiceInputCancel: '正在转写，点击取消',
  voiceInputRequiresHttps: '非 HTTPS 页面无法使用语音输入',
  /** #451：判据与出路一起说清 —— 「换一把」之外还有「按设备码取回本机那把」这条路（#357 之后仍然成立） */
  apiKeyInvalidRetry: '访问凭证无效，请重新填写；或在「内置渠道」里用「重置额度」按设备码取回本机凭证',
  /** 上游 401 之后的统一提示（#303 问题 3）：既要说明原因，也要说明下一步怎么修 */
  apiKeyRejected: '访问凭证无效或已过期，请重新登录或重新填写',
  insufficientBalance: '账户余额不足',
  rateLimited: '操作过于频繁，请稍后再试',
  ttsPlay: '朗读',
  ttsStop: '停止朗读',
  ttsUnavailable: '这条回答暂时无法朗读',
  ttsFailed: '朗读失败，请稍后再试',
  retry: '重试',
  settingsLocaleZhCN: '简体中文',
  settingsLocaleEnUS: 'English',

  // ---------- 服务配置（渠道 / API Key / 服务地址 / 模型） ----------
  settingsApiKeyLabel: '访问凭证',
  /**
   * 发送前本地拦截（#451 第 2 点）：凭证有、但格式明显不对 → 消息**没有发出去**。
   * 必须写明「没发出去」：否则用户只会以为是网络或上游问题，然后不停地重发同一条消息。
   */
  settingsApiKeyFormatBlocked:
    '当前填写的访问凭证格式不对（含空格、换行，或长度不像一份凭证），这条消息没有发出去。请清空后重新粘贴一份完整的凭证（去掉空格 / 换行），再发送。',
  /** 只是存着一条可疑的凭证（还没试过发送）：普通提示，不用红字吓人 */
  settingsBaseUrlLabel: '服务地址',
  settingsBaseUrlPlaceholder: '例如 https://your-gateway.example.com',
  settingsModelPlaceholder: '例如 deepseek-v4.1-flash',
  settingsBaseUrlRequired: '请先填写服务地址',
  settingsModelLabel: '模型',
  /**
   * 内置模型的只读行（#339）：官方渠道没有模型输入行，至少要让人看见当前用的是哪个。
   * 只读 + 不可编辑（setModel 拒写），所以提示只说「无需填写」，不说「去改」。
   */
  settingsBaseUrlInvalid: '服务地址必须以 http:// 或 https:// 开头，并且是合法地址',
  settingsModelInvalid: '模型不能为空',
  upstreamReturnedHtml:
    '上游返回的是网页而不是数据，通常是网关或代理出错（接口地址填错了也会这样）；重试同一个请求不会有变化（不要重试），展开下面的响应摘要可以看到返回的内容类型与前 200 字',

  // ---------- 聊天背景 ----------
  settingsChatBackground: '默认背景',
  settingsChatBackgroundDescription: '新会话默认使用；单独设置过的会话不受影响',
  settingsChatBackgroundUpload: '上传',
  settingsChatBackgroundClear: '清除',
  settingsChatBackgroundSaved: '已应用到聊天区域',
  settingsChatBackgroundCleared: '已清除，聊天区域恢复默认背景',
  settingsChatBackgroundFailed: '图片处理失败，请换一张 JPG/PNG 图片再试',
  settingsChatBackgroundClearConfirm: '确认清除当前聊天背景？',

  // ---------- 反馈与日志 ----------
  /**
   * 数据管理页导入 / 导出 / 反馈几颗按钮的置灰说明（#125：原为 `SettingsScreen.tsx` 里的
   * 硬编码中文 `DATA_ACTION_HINT` / 分享导入的 accessibilityHint，英文界面下漏翻）。
   */
  settingsDataActionUnavailable: '本版未接入该通道，暂不可用',
  /** 导入 / 导出进行中的按钮文案（原硬编码「处理中…」） */
  settingsDataBusy: '处理中…',
  feedbackSubmit: '提交',
  // ---------- 反馈草稿：取消不丢，重开回填（Issue #31） ----------
  // ---------- 内置渠道：设备码 / 额度 / 邀请 / 套餐 / 订单 / 卡密（Issue #21） ----------
  // 设备码
  // 领取
  // #261：同一设备指纹再次领取时服务端没发新额度。**绝不能**显示「领取成功」——
  // 额度可能是 0，说成功就是骗用户。这里只陈述事实，不承诺找回。
  // 额度
  // 邀请
  oursInviteTitle: '邀请',
  oursInviteAction: '绑定邀请码',
  oursInviteNeedsClaim: '先领取凭据，再显示你的邀请码',
  // #234：线上规则改成「只给邀请人发积分」，被邀请人填码只建立关系（reward_points: 0），
  // 所以成功文案不再报「获得 X 积分」；规则数值一律取服务端 invite_rules，前端不写死金额
  // 套餐
  oursPlansFailed: '套餐加载失败，请重试',
  // 购买入口（Issue #331）：套餐全线下架，直接打开联动小铺收款页
  oursPayTitle: '购买',
  oursPayAction: '前往购买',
  oursPayBusy: '正在获取收款页…',
  oursPayEmpty: '套餐列表已下架，点「前往购买」到联动小铺页面选购即可。',
  oursPayHint: '在 App 内打开联动小铺收款页；付款后由小铺直接发放卡密，关掉页面就回到这里。',
  // D-014：基准 `zh.ts:866` 的 Web 口径（新标签页 + 问回来自动查单）
  oursPayHintWeb: '将在新标签页打开联动小铺收款页；付款后切回本页，会自动查单并兑换卡密。',
  // 未登录点「前往购买」的**登录弹层**（基准 `zh.ts:871-873` 逐字照抄，真源是同名三键；
  // 基准出处 `components/consume/BuyTab.tsx:223-258`：标题 + 正文 + 「取消 / 去登录」两颗按钮）
  oursPayLoginTitle: '需要登录后才能购买',
  oursPayLoginBody: '购买 / 充值要先登录账号。登录后回到这里点「前往购买」，即可在新页面打开联动小铺收款页。',
  oursPayLoginAction: '去登录',
  // 兑换
  oursRedeemTitle: '卡密兑换',
  oursRedeemPlaceholder: '输入卡密',
  oursRedeemAction: '兑换',
  oursRedeemBusy: '兑换中…',
  // Key 校验
  // 安全
  oursRedeemFailed: '兑换失败：{kind}',
  // 邀请服务错误码
  // #234：A 邀请了 B，B 又填 A 的码 → 服务端 409 circular_invite
  // #421 邮箱账号（绑定 / 换机登录）错误码，逐条对应 Issue 里的表
  // #421 邮箱账号：入口与表单
  // #421 第 4 点 / 验收 D3：发送按钮逐秒倒计时（剩余秒数是服务端 resend_after / retry_after）
  // #421 第 3 点：登录冲突弹窗（device_has_account）。额度数字与「切换后暂时用不了」必须都在
  // 卡密 / 支付服务错误码
  oursErrCardMissing: '请输入卡密',
  errorScreenCopyDiagnostics: '复制诊断信息',
  // Issue #72：兑换迁本机池 / device 自愈 / 202 处理中 / 设备码备份提示
  // Issue #86：「我已经有 Key」——把已有 Key 绑到本机设备码（POST /bind）
  // Issue #90：重置 / 更换 Key（POST /rotate）；#357：云端改为「原地重置额度，不换 Key 字符串」
  // #357：四种「成功」说法，逐字对应 src/services/invite/rotate.ts 的 RotateSuccessMode
  // #451：Key 身份（绑定时间 / 最近一次确认可用时间）。两个时间都来自**本机记录**。
  // Issue #46：思考过程显示方式三档
  settingDialogThinkingDisplayLabel: '思考过程',
  settingDialogThinkingDisplayDescription: '深度思考开启后，思考内容在消息里怎么显示；切换后立即对已打开的会话生效。',
  settingDialogThinkingDisplayCollapsed: '折叠',
  settingDialogThinkingDisplayExpanded: '展开',
  settingDialogThinkingDisplayHidden: '不显示',
  // Issue #18：会话自动标题的 system prompt（zh 侧逐字沿用修复前的硬编码文案）
  autoTitlePromptIntro: '根据提供的用户消息，为这段 AI 对话生成一个简洁标题。',
  autoTitlePromptFormat: '只输出标题本身，一行纯文本，不要引号、前缀、解释、Markdown、XML 或控制字符，不允许输出代码。',
  autoTitlePromptLanguage: '使用消息的语言。',
  autoTitlePromptLength: '目标长度：约 8–14 个中文字符（或 3–5 个英文单词）。',
  autoTitlePromptFallback: '如果消息信息量太少，也要给一个简短的最佳猜测标题（如「打招呼」），不要解释。',
  oursPayRecordsCopyCard: '复制卡密',
  // Issue #45：请求统一超时的提示（与网络失败、4xx/5xx 分开说）
  requestTimeout: '请求超时（{seconds} 秒没有响应），请检查网络后重试',
  // Issue #106：移动端标题栏双击回到首条消息
  scrollToFirstMessage: '回到首条消息（双击标题）',
  scrollToFirstMessageHint: '双击回顶',
  // Issue #102：消息区阅读设置（字号 / 字重 / 行高），只作用于消息区
  settingDialogReadingGroupLabel: '只作用于消息区：聊天正文、思考内容和你自己发的消息；设置面板与输入框不跟着变。',
  settingDialogReadingFontSize: '字号',
  settingDialogReadingFontWeight: '字重',
  settingDialogReadingLineHeight: '行高',
  settingDialogReadingSizeXSmall: '特小',
  settingDialogReadingSizeSmall: '小',
  settingDialogReadingSizeStandard: '标准',
  settingDialogReadingSizeLarge: '大',
  settingDialogReadingSizeXLarge: '特大',
  settingDialogReadingSizeXXLarge: '超大',
  settingDialogReadingReset: '恢复默认',
  settingDialogReadingSample: '预览字体大小',
  settingDialogReadingSampleReply: '拖动或点击下方滑块，调整对话中的文字大小。',
  settingDialogReadingWeightRegular: '常规',
  settingDialogReadingWeightMedium: '中等',
  settingDialogReadingWeightBold: '粗体',
  settingDialogReadingLineCompact: '紧凑',
  settingDialogReadingLineStandard: '标准',
  settingDialogReadingLineRelaxed: '宽松',
  settingDialogEnterKeyMode: '回车键行为',
  settingDialogEnterKeyModeDescription: '回车发送换行、或只换行靠发送按钮，按你的习惯选；手机软键盘的回车键会跟着变。',
  settingDialogEnterKeyModeMobileDescription: '控制手机软键盘回车键的行为：默认仅换行、点发送按钮发送，也可切换为直接发送。',
  settingDialogEnterKeySend: '回车发送（Shift + 回车换行）',
  settingDialogEnterKeyModifierSend: 'Ctrl / ⌘ + 回车发送（回车换行）',
  settingDialogEnterKeyButtonOnly: '只换行（点发送按钮才发送）',
  settingDialogEnterKeyMobileNewline: '回车换行（点发送按钮发送）',
  settingDialogEnterKeyMobileSend: '回车直接发送',
  settingDialogAppUpdate: '应用更新',
  /** #125：更新页那句说明。旧版基准同 key 同文（`92b87a24:src/i18n/zh.ts:959`） */
  settingDialogAppUpdateWebHint: '网页版始终是最新版本，刷新页面即可加载更新。',
  settingDialogAppUpdateCheck: '检查更新',
  updateDialogLabelCurrent: '当前版本',
  // 应用更新能力三档（设置页按端口的 `capability()` 如实展示）。
  // A2-Settings：这三句原先是 `apps/mobile/src/presentation/settings/SettingsScreen.tsx` 里的中文字面量，
  // 英文界面会露中文。`{detail}` 是端口自报的细节（没有细节时用不带 `{detail}` 的那条）。
  settingsUpdateBlocked: '检查更新不可用：本机不支持或已被阻断，请到应用商店手动更新',
  settingsUpdateBlockedDetail: '检查更新不可用：{detail}',
  settingsUpdateDegraded: '更新服务仅部分可用：本版只能提示版本，不能代为安装',
  settingsUpdateDegradedDetail: '更新服务仅部分可用：{detail}',
  settingsUpdateNoEntry: '更新服务已就绪，但本页还没有可点的检查入口，可到应用商店手动更新',
  settingsUpdateNoEntryDetail: '更新服务已就绪，但本页还没有可点的检查入口：{detail}',
  // 检查结果弹窗（`SettingsUpdateDialogView` 自己不带文案：标题走 key、按钮走字符串）
  settingsUpdateResultAvailable: '发现新版本',
  settingsUpdateResultLatest: '已是最新版本',
  settingsUpdateResultFailed: '检查更新失败',
  settingsUpdateInstall: '下载并安装',
  settingsUpdateRetry: '重新检查',
  // Issue #49：导入容错——坏消息截断、坏会话跳过，界面要能说清「丢了哪几条、为什么」
  // #314：归档里的 reason 来自别的版本 / 第三方构造，认不出来时给一句人话，不再把裸字符串当 key 查表
  // 抖音号展示项（用户直接指定的改动）：值可点、可复制
  settingDouyinCopyAria: '复制抖音号',
  settingDouyinCopied: '抖音号已复制',
  backupEntryDuplicated: '导入包里「{entry}」这条路径重复出现了两次，无法判断该用哪一条；请选择 DeepSeek 导出的原始 ZIP，不要解压后重新打包',
  // 「我的购买」页（Issue #158）：入口、筛选、分页、卡片动作与错误文案
  oursPurchasesRetry: '重试',
  oursPurchasesRefresh: '刷新',
  // 兜底页出口文案（issue #180 / #104）。与 src/index.html 内联的 COPY 表逐字一致，
  // tests/unit/compat-guard-diagnostics.test.mjs 会比对两侧 —— 改文案必须两边同时改。
  //
  // 注意（issue #413）：兜底页在业务包挂掉之后才出现，守卫只能把文案内联在 HTML 里，
  // 运行时永远读不到这张表。所以**只登记存量 key**，#104 新增的那批（低内核主文案 / 五项
  // 环境信息 / 复制与截断提示，共 17 个）在 i18n 里就是「定义未引用」的死 key（check-i18n R4），
  // 已从 zh/en 删除，逐字参照副本挪到 tests/fixtures/compat-boot/compat-boot-copy.mjs。
  // 新加兜底页文案请改 src/index.html 的 COPY 表 + 那个 fixture，**不要**往这里加。
  compatBootTitle: '页面启动失败',
  compatBootLead: '这个页面需要更新版本的 Android System WebView（或浏览器）才能正常打开。',
  compatBootMissing: '缺少的运行环境能力：{apis}',
  compatBootRuntimeError: '页面脚本在启动时出错，没能启动。',
  compatBootTimeout: '页面脚本 12 秒内没有启动（内核过旧或资源加载失败）。',
  compatBootHowTo: '更新方法：在应用商店里搜索「Android System WebView」并更新，然后重新打开本应用。',
  compatBootFooter: '若更新后仍然失败，请反馈上面的内核版本与本页截图。',
  // 导入失败的「不可达」档（issue #18）：有网、但连不上导入服务（DNS 解析不到 / 路由不可达 / 切网瞬间断链）。
  // 不能复用 historyImportUrlOffline 的「网络已断开」—— 用户网络明明是通的，那句只会把人往错方向带。
  // 支付记录：订单 / 卡密全程时间线（issue #189）。只在追加位置新增，不改上面的既有文案。
  // 卡密溯源（#325）：入口在卡密块上，弹层只查「自己的卡」
  // ---------------------------------------------------------------------------
  // 重构词条骨架（#487 铺路）：登录注册 / 账户与消费 / 卡密兑换 / 邀请 / 邮箱绑定
  // 只新增、不改上面的既有文案；语义依据 #482（支付与消费拆分）与 #484（sub2api 客户端约束）。
  // 这批 key 在 UI 线落地前没有被引用是预期的，已登记到 scripts/check-i18n.mjs 的 ORPHAN_BASELINE。
  // ---------------------------------------------------------------------------

  // 登录注册（sub2api /api/v1/auth）
  /** #125：设置「账户与消费」页的行标题 / 分组名。旧版基准同 key 同文（`92b87a24:src/i18n/zh.ts`） */
  accountConsumeGroupSource: '模型来源',
  /** #161 内置服务行内领取（基准 `92b87a24:src/i18n/zh.ts:1211-1218` / `:652` 原文） */
  settingsSourceStatusClaiming: '领取中…',
  settingsSourceRetry: '重试',
  settingsSourceClaimNeedLogin: '内置服务的凭证需要登录后领取，请先登录或注册。',
  settingsSourceClaimNeedLoginAction: '去登录',
  settingsManagedKeyClaimFailed: '领取失败：{message}',
  accountConsumeWallet: '我的钱包',
  accountConsumeModelPricing: '模型价格表',
  modelPricingPerCallBadge: '按次计费',
  modelPricingInputHeader: '输入 / 1M',
  modelPricingOutputHeader: '输出 / 1M',
  modelPricingOfficialLabel: '官方',
  modelPricingCurrentLabel: '现价',
  modelPricingPerCallPriceTemplate: '{price}/次',
  modelPricingUnitFootnote: '计费单位：人民币（¥）/ 百万 Tokens，按次计费模型按单次对话计费',
  modelPricingLoading: '正在加载实时模型价格…',
  modelPricingEmpty: '暂无可展示的模型价格',
  modelPricingLoadFailed: '模型价格加载失败：{detail}',
  modelPricingUnconfigured: '未配置模型价格接口地址',
  modelPricingRetry: '重新加载',
  /** #170：账户与消费 / 账号页按基准 `AccountConsumePage.tsx` 的同名键补齐（值取基准原文） */
  accountConsumeTabAccount: '账号',
  accountConsumeAccountId: '账号 ID',
  accountConsumeBindEmail: '绑定邮箱',
  accountConsumeLoginMethodEmail: '邮箱登录',
  accountConsumeSignedOutCta: '登录 / 注册',
  accountConsumeSourceBuiltin: '内置服务',
  accountConsumeSourceThird: '第三方服务',
  accountConsumeSourceOfficial: 'DeepSeek 官方服务',
  accountConsumeSourceAnthropic: 'Anthropic 兼容服务',
  accountConsumeSourceKeyInvalid: 'API Key 无效，请检查后重试',
  accountConsumeSourcePickHint: '选择来源后按「保存」，立即生效',
  accountConsumeLoginMethod: '登录方式',
  /** #125：账户页里两条只有移动端才有的行（基准无对应 key，按同句式取词） */
  profileAccountId: '账户 ID',
  sub2authPassword: '密码',
  sub2authConfirmPassword: '确认密码',
  sub2authLogin: '登录',
  sub2authRegister: '注册',
  sub2authForgotPassword: '忘记密码',
  sub2authSendCode: '发送验证码',
  /** 倒计时占位：{seconds} 由调用方按服务端冷却时间注入，不在代码里写死秒数 */
  sub2authCodeSent: '验证码已发送，{seconds}s 后可重新发送',
  sub2authCodeInvalid: '验证码错误',
  sub2authEmailInvalid: '邮箱格式错误',
  sub2authCredentialInvalid: '账号或密码错误',
  sub2authLoginFailed: '登录失败，请重试',
  sub2authNetworkError: '网络错误，请检查网络后重试',
  sub2authLogout: '退出登录',
  sub2authSwitchAccount: '切换账号',
  sub2authRegisterSuccess: '注册成功',
  sub2authTwoFactorHint: '这个账号已开启两步验证，请输入验证器里的 6 位验证码',

  // 账户与消费（金额按美元展示，后端给什么显示什么，不在客户端换算）
  consumeBalance: '${amount}',
  consumeBalanceApprox: '约合 {amount}',
  consumeUsage: '用量',
  consumeUsageToday: '今日用量',
  consumeUsageMonth: '本月用量',
  consumeCreateKey: '创建凭证',
  consumeKeyList: '凭证列表',
  consumeKeyName: '凭证名称',
  consumeKeyExpiresAt: '过期时间',
  consumeKeyStatus: '状态',
  consumeKeyStatusActive: '启用',
  consumeKeyStatusInactive: '停用',
  consumeCopyKey: '复制凭证',
  consumeKeyCopied: '凭证已复制',
  consumeDeleteKey: '删除凭证',
  consumeDeleteConfirm: '删除后不可恢复，确认删除这个凭证吗？',
  // 钱包面板共用：页签名、历史列表文案、「加载中」（迁移时漏搬的既有 key，
  // 基准 `92b87a24:src/i18n/zh.ts:1223-1225` / `:1404`；引用方见 `apps/mobile/src/presentation/wallet/**`）
  accountConsumeHistoryMore: '加载更多',
  consumeLoadingMore: '正在加载…',
  /** #R3 漏报修补：`props.t('consumeNeedLogin')` 在 4 个钱包面板里被引用，
   *  key 在迁移时丢了（基准 92b87a24:src/i18n/zh.ts:1423 有），按基准原文案补回 */
  consumeNeedLogin: '登录状态已失效，请重新登录',

  // 卡密兑换（沿用「兑换卡密」措辞，见 #482 第三节）
  consumeRedeemTitle: '兑换卡密',
  consumeRedeemPlaceholder: '请输入卡密',
  /** 兑换超时后查历史补偿时用：不要让用户以为可以重复提交 */
  consumeRedeemConfirming: '正在确认兑换结果，请不要重复提交',
  consumeRedeemSuccess: '兑换成功',
  consumeRedeemCodeUsed: '卡密已使用',
  consumeRedeemCodeInvalid: '卡密无效',

  // 卡密页「加载失败」那一块的上屏文案（#144 差异 c）。逐字取自基准 `src/i18n/zh.ts:1341-1346`
  // 的 `consumeErr*` 段：基准这一屏的错误态**只认 `error.i18nKey`**，服务端英文原句绝不上屏
  // （基准 `#484 §4 第 4 条`）。限流那句基准带 `{seconds}`（来自 `Retry-After`），
  // 移动端账本错误体里没有这个数，所以限流落到 `consumeErrUnknown`，不把占位符显示给用户。
  consumeErrInvalidResponse: '服务返回的数据读不懂，请稍后重试；反复出现请反馈给我们',

  // 邀请（sub2api aff；邀请关系只能在注册时一次填定）
  inviteTitle: '我的邀请',
  inviteCode: '邀请码',
  inviteCopyCode: '复制邀请码',
  inviteCount: '已邀请人数',
  inviteRebateBalance: '返利余额',
  inviteFull: '邀请名额已满，暂时不能再邀请新用户',
  inviteRebateFrozen: '其中 {amount} 冻结中',
  inviteTransfer: '划转到余额',
  inviteTransferring: '划转中…',
  inviteTransferDone: '已划转到余额',
  inviteTransferFailed: '划转失败，请稍后重试',
  inviteCodeInvalid: '邀请码无效',
  inviteDisabled: '邀请功能未开放',

  // 登录后填写邀请人（#183，词条与基准 92b87a24 同名同文）
  inviteBindLabel: '邀请人的邀请码',
  inviteBindPlaceholder: '输入邀请码',
  inviteBindSubmit: '提交',
  inviteBindSubmitting: '提交中…',
  inviteBindHint: '填写邀请你的人的邀请码。只能绑定一次，绑定后不能修改',
  inviteBindDone: '已绑定邀请人',
  inviteBindDoneHint: '邀请关系已建立，不能修改',
  inviteBindErrFormat: '邀请码应为 4–32 位字母、数字、下划线或连字符',
  inviteBindErrInvalid: '邀请码无效，请检查后重试（也不能填自己的邀请码）',
  inviteBindErrFull: '这位邀请人的邀请名额已满，请换一个邀请码',
  inviteBindErrDisabled: '邀请功能暂未开放',
  inviteBindErrUnauthorized: '登录已失效，请重新登录后再试',
  inviteBindErrRateLimited: '操作太频繁，请稍后再试',
  inviteBindErrFailed: '绑定失败，请稍后重试',

  // 邮箱绑定（sub2api account-bindings）
  emailBindCodeSent: '验证码已发送',
  emailBindSuccess: '绑定成功',
  emailBindUnbindSuccess: '解绑成功',
  emailBindFailed: '绑定失败，请稍后重试',

  // 本机快照恢复（W6-B 入口的收口）：界面文案全部进词表，与项目既有 UI 同一口径。
  // 失败文案由 `components/settings/restoreEntry.ts` 直接产出 key（同 `BackupError` 带 `key` 的做法），
  // `detail` 只作为占位符参数带原始错误原文，不再把自由文本塞进只认 key 的位置。
  // 归档口令输入（W6-B `ArchivePassphraseField` 的调用点）：组件本身不含文案，标签/提示由调用方经 t() 注入。
  ...w14_02Zh,
  ...w14_03Zh,
  ...w14_04Zh,
  ...w14_05Zh,
  ...w17_lane5Zh,
  ...w17_lane4Zh,
  ...w17Lane6Zh,
  ...consumeContractZh,
  ...mobileChatCopyZh,
  ...wave2UnifyZh,
} as const
