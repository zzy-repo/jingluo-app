#!/usr/bin/env node
/**
 * drill-upgrade-fixtures.mjs —— 「vc50 直接覆盖升级」验收用的**固定数据集**（真值源，不碰设备）。
 *
 * ## 它为什么单独存在
 * `scripts/drill-android-upgrade.mjs` 只回答「设备上现在有什么」，它不该顺手编造「应该有什么」。
 * 而一次验收要可重复，就必须有人把「期望值」写死成**能复算的常量**：
 *   · 消息原文是固定字符串（不是「随便发一条」）——
 *     只有固定原文才能用 `content = ?` 逐字比对，也才能算「出现次数」；
 *   · 附件 sha256 是从**固定字节**现算出来的真值（{@link computeAttachmentSha256}，
 *     模块加载时算一遍，测试再算一遍并与写死的常量比对；漂移即失败）——
 *     写 `abc123…` 这种人肉占位等于把判据变成装饰；
 *   · 备份时间不写死墙钟（写死就是编造），写死的是**先后关系**：
 *     自动备份的 `mtimeMs` 必须早于「备份之后新增」那条消息的 `created_at`。
 *
 * ## 这套数据要区分的两件事（整个验收的核心）
 *   「完整迁移」= 旧库里的全部数据（含**最后一次备份之后新增**的那条消息与那个附件）都进了主库；
 *   「备份恢复」= 只把旧版原生自动备份（`files/backups`，备份时点更早）恢复回来了。
 *   两者在「备份时点之前的数据」上**完全一样**，唯一能区分它们的证据就是
 *   {@link MESSAGE_POST_BACKUP} 与 {@link ATTACHMENT_SHA256} 这两件**晚于备份**的数据还在不在。
 *   所以判据 `DB-7` 盯的正是它们；只盯会话数 / 只看备份前的消息，必然把「只恢复了备份」判成通过。
 *
 * ## 确定的旧版事实（来自发布源码核对，2026-12；用于设计数据，不是猜测）
 *   · 目标旧包 Android 2.0.2 / versionCode **50**，发布提交 `6ec8d8ed`，Capacitor Android 8.6.2；
 *   · 旧库 `chat-demo` / DB_VERSION 15，store 见 {@link LEGACY_TARGET}；
 *   · 附件原件内容寻址命名 `attachment-<sha256>`，存 `files` store；
 *   · 旧版原生自动备份落在 `getFilesDir()/backups`，`.zip` + 清单、原子写 `.part`、
 *     返回 `sha256` 与 `mtimeMs`；默认开启，最小间隔 24 小时。
 *
 * ## 边界
 *   · 本文件**不碰 adb、不碰 APK、不碰设备**：只有常量、纯函数、以及把附件字节写到本地目录的能力
 *     （写出来是为了让「人工上传的那个文件」和「判据里的 sha256」是同一份字节）。
 *   · 不写死 origin / 主机 / IP：旧壳 origin 是配置项（键 {@link LEGACY_TARGET.originConfigKey}），
 *     由 `--expect-origin` 或配置文件提供，本文件只保存**键名**与推导规则。
 *
 * ## 用法
 *   node scripts/drill-upgrade-fixtures.mjs self-check                 # 重算 sha256，与写死的常量比对
 *   node scripts/drill-upgrade-fixtures.mjs table                     # 打印全部 fixture 的预期值表
 *   node scripts/drill-upgrade-fixtures.mjs seed --fixture vc50-post-backup   # 打印人工播种步骤
 *   node scripts/drill-upgrade-fixtures.mjs write --fixture vc50-post-backup --out <dir>
 *                                                                    # 把附件文件按**固定字节**写到本地
 *
 * 退出码：0 一致 / 1 常量漂移（有人改了字节却没更新 sha256）或用法错误。
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const EXIT = Object.freeze({ OK: 0, DRIFT: 1 })

// ───────────────────────────── 旧版的确定事实（数据设计的输入） ─────────────────────────────

/** 「epoch」：数据相对**旧版自动备份时点**的先后。这是本验收里唯一有区分力的维度。 */
export const EPOCH = Object.freeze({
  /** 备份落盘之前就存在的数据 —— 只恢复旧备份也会在。 */
  PRE_BACKUP: 'pre-backup',
  /** 备份落盘之后才新增的数据 —— **只恢复旧备份时必然缺失**，判据 DB-7 盯它。 */
  POST_BACKUP: 'post-backup',
})

