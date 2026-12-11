export type {
  AccountErrorBody,
  AccountErrorKind,
  AccountIdentity,
  AccountPhase,
  AccountResult,
  ApiKeyRecord,
  AuthTokens,
  LoginInput,
  ModelKeySlot,
  PublicSettings,
  RefreshOutcome,
  RegisterInput,
  ResetPasswordInput,
  SessionChangeEvent,
  SessionSnapshot,
  StoredSession,
  TokenSlot,
  TwoFactorInput,
  UserProfileUsd,
} from './types.js'

export {
  createCancelScope,
  type AccountCachePort,
  type AuthSessionProvider,
  type CancelScope,
  type CancelSignal,
  type ClockPort,
  type HttpClientPort,
  type HttpOutcome,
  type HttpRequest,
  type HttpResponse,
  type SecureKvPort,
  type SessionStorePort,
} from './ports.js'

export {
  applyFailure,
  applyIdentity,
  applyModelKey,
  applySignedIn,
  applySignedOut,
  applySwitchedIn,
  applyTokenRefresh,
  beginTransition,
  createInitialSnapshot,
  emptyModelKeySlot,
  isStaleEpoch,
  type ApplyOutcome,
} from './pure/sessionMachine.js'

export {
  selectAccessToken,
  selectAccountId,
  selectCacheNamespace,
  selectIsSignedIn,
  selectModelKey,
  selectNeedsRefresh,
  selectRefreshToken,
  selectSessionFingerprint,
  selectSessionSummary,
  selectTokenRemainingMs,
  selectTokenSlot,
  type SessionSummary,
} from './pure/selectors.js'

export {
  DEFAULT_MAX_SESSION_BYTES,
  SessionPayloadTooLargeError,
  createSecureSessionStore,
  utf8ByteLength,
  type SecureSessionStoreOptions,
} from './store/secureSessionStore.js'

export {
  SUB2API_ERROR_I18N_MAP,
  parseSub2ApiError,
  type Sub2ApiErrorKind,
  type Sub2ApiErrorMappingEntry,
  type Sub2ApiNormalizedError,
} from './errors.js'

export {
  createAuthenticatedTransport,
  createClientRequestId,
  extractRequestIdFromHeaders,
  readHeaderCaseInsensitive,
  type AuthChannel,
  type AuthRequestOptions,
  type AuthenticatedTransport,
  type AuthenticatedTransportDeps,
  type RetryPolicy,
  type TimeoutKind,
  type TransportFailure,
  type TransportResult,
} from './transport/authTransport.js'

export {
  createSub2ApiAuthGateway,
  type AffiliateInfo,
  type CreateKeyInput,
  type GatewayOutcome,
  type InvitationValidationResult,
  type ListKeysQuery,
  type Sub2ApiAuthGateway,
  type Sub2ApiAuthGatewayDeps,
  type UpdateKeyInput,
} from './gateway/sub2apiAuthGateway.js'

export {
  createAccountsService,
  type AccountsService,
  type AccountsServiceDeps,
} from './service.js'
