/** 第二波跨包收口词典片段：统一钱包补充文案、两步透明反馈弹层与救援页入口双语文案。 */
export const wave2UnifyZh = {
  // walletCopy 收口
  'wallet.payReturnChecking': '正在核验支付结果…（第 {attempt}/{max} 次）',
  'wallet.payReturnStillPending': '支付结果仍在确认中，可稍后下拉/点击刷新或提交问题反馈',
  'wallet.payReturnConfirmed': '支付结果已确认，余额与订单已刷新',
  'wallet.payReturnFailed': '该笔支付未成功，如已扣款请刷新或提交问题反馈',
  'wallet.copyDiagnostic': '复制诊断码',
  'wallet.reportProblem': '反馈问题',
  'wallet.refresh': '刷新',
  'wallet.balanceNeedsLogin': '余额需要登录后才能读取：去「设置 › 账户与消费 › 账号」登录，再回来刷新',
  'wallet.balanceUnwired': '余额服务未接通（装配层没有账本服务），这一横杠不代表余额为 0',

  // rescue + feedback 收口
  'rescue.feedbackOpen': '反馈问题或复制诊断信息',
  'feedback.stepPreviewTitle': '第一步：确认将上传的脱敏诊断摘要',
  'feedback.stepComposeTitle': '第二步：补充说明并提交',
  'feedback.stepSubmittedTitle': '反馈已提交',
  'feedback.privacyNotice': '仅包含脱敏后的技术诊断摘要，不含任何聊天正文、API Key 或账号密码。',
  'feedback.unwiredNotice': '当前未接通在线反馈提交通道，不会假装提交成功。请复制下方完整诊断包发送给我们。',
  'feedback.collectingSummary': '正在采集脱敏运行摘要…',
  'feedback.attachedFields': '已附加脱敏运行字段：{fields}',
  'feedback.none': '无',
  'feedback.nextStep': '下一步：补充说明并提交',
  'feedback.copyBundle': '复制完整诊断包',
  'feedback.noteLabel': '补充说明（可选，最多 500 字）',
  'feedback.notePlaceholder': '请描述遇到的问题或复现步骤（请勿填写密码、卡密或 API Key）',
  'feedback.prevStep': '返回查看摘要',
  'feedback.submitting': '正在提交…',
  'feedback.submitButton': '提交反馈',
  'feedback.submitFailed': '提交失败：{detail}',
  'feedback.submitFailedFallback': '服务端未确认收到，请重试或复制诊断包。',
  'feedback.receiptLine': '已收到你的反馈，服务端回执单号：{id}',
  'feedback.copySuccess': '已复制完整脱敏诊断包到剪贴板。',
  'feedback.copyFailed': '复制失败，请手动展开查看或重试。',

  // 聊天模型极简反馈收口
  'chat.modelFeedback.actionLabel': '反馈本条回复问题',
  'chat.modelFeedback.titleReply': '反馈本条回复问题',
  'chat.modelFeedback.titleGeneral': '反馈模型问题',
  'chat.modelFeedback.privacyBadge': '纯本机生成 · 不含聊天正文',
  'chat.modelFeedback.reassurance':
    '将在手机本地生成一份运行状态文件（.txt），发给客服即可快速排查卡顿、中断或回答异常。文件不会自动上传，且绝不包含你的聊天内容、API 密钥或账号密码。',
  'chat.modelFeedback.sendFile': '发送诊断文件 (.txt)',
  'chat.modelFeedback.sendingFile': '正在生成诊断文件…',
  'chat.modelFeedback.copyText': '复制诊断信息',
  'chat.modelFeedback.copySuccess': '已复制脱敏诊断信息到剪贴板',
  'chat.modelFeedback.copyFailed': '复制失败，请稍后重试',
  'chat.modelFeedback.exportDownloaded': '已生成并下载诊断文件 (.txt)',
  'chat.modelFeedback.exportShared': '已调起系统分享诊断文件',
  'chat.modelFeedback.exportCanceled': '已取消分享，你仍可重新发送或复制诊断信息',
  'chat.modelFeedback.exportUnavailable': '当前环境不支持导出或分享文件，请点击「复制诊断信息」',
  'chat.modelFeedback.exportFailed': '生成诊断文件失败：{detail}',
  'chat.modelFeedback.metaModel': '模型 {model}',
  'chat.modelFeedback.metaRequestId': '请求 {id}',
} as const