export const LEGACY_TARGET = Object.freeze({
  versionCode: 50,
  versionName: '2.0.2',
  releaseCommit: '6ec8d8ed',
  capacitorAndroid: '8.6.2',
  /** 旧库名与 schema 版本（IDB）。 */
  legacyDbName: 'chat-demo',
  legacyDbVersion: 15,
  /** v12 就有的 6 个 store：少一个就说明没读完。 */
  storesRequired: Object.freeze(['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'appAssets']),
  /** v13–v15 追加的 3 个 store：老设备本来就没有，缺失不是错误。 */
  storesOptional: Object.freeze(['attachments', 'attachmentTexts', 'sessionMemory']),
  /** 附件原件的逻辑命名（内容寻址）。 */
  attachmentLogicalPrefix: 'attachment-',
  /** 旧版原生自动备份：目录 + 清单后缀 + 原子写临时后缀。 */
  backupDir: 'files/backups',
  backupManifestSuffix: '.manifest.json',
  backupPartSuffix: '.part',
  /**
   * 旧壳 WebView origin 的**配置键名**（不是值）。
   * 值必须由 `--expect-origin` / 环境变量 / 配置文件提供 —— 脚本与数据里都不出现具体地址，
   * 仓库的 `check:endpoints` / `check:ip` 门禁就是这么要求的，而且换个 origin 不该改代码。
   */
  originConfigKey: 'legacyWebviewOrigin',
  /** 旧壳 origin 的 IndexedDB 目录 token 形状（`<scheme>_<host>_<port>`，端口缺省记 0）。 */
  originTokenShape: '<scheme>_<host>_<port|0>',
})

// ───────────────────────────── 固定数据（判据的真值） ─────────────────────────────

/** S1：备份之后那次新增发生在这里（也是唯一承载 DB-7 的会话）。 */
export const SESSION_S1_TITLE = 'F 线验收 · 备份后新增（vc50）'
/** S1-B：从 S1 分支出来的会话 —— 分支列（`branch_of_session_id`）必须指向 S1，否则 DB-4 失败。 */
export const SESSION_S1B_TITLE = 'F 线验收 · 备份后新增（vc50）· 分支B'
/** S2：对照组。只用来把「会话数」钉成 3，防止「多导了一份」被当成正常。 */
export const SESSION_S2_TITLE = 'F 线验收 · 对照会话（vc50）'

/** 备份**之前**就存在的消息（只恢复旧备份也应当在）。 */
export const MESSAGE_PRE_BACKUP = 'F 线验收｜备份之前已有｜vc50 直升｜msg-0b2d4e60'

/**
 * 备份**之后**才新增的消息 —— 本验收的唯一硬区分点。
 *
 * 这条原文是固定的：`DB-3 / DB-7` 都按 `content = ?` 逐字比对（不是 LIKE、不是包含），
 * 因此「条数对但正文被改写」也必须失败。
 */
export const MESSAGE_POST_BACKUP = 'F 线验收｜备份之后新增｜vc50 直升｜msg-7f3c1a9e'

/**
 * 备份之后上传的附件：正文逐行固定，UTF-8、LF 换行、末尾一个换行。
 *
 * 选**纯文本**而不是图片是刻意的：图片管线可能重新编码/转码，那样「原件 sha256」就不再是
 * 固定值，判据会变成「看运气」。文本附件按内容寻址存储，字节原样，sha256 才是可复算的真值。
 */
export const ATTACHMENT_FILE_NAME = 'vc50-post-backup-attachment.txt'
export const ATTACHMENT_MIME = 'text/plain'
export const ATTACHMENT_TEXT_LINES = Object.freeze([
  '# F 线覆盖升级验收 · 附件（vc50，备份之后新增）',
  '',
  'fixture: vc50-post-backup-v1',
  'epoch: post-backup',
  'session: S1',
  `bound-message: ${MESSAGE_POST_BACKUP}`,
  '',
  '这个文件在旧版（2.0.2 / versionCode 50）里「自动备份落盘之后」才被加入 S1。',
  '候选版覆盖安装后，这个附件的 sha256 必须与固定值一致；',
  '不一致（或附件不在）= 只恢复到了旧备份，不是完整迁移。',
  '',
  '正文固定，不要编辑：编辑会导致 sha256 变化，判据失败是预期行为。',
])

/** 附件的**固定字节**（唯一来源；写文件、算 sha256、判据比对都走它）。 */
export const attachmentBytes = () => Buffer.from(`${ATTACHMENT_TEXT_LINES.join('\n')}\n`, 'utf8')

/** 现算 sha256。任何「期望值」都必须来自它，不许人肉填。 */
export const computeAttachmentSha256 = () => createHash('sha256').update(attachmentBytes()).digest('hex')

/** 真值（2026-12 由 {@link computeAttachmentSha256} 实算写入；`self-check` 与单测各复算一次）。 */
export const ATTACHMENT_SHA256 = 'f9029553c4cc9fd49100617811a851a81835a3f2e697b17a662f084e8476457a'
export const ATTACHMENT_BYTE_LENGTH = 560

/** 旧版内容寻址下的逻辑 id（`files` store 里的 `attachment-<sha256>`）—— 与真值同源，附带给核对用。 */
export const ATTACHMENT_LOGICAL_ID = `${LEGACY_TARGET.attachmentLogicalPrefix}${ATTACHMENT_SHA256}`

// ───────────────────────────── 其它两套数据（用例 2 / 用例 3） ─────────────────────────────

/** 用例 2：旧版写 A、2.0.3 写 B —— A/B 都必须还在，且重启不许把任一条再导一次。 */
export const MESSAGE_A_FROM_OLD = 'F 线验收｜旧版写的｜write-A｜msg-a14c02d7'
export const MESSAGE_B_FROM_203 = 'F 线验收｜2.0.3 写的｜write-B｜msg-b58e93f1'
export const SESSION_A_TITLE = 'F 线验收 · 旧版写的 A'
export const SESSION_B_TITLE = 'F 线验收 · 2.0.3 写的 B'

/**
 * 用例 3：同 id 冲突。
 *
 * 旧库与主库里都存在同一个会话 id、但内容不同 —— 迁移必须**保留两份**（内容不同就是两条不同的
 * 会话），不许按 id 覆盖、也不许悄悄丢掉其中一份。这不是臆想的边界：本仓库的消息表主键注释里
 * 就写着「合同 fixture 就是三个会话共用 id `u`」，跨会话重名是常态。
 */
export const CONFLICT_SESSION_ID = 's-dup-01'
export const CONFLICT_SESSION_TITLE = 'F 线验收 · 同 id 冲突会话'
export const CONFLICT_MESSAGE_FROM_LEGACY = 'F 线验收｜同 id 冲突｜旧库那一份｜msg-c0ffee11'
export const CONFLICT_MESSAGE_FROM_MAIN = 'F 线验收｜同 id 冲突｜主库那一份｜msg-c0ffee22'

// ───────────────────────────── fixture 集（给脚本与文档共用） ─────────────────────────────

/**
 * 每个 fixture = 一份「期望值 + 人工播种步骤」。
 *
 * `expectations` 的形状就是判据引擎的输入（见 `drill-android-upgrade.mjs` 的 `evaluate`）：
 *   `sessions / messages / attachments` 走 DB-2 / DB-3 / DB-5；
 *   `postBackup` 走 DB-7（唯一区分「完整迁移」与「只恢复备份」的硬判据）；
 *   `backup` 走 BK-1 / BK-2（备份时点与清单完整性）；
 *   `idConflict` 走 DB-8（同 id 冲突保留两份）；
 *   `origin` 走 OR-1（旧壳 origin 对应的 IDB 目录存在，origin 本身是配置项）。
 */
export const FIXTURES = Object.freeze({
  'vc50-post-backup': Object.freeze({
    id: 'vc50-post-backup',
    title: 'vc50（2.0.2）直升：含「最后一次备份之后新增」的消息与附件',
    legacyVersionCode: LEGACY_TARGET.versionCode,
    sessions: 3,
    sessionsTitles: Object.freeze([SESSION_S1_TITLE, SESSION_S1B_TITLE, SESSION_S2_TITLE]),
    branches: Object.freeze([Object.freeze({ child: SESSION_S1B_TITLE, parent: SESSION_S1_TITLE })]),
    messages: Object.freeze([
      Object.freeze({ label: 'pre', text: MESSAGE_PRE_BACKUP, times: 1, epoch: EPOCH.PRE_BACKUP }),
      Object.freeze({ label: 'post', text: MESSAGE_POST_BACKUP, times: 1, epoch: EPOCH.POST_BACKUP }),
    ]),
    attachments: Object.freeze([
      Object.freeze({ label: 'post', sha256: ATTACHMENT_SHA256, byteLength: ATTACHMENT_BYTE_LENGTH, epoch: EPOCH.POST_BACKUP }),
    ]),
    backup: Object.freeze({
      dir: LEGACY_TARGET.backupDir,
      /** 用哪条消息的 `created_at` 当「备份之后」的下界 —— 必须是 post 那条。 */
      postBackupMessage: MESSAGE_POST_BACKUP,
      /** 允许的时间余量（ms）：备份 mtimeMs 必须早于 post 消息 created_at 至少这么多。 */
      minGapMs: 1000,
    }),
    /** 备份后新增的东西，单独列出来（DB-7 只认这里）。 */
    postBackup: Object.freeze({
      messages: Object.freeze([Object.freeze({ label: 'post', text: MESSAGE_POST_BACKUP, times: 1 })]),
      attachments: Object.freeze([Object.freeze({ label: 'post', sha256: ATTACHMENT_SHA256 })]),
    }),
    expectFullMigration: true,
  }),

  'via-203': Object.freeze({
    id: 'via-203',
    title: '经过 2.0.3 的用户：旧版写 A、2.0.3 写 B，A/B 都在且重启不重复导入',
    sessions: 2,
    sessionsTitles: Object.freeze([SESSION_A_TITLE, SESSION_B_TITLE]),
    messages: Object.freeze([
      Object.freeze({ label: 'A', text: MESSAGE_A_FROM_OLD, times: 1, epoch: EPOCH.PRE_BACKUP }),
      Object.freeze({ label: 'B', text: MESSAGE_B_FROM_203, times: 1, epoch: EPOCH.PRE_BACKUP }),
    ]),
    attachments: Object.freeze([]),
    postBackup: null,
    backup: null,
    expectFullMigration: false,
  }),

  'id-conflict': Object.freeze({
    id: 'id-conflict',
    title: '同 id 冲突：旧库与主库有同 id 但内容不同的会话，必须保留两份',
    sessions: 2,
    sessionsTitles: Object.freeze([CONFLICT_SESSION_TITLE]),
    messages: Object.freeze([
      Object.freeze({ label: 'legacy', text: CONFLICT_MESSAGE_FROM_LEGACY, times: 1, epoch: EPOCH.PRE_BACKUP }),
      Object.freeze({ label: 'main', text: CONFLICT_MESSAGE_FROM_MAIN, times: 1, epoch: EPOCH.PRE_BACKUP }),
    ]),
    attachments: Object.freeze([]),
    postBackup: null,
    backup: null,
    idConflict: Object.freeze({
      legacySessionId: CONFLICT_SESSION_ID,
      /** 两条内容必须在**不同**的 session_id 下各出现一次（被覆盖就只剩一条）。 */
      keepBoth: Object.freeze([CONFLICT_MESSAGE_FROM_LEGACY, CONFLICT_MESSAGE_FROM_MAIN]),
      sessions: 2,
    }),
    expectFullMigration: false,
  }),
})

export const FIXTURE_IDS = Object.freeze(Object.keys(FIXTURES))
export const DEFAULT_FIXTURE_ID = 'vc50-post-backup'

/**
 * fixture → 判据引擎的 `expectations`。
 *
 * `origin` 为空时**不产生 OR-1**（缺配置是「没测」，不是「通过」；判定逻辑在脚本侧按
 * `not-measured` 处理）。这里只把「该测什么」表达出来，不替设备回答。
 */
export const fixtureExpectations = (id = DEFAULT_FIXTURE_ID, options = {}) => {
  const fixture = FIXTURES[id]
  if (!fixture) return null
  const expectations = {
    sessions: fixture.sessions,
    messages: fixture.messages.map((item) => ({ text: item.text, times: item.times, label: item.label, epoch: item.epoch })),
    attachments: fixture.attachments.map((item) => item.sha256),
    sessionTitles: [...fixture.sessionsTitles],
  }
  if ((fixture.branches ?? []).length > 0) expectations.branches = fixture.branches.map((item) => ({ ...item }))
  if (fixture.postBackup) {
    expectations.postBackup = {
      messages: fixture.postBackup.messages.map((item) => ({ text: item.text, times: item.times, label: item.label })),
      attachments: fixture.postBackup.attachments.map((item) => item.sha256),
    }
  }
  if (fixture.backup) expectations.backup = { ...fixture.backup }
  if (fixture.idConflict) expectations.idConflict = { ...fixture.idConflict }
  if (options.origin) expectations.origin = { expectedOrigin: options.origin }
  return expectations
}

/** fixture → 预期值表（文档与 `table` 子命令共用同一份，避免文档写一套、脚本判另一套）。 */
export const expectedValueTable = (id = DEFAULT_FIXTURE_ID) => {
  const fixture = FIXTURES[id]
  if (!fixture) return []
  const rows = [
    { 项目: 'fixture', 期望值: fixture.id, 判据: '—', 说明: fixture.title },
    { 项目: '主库会话条数', 期望值: String(fixture.sessions), 判据: 'DB-2', 说明: '逐字相等，不看「大概」' },
  ]
  for (const message of fixture.messages) {
    rows.push({
      项目: `消息原文（${message.label}/${message.epoch}）`,
      期望值: message.text,
      判据: message.epoch === EPOCH.POST_BACKUP ? 'DB-3 + DB-7' : 'DB-3',
      说明: `出现次数必须恰好 ${message.times} 次（次数翻倍 = 重复导入）`,
    })
  }
  for (const attachment of fixture.attachments) {
    rows.push({
      项目: `附件 sha256（${attachment.label}/${attachment.epoch}）`,
      期望值: attachment.sha256,
      判据: attachment.epoch === EPOCH.POST_BACKUP ? 'DB-5 + DB-7' : 'DB-5',
      说明: `字节数 ${attachment.byteLength}；库里有行**且**盘上原件重算 sha256 相同才算保住`,
    })
  }
  for (const branch of fixture.branches ?? []) {
    rows.push({ 项目: '分支会话', 期望值: `${branch.child} → ${branch.parent}`, 判据: 'DB-4', 说明: '子会话的 branch_of_session_id 必须指向父会话 id' })
  }
  if (fixture.backup) {
    rows.push({ 项目: '自动备份时点', 期望值: `mtimeMs < 上一条消息 created_at - ${fixture.backup.minGapMs}ms`, 判据: 'BK-1', 说明: `备份文件在 ${fixture.backup.dir}；先后关系比数值更重要` })
    rows.push({ 项目: '备份清单完整性', 期望值: '清单里的 sha256 = 盘上 zip 重算的 sha256', 判据: 'BK-2', 说明: '防止把半截 .part 当成「备份已落盘」' })
  }
  if (fixture.idConflict) {
    rows.push({ 项目: '同 id 冲突会话份数', 期望值: String(fixture.idConflict.sessions), 判据: 'DB-8', 说明: '两份内容分别在**不同** session_id 下各 1 次；被覆盖 = 失败' })
  }
  if (fixture.legacyVersionCode) {
    rows.push({ 项目: '旧包 versionCode', 期望值: String(fixture.legacyVersionCode), 判据: 'ID-4', 说明: `候选包 versionCode 必须 > ${fixture.legacyVersionCode}` })
  }
  return rows
}

/** fixture → 人工播种步骤（脚本只打印，不假装做完）。 */
export const seedScript = (id = DEFAULT_FIXTURE_ID) => {
  const fixture = FIXTURES[id]
  if (!fixture) return []
  if (id === 'vc50-post-backup') {
    return [
      `【人工点】fixture ${id}：顺序不能颠倒，否则 DB-7 失去意义`,
      `  1. 装 vc50（${LEGACY_TARGET.versionName} / ${LEGACY_TARGET.releaseCommit}）后启动；`,
      `  2. 新建 3 个会话：S1 =「${SESSION_S1_TITLE}」、S2 =「${SESSION_S2_TITLE}」、S1-B =「${SESSION_S1B_TITLE}」；`,
      '  3. 在 S1 里对某条消息「创建分支」得到 S1-B（DB-4 要它的分支列指回 S1）；',
      `  4. 在 S1 发**一条**备份前消息，原文一字不改：${MESSAGE_PRE_BACKUP}`,
      '  5. 触发/等待**一次自动备份落盘**（默认开、最小间隔 24h；重装会重置计时）——',
      `     确认 ${LEGACY_TARGET.backupDir} 下出现 b-<ms>.zip 与 b-<ms>${LEGACY_TARGET.backupManifestSuffix}，`,
      '     并**抄下 mtimeMs**（这是 BK-1 的期望下界来源，抄错就白跑）；',
      '  6. **备份之后**再在 S1 追加 1 条消息（原文一字不改）：',
      `     ${MESSAGE_POST_BACKUP}`,
      `  7. **备份之后**再在 S1 上传 1 个附件：文件名 ${ATTACHMENT_FILE_NAME}，`,
      `     字节必须与固定 fixture 完全一致（sha256 ${ATTACHMENT_SHA256}，${ATTACHMENT_BYTE_LENGTH} 字节）；`,
      '     用 `node scripts/drill-upgrade-fixtures.mjs write --out <目录>` 生成，再 adb push 到设备后从界面选它；',
      `  8. 跑 snapshot 取基线：node scripts/drill-android-upgrade.mjs snapshot --label before --fixture ${id}`,
      '',
      '顺序纪律：4 → 5 → 6/7。先写 6/7 再等备份，它们就会被包进备份里，DB-7 立刻失去区分力。',
    ]
  }
  if (id === 'via-203') {
    return [
      `【人工点】fixture ${id}`,
      `  1. 装更老的 --old-apk，新建会话「${SESSION_A_TITLE}」，发：${MESSAGE_A_FROM_OLD}`,
      '  2. install -r 装 2.0.3（--via-apk），启动，新建会话「' + SESSION_B_TITLE + '」，发：' + MESSAGE_B_FROM_203,
      '  3. 确认 2.0.3 已写下「全新安装」标记（MK-1 的期望是 present）；',
      `  4. snapshot --label before --fixture ${id}，再覆盖装候选版并 verify --fixture ${id} --restart。`,
      '',
      '判据重点：A 与 B 各恰好 1 次；重启前后行数**完全相等**（RS-2），多一条就是重复导入。',
    ]
  }
  return [
    `【人工点】fixture ${id}`,
    '  1. 先让主库里存在会话 id「' + CONFLICT_SESSION_ID + '」并且正文为：' + CONFLICT_MESSAGE_FROM_MAIN,
    '     （做法：候选版先新装并创建该会话 —— 这属于「主库已有同 id」的那一份）；',
    '  2. 再把旧库里同 id「' + CONFLICT_SESSION_ID + '」写成另一份不同正文：' + CONFLICT_MESSAGE_FROM_LEGACY,
    '  3. 触发迁移，然后 verify --fixture ' + id + '：',
    '     两条正文各 1 次、且分别在**不同** session_id 下（DB-8）—— 被按 id 覆盖就只剩一条，必须判失败。',
  ]
}

/** 自检：常量与现算值是否一致（有人改了字节没更新 sha256 就红）。 */
export const verifyFixtureIntegrity = () => {
  const actualSha = computeAttachmentSha256()
  const actualLength = attachmentBytes().length
  const problems = []
  if (actualSha !== ATTACHMENT_SHA256) problems.push(`sha256 漂移：期望常量 ${ATTACHMENT_SHA256}，现算 ${actualSha}`)
  if (actualLength !== ATTACHMENT_BYTE_LENGTH) problems.push(`字节数漂移：期望常量 ${ATTACHMENT_BYTE_LENGTH}，现算 ${actualLength}`)
  if (!MESSAGE_POST_BACKUP.startsWith('F 线验收｜备份之后新增')) problems.push('post-backup 消息原文被改过（前缀不符）')
  if (MESSAGE_PRE_BACKUP === MESSAGE_POST_BACKUP) problems.push('备份前/备份后两条消息原文相同 ⇒ DB-3/DB-7 无法区分 epoch')
  return { ok: problems.length === 0, problems, sha256: actualSha, byteLength: actualLength }
}

/** 把 fixture 的附件按固定字节写到本地目录（供人工 push 到设备后从界面选它）。 */
export const writeFixtureProducts = (outDir, id = DEFAULT_FIXTURE_ID) => {
  const fixture = FIXTURES[id]
  if (!fixture) return { ok: false, reason: `未知 fixture：${id}` }
  const dir = path.resolve(outDir)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, ATTACHMENT_FILE_NAME)
  fs.writeFileSync(file, attachmentBytes())
  const written = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  return { ok: written === ATTACHMENT_SHA256, file, sha256: written, byteLength: fs.statSync(file).size, expectedSha256: ATTACHMENT_SHA256 }
}

// ───────────────────────────── CLI ─────────────────────────────

const parse = (argv) => {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : null
  const options = {}
  for (let index = command ? 1 : 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const name = token.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      options[name] = true
      continue
    }
    index += 1
    options[name] = value
  }
  return { command, options }
}

