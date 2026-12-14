import type { zh } from './zh.js'
import { en as consumeContractEn } from './fragments/consume-contract.js'
import { en as w14_02En } from './fragments/w14-02.js'
import { en as w14_03En } from './fragments/w14-03.js'
import { w14_04En } from './fragments/w14-04.js'
import { w14_05_en as w14_05En } from './fragments/w14-05.js'
import { w17_lane5_en as w17_lane5En } from './fragments/w17-lane5.js'
import { en as w17_lane4En } from './fragments/w17-lane4.js'
import { w17Lane6En } from './fragments/w17-lane6.js'
import { mobileChatCopyEn } from './fragments/mobile-chat-copy.js'
import { wave2UnifyEn } from './fragments/wave2-unify.js'

export const en = {
  welcomeMessageChat250808: 'How can I help you?',
  back: 'Back',
  contentCaveat: 'AI-generated, for reference only',
  expandSiderbarButton: 'Open sidebar',
  collapseSiderbarButton: 'Close sidebar',
  newChat: 'New chat',
  untitledChat: 'New chat',
  sessionLoading: 'Loading chats...',
  sessionListLoadFailed: 'Unable to load the chat list. Please try again.',
  sessionDeleteFailed: 'Unable to delete this chat. Please try again.',
  sessionPinFailed: 'Unable to pin or unpin this chat. Please try again.',
  chatNoApiKeyHint: 'Pick a channel and enter its access credential under Settings → Account & Billing → Model source, then send again.',
  settings: 'Settings',
  appName: '鲸落',
  deleteSessionModalContentTitle: 'Delete chat?',
  deleteSessionWithFilesDescription:
    'This chat and its uploaded files will be permanently deleted and cannot be recovered. Delete this chat?',
  cancel: 'Cancel',
  delete: 'Delete',
  sessionItemMenuRenameOption: 'Rename',
  sessionItemMenuPinOption: 'Pin chat',
  sessionItemMenuUnpinOption: 'Unpin chat',
  sessionPinnedLabel: 'Pinned',
  sessionPinnedGroup: 'Pinned chats',
  more: 'More',
  close: 'Close',
  sessionHistoryTimelineLabelToday: 'Today',
  sessionHistoryTimelineLabelYesterday: 'Yesterday',
  sessionHistoryTimelineLabel7days: '7 Days',
  sessionHistoryTimelineLabel30days: '30 Days',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Copy failed. Please long-press or select the text to copy.',
  codeDownloadFailed: 'Download failed. Please try again.',
  creativeBranchName: 'Branch name',
  creativeBranchSource: 'Branched from {title}',
  creativeBranchSourceUnavailable: 'Original conversation unavailable',
  creativeBranchReturn: 'Return to original conversation',
  chatBranchFromHereFailed: 'Could not open the branch dialog. Please try again.',
  backupCryptoUnavailableInsecureContext:
    'This page is on an insecure connection (HTTP), so the browser offers no crypto: encrypted backup/restore is unavailable; plain ZIP export still produces an unencrypted file (do not share sensitive content).',
  chatModelSelectionReadFailed:
    'Could not read the current model selection — the previous model may still be used for this reply.',
  reauthPromptTitle: 'Your session has expired. Please sign in again.',
  reauthPromptAction: 'Sign in again',
  feedbackDiagnosticsCopy: 'Copy recent issue diagnostics',
  feedbackDiagnosticsHint: 'Copies only recent error codes and times. No chats, keys, or file paths. Nothing is uploaded.',
  feedbackDiagnosticsAvailable: 'Recent issue diagnostics are available.',
  feedbackDiagnosticsEmpty: 'No recent issue diagnostics.',
  feedbackDiagnosticsCopyFailed: 'Could not copy diagnostics. Please try again.',
  send: 'Send',
  scrollToBottom: 'Back to bottom',
  scrollToBottomHasNew: 'Back to bottom (new content)',
  editMessage: 'Edit message',
  editInput: 'Editing this message (sending will regenerate from here)',
  regenerate: 'Regenerate',
  continueGenerating: 'Continue',
  waitingForNetwork: 'Waiting for a network connection',
  changeApiKey: 'Change access credential',
  /** "Open settings" entry inside the error notice (#347 / #353) */
  openSettingsEntry: 'Open settings',
  openModelsEntry: 'Go to model source',
  topUp: 'Top up',
  messageSearchSummary: '1 web page',
  messageSearchSummaries: '{count} web pages',
  searchResult: 'Search results',
  toolSearchIntro: 'Searching for',
  imageSearching: 'Searching by image...',
  searchIncomplete: 'Search incomplete',
  toolSearchFail: 'Search currently unavailable',
  toolSearchNoResult: 'No suitable results found',
  messageSearchNoResult: 'No relevant results found',
  toolSearch1Result: 'Found 1 web page',
  toolSearchResults: 'Found {count} web pages',
  messageSearchResult: 'Read 1 web page',
  messageSearchResults: 'Read {count} web pages',
  toolOpenOneIntro: 'Read 1 page',
  toolOpensIntro: 'Read {count} pages',
  toolOpenFail: 'Read failed',
  toolOpenFailTooltip: 'Read failed',
  toolOpenViewAll: 'View All',
  toolFindFail: 'Find failed',
  toolFindIntro: 'Find keyword',
  readingLink: 'Reading',
  commonNetworkErrorToast: 'Network Error. Please check your network status.',
  /**
   * Key rejected (#374): previously the only sentence for every 401. It is now the
   * fallback for "the upstream rejected the key without saying why"; the specific
   * cases have their own keys below (replyApiKey*).
   */
  replyInvalidApiKey:
    'The upstream rejected this access credential without saying why (it may be invalid, expired, or not belong to this endpoint).',
  /** Key format problem (#374): detectable locally, the request never left the app */
  replyApiKeyFormatWrong:
    'The access credential you entered is malformed (it contains spaces or line breaks, or is not the right length), so the request was never sent.',
  /** Key does not exist / was deleted on the server (#374) */
  replyApiKeyNotFound:
    'This access credential is invalid or has been deleted (the upstream cannot find it: it was never bound, or the server deleted it).',
  /**
   * Key rotated / revoked (#374's `rotated` case).
   *
   * #451 alignment with #357: "Reset quota" in settings (`/rotate`) does NOT change the key,
   * it only recomputes the quota — so this invalidation did not come from that button; the
   * server invalidated the old key. The old wording ("rotating a key invalidates the old key
   * immediately") is the pre-#357 story and made users think the reset button broke their key.
   */
  replyApiKeyRotated:
    'This access credential has been rotated or revoked and the old one no longer works. (Resetting the quota on this device only recomputes it and keeps the same credential, so the server is what invalidated it.) You can recover the current credential from the server by device code under Our channel, or simply paste a new credential.',
  /** Key identity in the notice: last 4 characters only (#374) */
  replyApiKeyTailNote: ' (current credential ends with {tail})',
  /**
   * Warning shown before changing a key (#374): users fear losing their quota,
   * so the copy says the quota belongs to the account and to check it first.
   */
  replyApiKeyQuotaNote:
    'Changing the access credential affects which account the quota belongs to; check the current account in the quota panel before switching.',
  /** "Check quota" entry inside the key notice (#374): opens the quota panel without touching the key */
  openQuotaPanel: 'Check quota',
  replyInsufficientBalance:
    'Insufficient balance or quota. Cannot continue generating (do not retry; top up first).',
  /** Top-up entry inside the quota notice (#299): reuses the quota & card dialog */
  quotaTopUpEntry: 'Top up / Redeem a card',
  replyRateLimited: 'Too many requests (temporary rate limit, retryable). Please try again later.',
  completionServerBusyToast: 'Server busy, please try again later.',
  /** Server-busy error in a reply (#324): states explicitly that retrying may work */
  replyServerBusy:
    'Server busy — a temporary failure, the reply did not finish. You can retry (tap regenerate).',
  replyUnknownError: 'The reply did not finish due to an unknown error. Please regenerate.',
  /** Context over the model limit (#122): retrying will not help, offer two ways out */
  replyContextLimit:
    'This conversation is over the model’s context limit, so the request was not sent. Start a new session to continue, or delete a few older messages and try again.',
  replyStreamInterrupted:
    'The connection was interrupted and the reply is incomplete. What was received is kept — a temporary failure, you can retry (tap regenerate).',
  /** Empty stream (#324): the upstream returned 200 but no content at all */
  replyEmptyStream:
    'The upstream returned no content this time (empty response). A temporary failure — you can retry (tap regenerate).',
  /** Content safety block (#324): resending the same text will be blocked again */
  replyContentFiltered:
    'This content was blocked by the upstream safety review. Rephrase it or remove the sensitive part; do not retry the same text — it will be blocked again.',
  /**
   * Model missing / retired (#324 / #339): name the model that was actually sent plus the
   * upstream's list. Built-in channels have no model row in settings, so point at upgrading.
   */
  replyModelInvalid:
    'The current model “{model}” is unavailable upstream (its name may have been retired). Models available upstream: {models}. The DeepSeek Official channel uses a built-in model and has no row for it in settings — upgrading to the fixed version is enough; on other channels, pick another model in settings. Retrying the same request will not help (do not retry).',
  /** Upstream did not list usable models (#339) */
  replyModelInvalidNoModels: 'not listed by the upstream',
  /** The reply did not record a model name (imported history, #339) */
  replyModelUnknownName: 'not recorded',
  /** Other rejected requests (#347): 400 / 422 where the upstream named no field */
  replyBadRequest:
    'Invalid request parameters ({status}): retrying will not help — check the model and endpoint settings (do not retry).',
  /** Invalid field, and the upstream named which one (#347 / #353) */
  replyParamInvalid:
    'Invalid request parameters ({status}): the upstream rejected the field “{field}”. Retrying will not help (do not retry).',
  /** Other rejected 4xx (#347): 403 / 404 / 405 / 409 / 415 — no guessing at the cause */
  replyUpstreamRejected:
    'The upstream rejected this request ({status}): retrying will not help (do not retry). Expand the upstream message below to see why, or tap “Copy diagnostics” and send it to us.',
  /** Placeholder used when a stream error frame carries no HTTP status (#347) */
  replyUpstreamStatusUnknown: 'no status from the upstream',
  /** Collapsible toggle: collapsed by default, the upstream text is opt-in (#347 / #353) */
  upstreamDetailToggle: 'Show upstream details',
  /** Unclassified but self-evident (status / upstream code present) (#324) */
  replyUnclassifiedRetryable:
    'The reply did not finish: {detail}. A temporary failure — you can retry (tap regenerate).',
  replyUnclassifiedFatal:
    'The reply did not finish: {detail}. Retrying will not help (do not retry) — check settings first, or send us “Copy diagnostics”.',
  replyWaitingFirstToken: 'Waiting for the response',
  replyWaitingSlow: 'The service is responding slowly. Still waiting…',
  replyWaitingStalled: 'This is taking longer than expected. Please try again later.',
  /** Stage names before the first token (#328); the seconds come from waitElapsed, never hardcoded */
  waitStagePreparing: 'Preparing the request',
  waitStageUploading: 'Uploading attachments',
  waitStageConnecting: 'Connecting upstream, waiting for a response',
  waitStageAwaitingFirstToken: 'Connected, waiting for the first token',
  waitStageThinking: 'The model is thinking',
  waitElapsed: '{seconds}s elapsed',
  /** Auto-retry progress: a failed request never hangs silently (#105) */
  chatRetrying: 'Retrying (attempt {attempt} of {limit})',
  replyRefused: "Sorry, that's beyond my current scope. Let's talk about something else.",
  messageThinkDuration: 'Thought for {count} second',
  messageThinkDurationPlural: 'Thought for {count} seconds',
  messageThinkIncomplete: 'Thinking incomplete',
  deepSearchSearching: 'Searching the web',
  groupTitleToolOpen: 'Browsing the web',
  messageThinking: 'Thinking',
  historyImportLinkFailed: 'Import didn’t work (´；ω；`): {message}',
  backupInvalidJson: 'The file is not valid JSON.',
  backupUnrecognized: 'File not recognized. Please choose a DeepSeek chat history ZIP.',
  backupNewerVersion: 'This file uses a newer version. Please update the app before importing.',
  backupInvalidVersion: 'The file version is invalid and cannot be imported.',
  backupIncomplete: 'The file is incomplete and cannot be imported.',
  backupInvalidBranches: 'The message branches in this file are corrupted and cannot be imported.',
  backupInvalidFiles: 'The attachment data in this file is corrupted and cannot be imported.',
  backupManifestNotFirst: 'The first entry in this ZIP is "{found}", but "{expected}" must come first. Choose the original DeepSeek export ZIP instead of a repacked folder.',
  backupEmptyArchive: 'This ZIP contains no files. Please choose a DeepSeek chat history ZIP.',
  backupArchiveDamaged: 'This ZIP is damaged: entry #{index} ("{entry}") failed validation, so the file may be truncated or repacked by another tool.',
  backupArchiveUnreadable: 'This ZIP is damaged: its file directory cannot be read, so the file may be truncated or repacked by another tool.',
  backupEntryOutOfOrder: 'Entry #{index} ("{entry}") comes after the session "{session}" but is not inside that session image folder, and the session index has not been read yet, so its session cannot be determined. Choose the original DeepSeek export ZIP instead of a repacked or reordered one.',
  backupEntryUnreferenced: 'Entry #{index} ("{entry}") is neither a session file nor inside any imported session image folder. The ZIP may have been repacked or renamed; choose the original DeepSeek export ZIP.',
  settingsLocalePreference: 'Language',
  settingsTtsVoice: 'Read-aloud voice',
  settingsTtsVoiceStella: 'Stella (female)',
  settingsTtsVoiceTide: 'Tide (male)',
  settingsLocation: 'Location',
  settingsLocationProvince: 'Select province/region',
  settingsLocationCity: 'Select city',
  settingsLocationRegion: 'Select country or region',
  settingDialogAsideDataOptionLabel: 'Data',
  avatarMenuSettingsDialogThemeItemLabel: 'Theme',
  settingsUiThemeClassicOption: 'Classic',
  settingsUiThemeLiquidGlassOption: 'Liquid Glass',
  avatarMenuSettingsDialogThemeSelectLightOption: 'Light',
  avatarMenuSettingsDialogThemeSelectDarkOption: 'Dark',
  avatarMenuSettingsDialogThemeSelectSystemOption: 'System',
  // Settings redesign group titles and first-level rows — copied verbatim from the pre-migration
  // baseline (`D:/all_project/wt-rel/src/i18n/en.ts:292-303`); the whole block was lost in the
  // migration, which is why switching to English left the settings pages half Chinese (#90).
  settingsGroupAccount: 'Account',
  settingsGroupData: 'Data',
  settingsGroupApp: 'App',
  settingsGroupAnnouncement: 'Announcements',
  settingsGroupAbout: 'About',
  settingsRowAppearance: 'Appearance',
  settingsRowGeneral: 'General',
  settingsRowVoice: 'Voice',
  settingsRowFont: 'Font',
  settingsRowAnnouncement: 'Announcement board',
  settingsSocialLabel: 'Developer social media',
  settingsRowHelpFeedback: 'Help & feedback',
  settingsSocialFreeNotice:
    'Installing this app is completely free. If anyone charges you a download or installation fee, report them through this channel.',
  accountConsumeTitle: 'Account & billing',
  apiKeyStart: 'Enter an access credential to get started',
  apiKeyVerifying: 'Verifying...',
  confirm: 'Confirm',
  apiKeyInvalid: 'Invalid access credential. Please check it and try again.',
  apiKeyVerificationFailed: 'Verification failed: {message}',
  historyImport: 'Import past conversations',
  historyImportDescription: 'Select a DeepSeek export ZIP, then choose how to handle existing conversations.',
  historyImportChooseZip: 'Choose ZIP file',
  historyExportEmptySelection: 'No chats selected — nothing to export',
  historySiderTitle: 'Chat history',
  sessionSearchPlaceholder: 'Search chat titles...',
  sessionSearchClear: 'Clear search',
  sessionSearchEmpty: 'No matching chats',
  historyExportSelectedCount: '{count} selected',
  historyExportSelectedEmpty: 'Select at least one chat to export',
  historySelectModeEnter: 'Select',
  historySelectAll: 'Select all',
  historyExportSelected: 'Export selected',
  historyExportedSelectedCount: 'Exported {count} chats',
  historyImportedOne: 'Imported 1 chat',
  shareBrowserConfirm: 'Import this share',
  shareBrowserDescription: 'Import this DeepSeek share to this device?',
  shareProgressOpen: 'Opening the official share link…',
  shareProgressRead: 'Reading the shared conversation…',
  shareProgressValidate: 'Validating the conversation and import…',
  shareProgressWrite: 'Saving the conversation…',
  shareAlreadyImported: 'This share was already imported. No conversation was added.',
  shareLoading: 'Importing…',
  shareInvalid: 'Enter a complete HTTPS link with the path /share/share-id.',
  shareUnofficial: 'Only official share links from chat.deepseek.com are supported.',
  shareUnavailable: 'This share does not exist or has been withdrawn.',
  shareUnreadable: 'The shared conversation could not be read. Its format may have changed.',
  shareFetchFailed: 'Could not retrieve the share. Check your connection and try again.',
  shareRateLimited: 'The share service is limiting requests. Try again later.',
  shareBusy: 'Wait for the current reply or history import to finish.',
  shareSaveFailed: 'Could not save the conversation. Check local storage and try again.',
  historyImportFromUrl: 'Import from link',
  historyImportUrlStart: 'Import link',
  historyImportUrlDescription:
    'Paste a DeepSeek export ZIP link or official conversation share link to auto-detect and import.',
  historyImportUrlRestarted:
    'This link does not support resuming, so the download restarted from the beginning.',
  historyImportUrlResumed: 'Resumed from where the last attempt stopped ({done} downloaded).',
  historyImportCancelled: 'Import cancelled',
  historyImportUrlWebHint:
    'The web app cannot download export links directly. Download the ZIP and upload it.',
  historyExportFailed: 'Export failed: {message}',
  historyExporting: 'Exporting…',
  historyExportEmptyNoSessions: 'There are no chats to export yet.',
  exportAllLabel: 'Export all chats',
  historyExportDescription:
    'Includes all chat history and locally stored images. Other attachments retain file details only. Your access credential is not included.',
  exportAllDownload: 'Download',
  isolatedRecoveryTitle: 'Running in temporary recovery workspace',
  isolatedRecoveryDescription:
    'Your previous chats could not finish migrating on the last launch and remain intact on this device. Tap below to retry automatic migration now (new chats in this temporary workspace will be merged), or export a legacy auto-backup ZIP below and import it via "Choose ZIP file".',
  isolatedRecoveryRetryAction: 'Retry recovering original chats',
  legacyAutoBackupExportLabel: 'Export legacy local auto-backup',
  legacyAutoBackupExportDescription:
    'Found a legacy auto-backup archive on this device (latest: {size}). Export it as a standard ZIP to save or import above.',
  legacyAutoBackupExportAction: 'Export legacy ZIP',
  legacyAutoBackupExportBusy: 'Exporting legacy auto-backup…',
  legacyAutoBackupExportDoneShared:
    'Exported legacy auto-backup: {fileName}. After saving, use "Choose ZIP file" above to import it.',
  legacyAutoBackupExportDoneCached:
    'Legacy auto-backup saved to app cache: {fileName} (share sheet unavailable on this device).',
  accountConsumeHistoryEmpty: 'No spending yet',
  accountConsumeHistoryEmptyHint: 'Charges show up here after you use a model',
  backupSectionTitle: 'Backup & restore',
  backupAutoLabel: 'Automatic backup',
  backupAutoDescription: 'When on, the app saves a backup automatically. Backups stay on this device.',
  backupAutoCadence: 'Every 3 hours',
  backupLastLabel: 'Last backup',
  backupLastNone: 'No backup yet',
  backupStatusLabel: 'Status',
  backupStatusIdle: 'All good',
  backupStatusNever: 'No backup yet — you may want to make one now',
  backupStatusRunningNoPercent: 'Backing up…',
  backupStatusRestoringNoPercent: 'Restoring…',
  backupStatusReadFailed: 'Backup status is unavailable right now. Please try again later.',
  backupSpaceLabel: 'Space used by backups',
  backupSpaceValue: '{size} ({count} total)',
  backupSpaceNone: 'No space used yet',
  backupNow: 'Back up now',
  backupNowBusy: 'Backing up…',
  backupNowDone: 'Backup complete ({size})',
  backupRestore: 'Restore',
  backupRestorePickTitle: 'Choose a backup to restore',
  backupRestoreEmpty: 'There are no backups to restore yet',
  backupRestoreItemLine: '{time} · {size} · {count} chats',
  backupRestoreItemLineNoCount: '{time} · {size}',
  backupRestoreUnusable: 'This backup is incomplete and cannot be restored',
  backupRestoreConfirmTitle: 'Confirm restore',
  backupRestoreConfirmReplace: 'This backup will replace the current data on this device.',
  backupRestoreConfirmSafety:
    'Before restoring, the app first makes a safety backup of your current data, so you can go back to how things are now if the restore fails.',
  backupRestoreConfirmTime: 'Backup time: {time}',
  backupRestoreConfirmSize: 'Backup size: {size}',
  backupRestoreConfirmCount: 'Backup contains: {count} chats',
  backupRestoreConfirmIntegrity: 'Integrity check: passed',
  backupRestoreConfirmAction: 'Restore now',
  backupRestoreDone: 'Restore complete',
  upload: 'Upload',
  uploadFileStatusFailed: 'Upload failed',
  uploadChannelUnsupported: 'This channel does not support file uploads',
  chatInputPlaceholderChat: 'Enter a message',
  deactivatedThinkTooltip: 'Think before responding to solve reasoning problems',
  thinkingSwitch: 'DeepThink',
  deactivatedSearchTooltip: 'Search the web when necessary',
  search: 'Search',
  uploadMaxMBSize: 'File exceeds the size limit ({size} MB). Please adjust and try again.',
  dragFileToUpload: 'Drop files here to upload',
  dragFileDesc: 'Up to {count} files, {size} MB each',
  voiceInput: 'Voice input',
  voiceInputTimer: 'Recording {seconds}s',
  voiceInputStop: 'Stop recording and transcribe',
  voiceInputCancel: 'Transcribing. Click to cancel',
  voiceInputRequiresHttps: 'Voice input requires HTTPS',
  /** #451: state the diagnosis and both ways out — paste another key, or recover this device's key */
  apiKeyInvalidRetry:
    'Invalid access credential. Paste it again, or recover this device credential with "Reset quota" under Our channel.',
  apiKeyRejected: 'The access credential is invalid or expired. Please log in again or re-enter it.',
  insufficientBalance: 'Insufficient balance',
  rateLimited: 'Too many requests. Please try again later.',
  ttsPlay: 'Read aloud',
  ttsStop: 'Stop reading',
  ttsUnavailable: 'This answer cannot be read aloud right now',
  ttsFailed: 'Failed to read aloud. Please try again later.',
  retry: 'Retry',
  settingsLocaleZhCN: 'Simplified Chinese',
  settingsLocaleEnUS: 'English',

  // ---------- Service config (channel / API Key / service URL / model) ----------
  settingsApiKeyLabel: 'Access credential',
  /**
   * Pre-send local block (#451): the key exists but is clearly malformed, so the message was
   * NOT sent. Saying so explicitly matters — otherwise people keep retrying and blame the network.
   */
  settingsApiKeyFormatBlocked:
    'The saved access credential looks malformed (it contains spaces or line breaks, or is the wrong length), so this message was not sent. Clear the field, paste the whole credential again (no spaces or line breaks), then send.',
  /** A suspicious key is stored but no send has been attempted yet: keep it calm, no red text */
  settingsBaseUrlLabel: 'Service URL',
  settingsBaseUrlPlaceholder: 'e.g. https://your-gateway.example.com',
  settingsModelPlaceholder: 'e.g. deepseek-v4.1-flash',
  settingsBaseUrlRequired: 'Enter a Service URL first',
  settingsModelLabel: 'Model',
  /** Read-only model row for built-in channels (#339) */
  settingsBaseUrlInvalid: 'Service URL must start with http:// or https:// and be a valid URL',
  settingsModelInvalid: 'Model cannot be empty',
  upstreamReturnedHtml:
    'The upstream returned a web page instead of data, which usually means the gateway or proxy failed (a wrong endpoint URL looks the same). Retrying the same request will not change anything; expand the response summary below to see the content type and the first 200 characters.',

  // ---------- Chat background ----------
  settingsChatBackground: 'Default background',
  settingsChatBackgroundDescription: 'Used by new chats; chats with their own background are unaffected',
  settingsChatBackgroundUpload: 'Upload',
  settingsChatBackgroundClear: 'Clear',
  settingsChatBackgroundSaved: 'Applied to the chat area',
  settingsChatBackgroundCleared: 'Cleared; the chat area is back to default',
  settingsChatBackgroundFailed: 'Could not process this image; try a JPG or PNG',
  settingsChatBackgroundClearConfirm: 'Remove the current chat background?',

  // ---------- Feedback & logs ----------
  // Disabled-reason hints and the in-progress label on the data page (were hardcoded Chinese)
  settingsDataActionUnavailable: 'This channel is not wired in this build, so it is unavailable',
  settingsDataBusy: 'Working…',
  feedbackSubmit: 'Submit',
  // ---------- Feedback draft: kept after cancel, refilled on reopen (Issue #31) ----------
  // ---------- Our channel: device code / quota / invite / plans / orders / cards (Issue #21) ----------
  // #261: same device fingerprint claimed again, server granted nothing new. Never render this as success.
  oursInviteTitle: 'Invites',
  oursInviteAction: 'Bind invite code',
  oursInviteNeedsClaim: 'Claim the credential first to see your invite code',
  // #234: server now rewards the inviter only; the invitee just binds the relationship (reward_points: 0),
  // so the success copy no longer reports earned points; rule numbers always come from invite_rules
  oursPlansFailed: 'Plans failed to load, try again',
  // Purchase entry (Issue #331): plans are all retired, open the shop checkout page instead
  oursPayTitle: 'Purchase',
  oursPayAction: 'Go to purchase',
  oursPayBusy: 'Fetching checkout page…',
  oursPayEmpty: 'The plan list has been retired. Tap “Go to purchase” to pick a plan on the shop page.',
  oursPayHint: 'Opens the shop checkout page inside the app. The shop delivers the card code right after payment; close the page and you are back here.',
  oursPayHintWeb:
    'Opens the shop checkout page in a new tab; after paying, switch back to this page and it will check the order and redeem the card code automatically.',
  // Sign-in gate shown when a signed-out user taps “Go to purchase”. Copied verbatim from the
  // baseline en.ts:871-873 (source: components/consume/BuyTab.tsx:223-258).
  oursPayLoginTitle: 'Sign in to purchase',
  oursPayLoginBody:
    'Purchasing or topping up requires a signed-in account. Once signed in, come back and tap “Go to purchase” to open the shop checkout page.',
  oursPayLoginAction: 'Sign in',
  oursRedeemTitle: 'Redeem card code',
  oursRedeemPlaceholder: 'Enter card code',
  oursRedeemAction: 'Redeem',
  oursRedeemBusy: 'Redeeming…',
  oursRedeemFailed: 'Redemption failed: {kind}',
  // #234: A invited B and B types A's code → server returns 409 circular_invite
  // #421 email accounts (bind / sign in on a new device) — one key per row of the issue table
  // #421 email accounts: entry and form
  // #421 point 4 / acceptance D3: per-second countdown on the send button
  // #421 point 3: sign-in conflict dialog (device_has_account)
  // 卡密 / 支付服务错误码
  oursErrCardMissing: 'Enter a card code',
  errorScreenCopyDiagnostics: 'Copy diagnostics',
  // Issue #72
  // Issue #86: "I already have a key" — bind an existing key to this device code
  // Issue #90: rotate / reset the key (POST /rotate); #357: the server now resets quota in place
  // and no longer issues a new key string.
  // #357: four "success" wordings, one per RotateSuccessMode in src/services/invite/rotate.ts
  // #451: key identity (bound time / last confirmed-success time). Both come from local records.
  // Issue #46: thinking display mode
  settingDialogThinkingDisplayLabel: 'Thinking process',
  settingDialogThinkingDisplayDescription: 'How thinking content appears in messages when deep thinking is on. Switching applies to already open chats immediately.',
  settingDialogThinkingDisplayCollapsed: 'Collapsed',
  settingDialogThinkingDisplayExpanded: 'Expanded',
  settingDialogThinkingDisplayHidden: 'Hidden',
  // Issue #18: auto session title system prompt (English side must stay Chinese-free)
  autoTitlePromptIntro: 'Generate a concise title for this AI conversation from the user message provided.',
  autoTitlePromptFormat:
    'Output only the title itself, as one line of plain text: no quotes, prefixes, explanations, Markdown, XML or control characters, and never output code.',
  autoTitlePromptLanguage: 'Use the language of the message.',
  autoTitlePromptLength: 'Target length: about 8–14 characters for Chinese, or 3–5 words for English.',
  autoTitlePromptFallback:
    'If the message carries too little information, still give a short best-guess title (for example "Greetings"), without explanation.',
  oursPayRecordsCopyCard: 'Copy card code',
  // Issue #45: unified request timeout notice (kept apart from network failure and 4xx/5xx)
  requestTimeout: 'Request timed out ({seconds}s with no response). Check your network and try again.',
  // Issue #106: double-tap the mobile title bar to jump back to the first message
  scrollToFirstMessage: 'Back to the first message (double-tap the title)',
  scrollToFirstMessageHint: 'Double-tap to top',
  // Issue #102: message-area reading settings (font size / weight / line height)
  settingDialogReadingGroupLabel:
    'Applies to the message area only: chat answers, thinking text and your own messages. The settings panel and the input box stay as they are.',
  settingDialogReadingFontSize: 'Font size',
  settingDialogReadingFontWeight: 'Font weight',
  settingDialogReadingLineHeight: 'Line height',
  settingDialogReadingSizeXSmall: 'Extra small',
  settingDialogReadingSizeSmall: 'Small',
  settingDialogReadingSizeStandard: 'Standard',
  settingDialogReadingSizeLarge: 'Large',
  settingDialogReadingSizeXLarge: 'Extra large',
  settingDialogReadingSizeXXLarge: 'Extra extra large',
  settingDialogReadingReset: 'Reset to default',
  settingDialogReadingSample: 'Font size preview',
  settingDialogReadingSampleReply: 'Drag or tap the slider to change the text size in your conversations.',
  settingDialogReadingWeightRegular: 'Regular',
  settingDialogReadingWeightMedium: 'Medium',
  settingDialogReadingWeightBold: 'Bold',
  settingDialogReadingLineCompact: 'Compact',
  settingDialogReadingLineStandard: 'Standard',
  settingDialogReadingLineRelaxed: 'Relaxed',
  settingDialogEnterKeyMode: 'Enter key behavior',
  settingDialogEnterKeyModeDescription:
    'Send on Enter, or insert a line break and use the send button — the soft-keyboard Enter key follows your choice.',
  settingDialogEnterKeyModeMobileDescription:
    'Choose what the soft-keyboard Return key does: insert a new line by default (tap Send), or send directly.',
  settingDialogEnterKeySend: 'Enter sends (Shift + Enter for a new line)',
  settingDialogEnterKeyModifierSend: 'Ctrl / ⌘ + Enter sends (Enter for a new line)',
  settingDialogEnterKeyButtonOnly: 'Enter only adds a new line (use the send button)',
  settingDialogEnterKeyMobileNewline: 'New line on Enter (tap Send button)',
  settingDialogEnterKeyMobileSend: 'Send on Enter',
  settingDialogAppUpdate: 'App update',
  settingDialogAppUpdateWebHint: 'The web app is always up to date. Reload the page to get the latest version.',
  settingDialogAppUpdateCheck: 'Check for updates',
  updateDialogLabelCurrent: 'Current version',
  // The three in-app-update capability states the settings page shows verbatim. `{detail}` is the
  // provider-reported detail; the entries without it are used when the provider gives none.
  settingsUpdateBlocked:
    'Update check unavailable: this build cannot update itself or the update channel is blocked. Please update from your app store.',
  settingsUpdateBlockedDetail: 'Update check unavailable: {detail}',
  settingsUpdateDegraded:
    'Update service only partly available: this build can report versions but cannot install them.',
  settingsUpdateDegradedDetail: 'Update service only partly available: {detail}',
  settingsUpdateNoEntry:
    'The update service is ready, but this page has no working check entry yet. Please update from your app store.',
  settingsUpdateNoEntryDetail:
    'The update service is ready, but this page has no working check entry yet: {detail}',
  // Update-result dialog (the view carries a title key and plain button labels, so the copy lives here)
  settingsUpdateResultAvailable: 'A new version is available',
  settingsUpdateResultLatest: 'You are on the latest version',
  settingsUpdateResultFailed: 'Could not check for updates',
  settingsUpdateInstall: 'Download and install',
  settingsUpdateRetry: 'Check again',
  // Issue #49: tolerant import — damaged messages are truncated, damaged chats skipped, and the
  // result view has to say which items were dropped and why.
  settingDouyinCopyAria: 'Copy Douyin ID',
  settingDouyinCopied: 'Douyin ID copied',
  backupEntryDuplicated: 'The entry "{entry}" appears twice in this ZIP, so it is impossible to tell which one to use. Choose the original DeepSeek export ZIP instead of a repacked one.',
  // "My purchases" (#158): entry, filters, pagination, card actions and error copy
  oursPurchasesRetry: 'Retry',
  oursPurchasesRefresh: 'Refresh',
  // Boot-guard copy (#180 / #104). Identical to the inline COPY table in src/index.html;
  // tests/unit/compat-guard-diagnostics.test.mjs compares both sides.
  //
  // Note (issue #413): the guard only renders after the app bundle — and therefore the i18n
  // module — is already dead, so these templates are inlined in the HTML and never read from
  // here at runtime. Only pre-existing keys stay in this table; the 17 keys #104 added
  // (outdated-engine lead / five env fields / copy + truncation hints) were defined-but-unused
  // (check-i18n R4) and are gone, with a verbatim reference copy in
  // tests/fixtures/compat-boot/compat-boot-copy.mjs. Add new fallback copy to the COPY table in
  // src/index.html plus that fixture, **not** here.
  compatBootTitle: 'This page could not start',
  compatBootLead: 'This page needs a newer Android System WebView (or browser) to open properly.',
  compatBootMissing: 'Missing runtime features: {apis}',
  compatBootRuntimeError: 'A script error stopped this page from starting.',
  compatBootTimeout: 'The page script did not start within 12 seconds (outdated engine or failed to load).',
  compatBootHowTo:
    'To update: open your app store, search for "Android System WebView" and update it, then reopen this app.',
  compatBootFooter: 'If it still fails after updating, report the engine version above with a screenshot of this page.',
  // The "unreachable" tier for URL imports (issue #18): the device has a network but cannot reach
  // the import service (DNS failure / no route / link dropped mid-switch). It must not reuse the
  // offline wording — telling users to check a connection that is actually fine sends them nowhere.
  // Payment timeline for orders and card keys (issue #189). Appended only; existing entries stay untouched.
  // Card trail lookup (#325): the entry sits on the card block; the sheet only queries your own cards
  // ---------------------------------------------------------------------------
  // Refactor key skeleton (prep for #487): sign-in/sign-up, account and consumption,
  // card-key redemption, invites, email binding. Only new keys here; existing text above is untouched.
  // These keys have no caller until the UI lands, which is expected and registered in
  // scripts/check-i18n.mjs ORPHAN_BASELINE.
  // ---------------------------------------------------------------------------

  // Sign-in / sign-up (sub2api /api/v1/auth)
  accountConsumeGroupSource: 'Model source',
  /** #161 built-in claim (baseline `92b87a24:src/i18n/en.ts:1193-1200`) */
  settingsSourceStatusClaiming: 'Claiming…',
  settingsSourceRetry: 'Retry',
  settingsSourceClaimNeedLogin: 'The built-in service credential is claimed after sign-in — please sign in or sign up.',
  settingsSourceClaimNeedLoginAction: 'Sign in',
  settingsManagedKeyClaimFailed: 'Claim failed: {message}',
  accountConsumeWallet: 'My wallet',
  accountConsumeModelPricing: 'Model pricing',
  modelPricingPerCallBadge: 'Per call',
  modelPricingInputHeader: 'Input / 1M',
  modelPricingOutputHeader: 'Output / 1M',
  modelPricingOfficialLabel: 'List',
  modelPricingCurrentLabel: 'Now',
  modelPricingPerCallPriceTemplate: '{price}/call',
  modelPricingUnitFootnote: 'Unit: CNY (¥) / 1M tokens; per-call models are billed per request',
  modelPricingLoading: 'Loading live model pricing…',
  modelPricingEmpty: 'No model pricing available right now',
  modelPricingLoadFailed: 'Failed to load model pricing: {detail}',
  modelPricingUnconfigured: 'Model pricing endpoint is not configured',
  modelPricingRetry: 'Retry',
  /** #170：账户与消费 / 账号页按基准 `AccountConsumePage.tsx` 的同名键补齐（值取基准原文） */
  accountConsumeTabAccount: 'Account',
  accountConsumeAccountId: 'Account ID',
  accountConsumeBindEmail: 'Linked email',
  accountConsumeLoginMethodEmail: 'Email',
  accountConsumeSignedOutCta: 'Log in / Sign up',
  accountConsumeSourceBuiltin: 'Built-in service',
  accountConsumeSourceThird: 'Third-party service',
  accountConsumeSourceOfficial: 'DeepSeek official service',
  accountConsumeSourceAnthropic: 'Anthropic-compatible service',
  accountConsumeSourceKeyInvalid: 'Invalid API key — check it and try again',
  accountConsumeSourcePickHint: 'Pick a source and press Save; the app uses it right away',
  accountConsumeLoginMethod: 'Sign-in method',
  profileAccountId: 'Account ID',
  sub2authPassword: 'Password',
  sub2authConfirmPassword: 'Confirm password',
  sub2authLogin: 'Log in',
  sub2authRegister: 'Sign up',
  sub2authForgotPassword: 'Forgot password',
  sub2authSendCode: 'Send verification code',
  /** Countdown placeholder: {seconds} comes from the server cooldown, never hardcoded */
  sub2authCodeSent: 'Code sent, resend in {seconds}s',
  sub2authCodeInvalid: 'Incorrect verification code',
  sub2authEmailInvalid: 'Invalid email address',
  sub2authCredentialInvalid: 'Incorrect account or password',
  sub2authLoginFailed: 'Login failed, try again',
  sub2authNetworkError: 'Network error, check your network and retry',
  sub2authLogout: 'Log out',
  sub2authSwitchAccount: 'Switch account',
  sub2authRegisterSuccess: 'Account created',
  sub2authTwoFactorHint: 'Two-factor authentication is on, enter the 6-digit code from your authenticator app',

  // Account and consumption (dollar amounts are shown exactly as the backend returns them, never converted)
  consumeBalance: '${amount}',
  consumeBalanceApprox: 'About {amount}',
  consumeUsage: 'Usage',
  consumeUsageToday: 'Usage today',
  consumeUsageMonth: 'Usage this month',
  consumeCreateKey: 'Create Key',
  consumeKeyList: 'Key list',
  consumeKeyName: 'Key name',
  consumeKeyExpiresAt: 'Expires at',
  consumeKeyStatus: 'Status',
  consumeKeyStatusActive: 'Enabled',
  consumeKeyStatusInactive: 'Disabled',
  consumeCopyKey: 'Copy Key',
  consumeKeyCopied: 'Key copied',
  consumeDeleteKey: 'Delete Key',
  consumeDeleteConfirm: 'This cannot be undone. Delete this Key?',
  // Shared by the wallet panels: tab names, history copy and the generic "loading" line (keys that the
  // migration dropped, baseline `92b87a24:src/i18n/en.ts:1205-1207` / `:1388`)
  accountConsumeHistoryMore: 'Load more',
  consumeLoadingMore: 'Loading…',
  /** #R3 漏报修补：同 zh，按基准 92b87a24:src/i18n/en.ts:1401 的原文案补回 */
  consumeNeedLogin: 'Your session expired, please log in again',

  // Card-key redemption (keeps the existing "card key" wording, see #482)
  consumeRedeemTitle: 'Redeem card key',
  consumeRedeemPlaceholder: 'Enter the card key',
  /** Used while checking the redeem history after a timeout: never invite a second submit */
  consumeRedeemConfirming: 'Checking the redemption result, do not submit again',
  consumeRedeemSuccess: 'Redeemed',
  consumeRedeemCodeUsed: 'This card key was already used',
  consumeRedeemCodeInvalid: 'Invalid card key',

  // Copy for the "load failed" block on the cards page (#144 diff c). Verbatim from the baseline
  // `src/i18n/en.ts:1322-1335` `consumeErr*` block: this screen shows only `error.i18nKey`, never the
  // server's English sentence (baseline `#484 §4 item 4`). The rate-limit sentence carries
  // `{seconds}` (from `Retry-After`), which the mobile wallet error body does not have, so rate
  // limiting falls back to `consumeErrUnknown` instead of showing the user a placeholder.
  consumeErrInvalidResponse:
    'The server sent data we could not read. Try again later, and tell us if it keeps happening.',

  // Invites (sub2api aff; the invitation code can only be set once, at sign-up)
  inviteTitle: 'My invites',
  inviteCode: 'Invitation code',
  inviteCopyCode: 'Copy invitation code',
  inviteCount: 'Invited users',
  inviteRebateBalance: 'Rebate balance',
  inviteFull: 'Your invitation slots are full. You cannot invite more users for now',
  inviteRebateFrozen: '{amount} of it is frozen',
  inviteTransfer: 'Transfer to balance',
  inviteTransferring: 'Transferring…',
  inviteTransferDone: 'Transferred to your balance',
  inviteTransferFailed: 'Transfer failed. Try again later',
  inviteCodeInvalid: 'Invalid invitation code',
  inviteDisabled: 'Invites are not available',

  // Fill in an inviter after sign-in (#183; same keys and copy as baseline 92b87a24)
  inviteBindLabel: "Inviter's invitation code",
  inviteBindPlaceholder: 'Enter invitation code',
  inviteBindSubmit: 'Submit',
  inviteBindSubmitting: 'Submitting…',
  inviteBindHint: "Enter the code of the person who invited you. It can only be set once and cannot be changed afterwards",
  inviteBindDone: 'Inviter linked',
  inviteBindDoneHint: 'The invitation is recorded and cannot be changed',
  inviteBindErrFormat: 'The code must be 4–32 letters, digits, underscores or hyphens',
  inviteBindErrInvalid: 'Invalid invitation code. Check it and try again (you cannot use your own code)',
  inviteBindErrFull: 'This inviter has no invitation slots left. Try a different code',
  inviteBindErrDisabled: 'Invites are not available yet',
  inviteBindErrUnauthorized: 'Your session has expired. Sign in again and retry',
  inviteBindErrRateLimited: 'Too many attempts. Try again later',
  inviteBindErrFailed: 'Could not link the inviter. Try again later',

  // Email binding (sub2api account-bindings)
  emailBindCodeSent: 'Code sent',
  emailBindSuccess: 'Email bound',
  emailBindUnbindSuccess: 'Email unbound',
  emailBindFailed: 'Binding failed, try again later',

  // Local snapshot restore (closing out the W6-B entry): every string goes through the catalog like the rest of the UI.
  // Failure copy is produced as a translation key by `components/settings/restoreEntry.ts` (same shape as
  // `BackupError`); `detail` only rides along as a placeholder holding the raw error text.
  // Archive passphrase field (W6-B `ArchivePassphraseField` call sites): the component holds no copy
  // of its own; label and hint are injected by the caller through t().
  ...w14_02En,
  ...w14_03En,
  ...w14_04En,
  ...w14_05En,
  ...w17_lane5En,
  ...w17_lane4En,
  ...w17Lane6En,
  ...consumeContractEn,
  ...mobileChatCopyEn,
  ...wave2UnifyEn,
} satisfies Record<keyof typeof zh, string>