export const wave2UnifyEn = {
  // walletCopy 收口
  'wallet.payReturnChecking': 'Checking payment status… ({attempt}/{max})',
  'wallet.payReturnStillPending':
    'Payment confirmation is still pending. Pull or tap refresh later, or submit feedback.',
  'wallet.payReturnConfirmed': 'Payment status confirmed; balance and orders updated',
  'wallet.payReturnFailed': 'Payment did not succeed. Refresh or submit feedback if charged.',
  'wallet.copyDiagnostic': 'Copy diagnostic ID',
  'wallet.reportProblem': 'Report issue',
  'wallet.refresh': 'Refresh',
  'wallet.balanceNeedsLogin':
    'Sign in to read your balance: go to Settings › Account & billing › Account, sign in, then refresh here',
  'wallet.balanceUnwired':
    'Balance service is not connected (the assembly layer provides no ledger service). This dash does not mean the balance is 0',

  // rescue + feedback 收口
  'rescue.feedbackOpen': 'Report issue or copy diagnostics',
  'feedback.stepPreviewTitle': 'Step 1: Review sanitized diagnostic summary',
  'feedback.stepComposeTitle': 'Step 2: Add note and submit',
  'feedback.stepSubmittedTitle': 'Feedback submitted',
  'feedback.privacyNotice':
    'Contains only sanitized technical diagnostics — never chat messages, API keys, or passwords.',
  'feedback.unwiredNotice':
    'Online feedback submission is unavailable here; copy the sanitized diagnostic bundle below and send it to us manually.',
  'feedback.collectingSummary': 'Collecting sanitized runtime summary…',
  'feedback.attachedFields': 'Attached sanitized runtime fields: {fields}',
  'feedback.none': 'none',
  'feedback.nextStep': 'Next: Add note & submit',
  'feedback.copyBundle': 'Copy diagnostic bundle',
  'feedback.noteLabel': 'Additional note (optional, up to 500 chars)',
  'feedback.notePlaceholder': 'Describe what happened or steps to reproduce (never include passwords, cards, or API keys)',
  'feedback.prevStep': 'Back to summary',
  'feedback.submitting': 'Submitting…',
  'feedback.submitButton': 'Submit feedback',
  'feedback.submitFailed': 'Submission failed: {detail}',
  'feedback.submitFailedFallback': 'No confirmation from server. Please retry or copy the diagnostic bundle.',
  'feedback.receiptLine': 'Feedback received. Ticket ID: {id}',
  'feedback.copySuccess': 'Copied sanitized diagnostic bundle to clipboard.',
  'feedback.copyFailed': 'Copy failed. Please expand and inspect manually or retry.',

  // Chat model minimal feedback
  'chat.modelFeedback.actionLabel': 'Report issue with this reply',
  'chat.modelFeedback.titleReply': 'Report Reply Issue',
  'chat.modelFeedback.titleGeneral': 'Report Model Issue',
  'chat.modelFeedback.privacyBadge': 'Generated locally · No chat text',
  'chat.modelFeedback.reassurance':
    'Generates a local status file (.txt) on your device so support can trace stalls, interruptions, or reply errors. Files are never uploaded automatically and never contain your chat content, API keys, or account passwords.',
  'chat.modelFeedback.sendFile': 'Send Diagnostic File (.txt)',
  'chat.modelFeedback.sendingFile': 'Generating diagnostic file…',
  'chat.modelFeedback.copyText': 'Copy Diagnostic Info',
  'chat.modelFeedback.copySuccess': 'Sanitized diagnostic info copied to clipboard',
  'chat.modelFeedback.copyFailed': 'Copy failed, please retry',
  'chat.modelFeedback.exportDownloaded': 'Diagnostic file (.txt) downloaded',
  'chat.modelFeedback.exportShared': 'Opened share sheet for diagnostic file',
  'chat.modelFeedback.exportCanceled': 'Share canceled. You can retry or copy the diagnostic info.',
  'chat.modelFeedback.exportUnavailable': 'File sharing is unavailable here. Please use Copy Diagnostic Info.',
  'chat.modelFeedback.exportFailed': 'Could not create diagnostic file: {detail}',
  'chat.modelFeedback.metaModel': 'Model {model}',
  'chat.modelFeedback.metaRequestId': 'Req {id}',
} satisfies Record<keyof typeof wave2UnifyZh, string>