const USAGE = `用法：node scripts/drill-upgrade-fixtures.mjs <command> [options]

命令（都不碰设备）：
  self-check        重算附件 sha256 / 字节数，与写死的常量比对（漂移 exit 1）
  table             打印预期值表（默认 fixture vc50-post-backup）
  seed              打印人工播种步骤（顺序：备份前 → 等备份 → 备份后新增）
  write             把附件按**固定字节**写到本地目录，供 adb push 后从界面选
  list              列出全部 fixture

选项：
  --fixture <id>    默认 vc50-post-backup；可选：${FIXTURE_IDS.join(' / ')}
  --out <dir>       write 的目标目录（必需）
  --json            只输出 JSON
`

const main = () => {
  const { command, options } = parse(process.argv.slice(2))
  const fixtureId = options.fixture ?? DEFAULT_FIXTURE_ID
  if (!command || options.help === true) {
    process.stdout.write(USAGE)
    return command ? EXIT.OK : EXIT.DRIFT
  }
  if (command === 'self-check') {
    const result = verifyFixtureIntegrity()
    process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `fixture 完整性：${result.ok ? 'ok' : '漂移'}\n  sha256=${result.sha256}\n  字节数=${result.byteLength}\n${result.problems.map((item) => `  · ${item}`).join('\n')}\n`)
    return result.ok ? EXIT.OK : EXIT.DRIFT
  }
  if (command === 'list') {
    const rows = FIXTURE_IDS.map((id) => ({ id, title: FIXTURES[id].title }))
    process.stdout.write(options.json ? `${JSON.stringify(rows, null, 2)}\n` : `${rows.map((row) => `  ${row.id.padEnd(18)} ${row.title}`).join('\n')}\n`)
    return EXIT.OK
  }
  if (command === 'table') {
    const rows = expectedValueTable(fixtureId)
    if (rows.length === 0) {
      process.stderr.write(`未知 fixture：${fixtureId}\n`)
      return EXIT.DRIFT
    }
    if (options.json) {
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
    } else {
      const header = ['项目', '期望值', '判据', '说明']
      process.stdout.write(`fixture ${fixtureId} 的预期值表\n`)
      for (const row of rows) process.stdout.write(`  ${row.项目}\n    期望值：${row.期望值}\n    判据：${row.判据}    说明：${row.说明}\n`)
      void header
    }
    return EXIT.OK
  }
  if (command === 'seed') {
    const steps = seedScript(fixtureId)
    if (steps.length === 0) {
      process.stderr.write(`未知 fixture：${fixtureId}\n`)
      return EXIT.DRIFT
    }
    process.stdout.write(options.json ? `${JSON.stringify({ fixture: fixtureId, steps }, null, 2)}\n` : `${steps.join('\n')}\n`)
    return EXIT.OK
  }
  if (command === 'write') {
    if (!options.out) {
      process.stderr.write('write 需要 --out <dir>\n')
      return EXIT.DRIFT
    }
    const result = writeFixtureProducts(options.out, fixtureId)
    process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.ok ? '已写出' : '写出后校验不一致'}：${result.file}\n  sha256=${result.sha256}\n  字节数=${result.byteLength}\n`)
    return result.ok ? EXIT.OK : EXIT.DRIFT
  }
  process.stderr.write(`未知命令：${command}\n\n${USAGE}`)
  return EXIT.DRIFT
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  try {
    process.exit(main())
  } catch (error) {
    process.stderr.write(`drill-upgrade-fixtures 崩了：${error?.stack ?? error}\n`)
    process.exit(EXIT.DRIFT)
  }
}
