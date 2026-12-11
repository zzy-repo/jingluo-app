/**
 * F04 models —— 模块唯一公开入口（D01：外部只能从这里 import）。
 *
 * 公开能力：`listSources` / `probe` / `select` / `resolveCapabilities`（+ 当前选择读取）。
 * 数据归属见 README.md：渠道事实与能力矩阵归 `providers.ts` / `config/`，凭证真值归安全存储，
 * 本模块只拥有「当前选择」这一份事实和四个判定规则。
 */
export { ModelsError, type ModelsErrorCode } from './domain/errors.js'
export type { ModelSelection, SourceFacts, SourceId } from './domain/sourceFacts.js'
export type {
  CredentialsPort,
  ModelsDeps,
  ProbeRequest,
  ProbeTransportPort,
  ProbeTransportResult,
  ProviderCatalogPort,
  SelectionStorePort,
} from './ports/index.js'
export { createModelsFake, type ModelsFake } from './ports/fake.js'
export { listSources, type SourceSummary } from './application/listSources.js'
export { probe, type ProbeInput, type ProbeOutcome } from './application/probe.js'
export { currentSelection, select, type SelectInput } from './application/select.js'
export {
  capabilityOf,
  resolveCapabilities,
  type CapabilitySnapshot,
} from './application/resolveCapabilities.js'
export { resolveTarget, type ResolvedTarget, type TargetRequest } from './application/target.js'

// W13-03：内置服务托管 Key 对齐 / 三行手风琴 / 第三方协议自动适配（纯领域逻辑，无 UI）
export type {
  AlignInput,
  AlignPlan,
  AlignTrigger,
  ManagedKeyEvent,
  ManagedKeyPhase,
  ManagedKeyState,
  ManagedKeyView,
} from './domain/managedKey.js'
export {
  MANAGED_KEY_MAX_ISSUE_ATTEMPTS,
  MANAGED_KEY_TAIL_LENGTH,
  MANAGED_KEY_TAIL_MASK,
  initialManagedKeyState,
  managedKeyReducer,
  managedKeyView,
  maskKeyTail,
  maskKeyTailForDisplay,
  planAlign,
  selectCanRetryManagedKey,
  selectIsAligning,
} from './domain/managedKey.js'

export type {
  AccordionEvent,
  AccordionState,
  SourceDraft,
  SourceRowId,
  SourceRowMeta,
  SourceRowView,
  SubPageView,
} from './domain/sourceAccordion.js'
export {
  EMPTY_DRAFT,
  SOURCE_ROWS,
  SOURCE_ROW_ORDER,
  accordionReducer,
  draftOf,
  initialAccordionState,
  isSourceRowId,
  rowsView,
  showKeySection,
  sourceMetaOf,
  subPageOf,
} from './domain/sourceAccordion.js'

export type {
  ModelProtocol,
  ProbeCommitInput,
  ProbeCommitResult,
  ProbeDecision,
  ProbePolicyInput,
  ProbeSurface,
  ProtocolDetectInput,
  ProtocolDetectResult,
  ProtocolDraft,
  ProtocolSlot,
  ProtocolTier,
} from './domain/protocolDetect.js'
export {
  ANTHROPIC_HOST_MARKER,
  CLAUDE_MODEL_PREFIX,
  DEFAULT_PROTOCOL,
  EMPTY_SLOT,
  PROBE_TIMEOUT_MS,
  applyProtocolChange,
  commitProbeResult,
  detectProtocol,
  detectProtocolWithReason,
  editSlot,
  hostOfBaseUrl,
  initialProtocolDraft,
  normalizeBaseUrl,
  probePolicy,
  slotOf,
} from './domain/protocolDetect.js'
