# `@jingluo/account`

平台无关的账号域核心包，提供 epoch 会话状态机、纯函数 selector、UTF-8 字节上限安全会话存储、sub2api 三形态错误解析、双通道鉴权传输器、sub2api 账号网关与账号服务。

## 负责人

- 账号与认证域（Account & Session Core）

## 公开 API

- 入口 `.`（`./src/index.ts`）：
  - 类型：`AccountPhase`, `AccountIdentity`, `TokenSlot`, `ModelKeySlot`, `AuthTokens`, `StoredSession`, `SessionSnapshot`, `AccountErrorKind`, `AccountErrorBody`, `AccountResult`, `RefreshOutcome`, `SessionChangeEvent`, `PublicSettings`, `UserProfileUsd`, `ApiKeyRecord`, `LoginInput`, `RegisterInput`, `TwoFactorInput`, `ResetPasswordInput`
  - 状态机纯函数：`createInitialSnapshot`, `emptyModelKeySlot`, `beginTransition`, `isStaleEpoch`, `applySignedIn`, `applySwitchedIn`, `applyTokenRefresh`, `applyIdentity`, `applyFailure`, `applySignedOut`, `applyModelKey`, `ApplyOutcome`
  - Selector：`selectAccountId`, `selectSessionFingerprint`, `selectCacheNamespace`, `selectIsSignedIn`, `selectAccessToken`, `selectRefreshToken`, `selectModelKey`, `selectTokenRemainingMs`, `selectNeedsRefresh`, `selectSessionSummary`, `selectTokenSlot`, `SessionSummary`
  - 安全会话存储：`DEFAULT_MAX_SESSION_BYTES`, `utf8ByteLength`, `SessionPayloadTooLargeError`, `createSecureSessionStore`, `SecureSessionStoreOptions`
  - 错误解析：`SUB2API_ERROR_I18N_MAP`, `parseSub2ApiError`, `Sub2ApiErrorKind`, `Sub2ApiErrorMappingEntry`, `Sub2ApiNormalizedError`
  - 鉴权传输器：`createAuthenticatedTransport`, `AuthChannel`, `AuthRequestOptions`, `AuthenticatedTransport`, `AuthenticatedTransportDeps`, `RetryPolicy`, `TimeoutKind`, `TransportFailure`, `TransportResult`
  - sub2api 账号网关：`createSub2ApiAuthGateway`, `Sub2ApiAuthGateway`, `Sub2ApiAuthGatewayDeps`, `GatewayOutcome`, `InvitationValidationResult`, `AffiliateInfo`, `ListKeysQuery`, `CreateKeyInput`, `UpdateKeyInput`
  - 账号核心服务：`createAccountsService`, `AccountsService`, `AccountsServiceDeps`
- 子入口 `./ports`（`./src/ports.ts`）：
  - `CancelSignal`, `CancelScope`, `createCancelScope`, `HttpRequest`, `HttpResponse`, `HttpOutcome`, `HttpClientPort`, `SecureKvPort`, `SessionStorePort`, `AccountCachePort`, `ClockPort`, `AuthSessionProvider`

## 数据归属

- 内存中仅持有一份不可变 `SessionSnapshot`（token 槽与 modelKey 槽分离，按 `epoch` 防止旧代写回）。
- 持久化通过 `SecureKvPort` 使用以下独立命名空间：
  - `jingluo:acct:v1:index`：按 LRU 排列的已登录 `accountId` 列表（最近活跃在末尾）
  - `jingluo:acct:v1:session:<accountId>`：单账号 `StoredSession` JSON（UTF-8 上限默认 2048 字节）
  - `jingluo:acct:v1:modelkey:<accountId>`：单账号用户自备模型 Key（与会话生命周期独立，`dropSession` 不删除）

## 依赖白名单

- 允许依赖：`packages/app-config`（纯运行时配置）
- 禁止依赖：`src/*`、`apps/*`、`packages/billing`、`packages/ui-native`
- 运行时零第三方依赖，零 DOM / Node / React / Expo / Capacitor 全局依赖（`tsconfig.json` 收紧为 `lib: ["ESNext"]`, `types: []`）。

## 测试映射

| 模块 | 测试文件 | 覆盖重点 |
| --- | --- | --- |
| `src/pure/sessionMachine.ts`、`src/pure/selectors.ts` | `src/__tests__/sessionMachine.test.ts` | `applySignedOut` 原子递增 epoch 并清零归属、`applySignedIn` 递增 epoch 与 modelKey 隔离、`applyTokenRefresh` 拒绝旧 epoch、selector 边界 |
| `src/store/secureSessionStore.ts` | `src/__tests__/secureSessionStore.test.ts` | UTF-8 字节计数（ASCII / 2B / 3B CJK / 4B Emoji 代理对）、CJK 超 2048 UTF-8 字节拒写、LRU 排序、`dropSession` 不误删他号与 modelKey |
| `src/errors.ts` | `src/__tests__/errorEnvelope.test.ts` | sub2api 三形态错误信封解析、优先级判序、429 `Retry-After`、零英文 `message` 泄露 |
| `src/transport/authTransport.ts` | `src/__tests__/authTransport.test.ts` | JWT / API Key 双通道隔离、`?key=` fail-closed、并发 401 单飞刷新、`onSessionLost` 去重与离线容错、重试策略 |
| `src/gateway/sub2apiAuthGateway.ts`、`src/service.ts` | `src/__tests__/accountIntegration.test.ts` | S3 登出/切号零串号、Review Focus #3 刷新期切号 epoch 丢弃、端到端 401 单飞刷新与 `onSessionLost` 原子清理、sub2api 契约校验（公开设置/缺失余额为 `null`/`quota:0` 不限/注册无 `deviceId`/404 删除幂等/2FA/全局吊销） |
