import { messages } from './chatI18n.js'

const zh = messages.zh

export const CHAT_COMPACTION_MOUNT_COPY = Object.freeze({
  settingsSectionTitle: zh['mobileChat.compaction.settingsSectionTitle'],
  correction: Object.freeze({
    title: zh['mobileChat.compaction.correction.title'],
    hint: zh['mobileChat.compaction.correction.hint'],
    sectionLabel: zh['mobileChat.compaction.correction.sectionLabel'],
    placeholder: zh['mobileChat.compaction.correction.placeholder'],
    submit: zh['mobileChat.compaction.correction.submit'],
    cancel: zh['mobileChat.compaction.correction.cancel'],
    busy: zh['mobileChat.compaction.correction.busy'],
    emptyDraft: zh['mobileChat.compaction.correction.emptyDraft'],
    saved: zh['mobileChat.compaction.correction.saved'],
    failed: zh['mobileChat.compaction.correction.failed'],
  }),
  status: Object.freeze({
    recompactFailed: zh['mobileChat.compaction.status.recompactFailed'],
  }),
  a11y: Object.freeze({
    correctionDialog: zh['mobileChat.compaction.a11y.correctionDialog'],
    correctionField: zh['mobileChat.compaction.a11y.correctionField'],
    sectionOption: zh['mobileChat.compaction.a11y.sectionOption'],
  }),
})
