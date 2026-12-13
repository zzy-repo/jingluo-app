declare module '*/presentationScheduler.js' {
  export interface AdaptiveDrainStats {
    readonly receivedChunks: number
    readonly releasedChunks: number
    readonly receivedChars: number
    readonly releasedChars: number
    readonly peakPendingChars: number
    readonly pendingChars: number
    readonly overflowChars: number
    readonly staleChunks: number
    readonly cancelledChars: number
    readonly emittedBatches: number
    readonly totalDrainTicks: number
    readonly maxCharsPerTick: number
    readonly minCharsPerTick: number
    readonly eofToDrainCompleteMs: number | null
    readonly closed: boolean
    readonly finishing: boolean
    readonly mode: 'smooth' | 'immediate'
  }
  export interface PresentationScheduler {
    push(delta: string, identity?: unknown): boolean
    finish(): void
    stop(options?: { readonly flush?: boolean }): void
    fail(error: unknown, options?: { readonly flush?: boolean }): void
    cancel(): void
    releasedText(): string
    stats(): AdaptiveDrainStats
  }
  export function createPresentationScheduler(options: {
    onText: (chunk: string, identity?: unknown, stats?: AdaptiveDrainStats) => void
    onError?: (error: unknown) => void
    onTerminal?: (kind: string, identity: unknown, stats: AdaptiveDrainStats) => void
    readCanonical?: (start: number, end: number) => string
    mode?: 'smooth' | 'immediate'
    identity?: unknown
    isCurrent?: (candidate: unknown) => boolean
    now?: () => number
    setTimer?: (callback: () => void, delay: number) => unknown
    clearTimer?: (timer: unknown) => void
    intervalMs?: number
    maxQueueChars?: number
    maxCharsPerTick?: number
    initialBatchChars?: number
    eofBudgetTicks?: number
  }): PresentationScheduler
}

declare module '*/fenceStream.js' {
  export interface FencePlanItem {
    readonly blockId: string
    readonly segmentIndex: number
    readonly kind: string
    readonly rawText: string
    readonly admitted: boolean
    readonly rejectedCode: string | null
    readonly streamingOpen?: boolean
    readonly telemetry?: {
      readonly strippedScriptCount?: number
      readonly blockedExternalResourceCount?: number
    }
  }
  export interface FenceBlockPlan {
    readonly items: readonly FencePlanItem[]
    readonly blocks: readonly {
      readonly id: string
      readonly revision: number
      readonly type: string
      readonly version: number
      readonly payload: Record<string, unknown>
    }[]
  }
  export function compileGenLabMessage(
    rawText: string,
    options?: {
      readonly idPrefix?: string
      readonly revision?: number
      readonly replyMode?: 'display' | 'mixed' | 'source' | 'ambiguous'
      readonly htmlSanitizeMode?: 'silent' | 'strict'
      readonly presentation?: ReadonlyMap<string, string> | Record<string, string>
    },
  ): FenceBlockPlan
  export function createMessageFenceStream(options?: {
    readonly idPrefix?: string
    readonly replyMode?: 'display' | 'mixed' | 'source' | 'ambiguous'
    readonly streamingOpenHtml?: boolean
    readonly htmlSanitizeMode?: 'silent' | 'strict'
    readonly scanMode?: 'incremental' | 'full'
    readonly presentation?: ReadonlyMap<string, string> | Record<string, string>
  }): {
    append(delta: string): { readonly text: string; readonly appended: number }
    flush(): { readonly text: string; readonly extraction: unknown }
    plan(revision: number): FenceBlockPlan
    text(): string
    reset(): void
  }
}

declare module '*/richMessageFences.js' {
  export function bufferStreamingOpenHtml(rawBody: string): {
    readonly source: string
    readonly hasUnclosedStyle: boolean
    readonly rawStyleBufferedChars: number
  }
  export function previewDocument(
    type: string,
    source: string,
    options?: { readonly mode?: 'silent' | 'strict' },
  ): {
    readonly html?: string
    readonly images?: readonly unknown[]
    readonly diagnostic?: string | null
    readonly nativeSvg?: { readonly intrinsicWidth?: number; readonly ratio: number } | null
    readonly telemetry?: { readonly strippedScriptCount: number; readonly blockedExternalResourceCount: number }
  }
}

declare module '*/messageDocumentSource.js' {
  export const MESSAGE_SOURCE_WINDOW_MIN: number
  export function createMessageDocumentSource(options: {
    readonly scopeKey?: string
    readonly documentId: string
    readonly epoch: string
    readonly initialBlocks?: readonly unknown[]
    readonly initialRevision?: number
  }): {
    readonly key: { readonly scopeKey: string; readonly documentId: string }
    load(request?: Record<string, unknown>): Promise<Record<string, unknown>>
    subscribe(listener: (patch: Record<string, unknown>) => void): () => void
    commitBlocks(nextBlocks: readonly Record<string, unknown>[], options?: { readonly flush?: boolean }): unknown
    getBlocks(): readonly Record<string, unknown>[]
    getRevision(): number
  }
}

declare module '*/admission.mjs' {
  export function isAdmittedControlledDocument(value: unknown): boolean
}

declare module '*/images.mjs' {
  export function bindControlledImages(
    document: unknown,
    authorizeImage: unknown,
    signal: AbortSignal,
  ): Promise<{ readonly html?: string; readonly hasAuthorizedImage?: boolean; readonly release?: () => void } | null>
}

declare module '*/runtime.mjs' {
  export function measureReply(raw: string, token: number, width: number): number | null
  export function imageReply(raw: string, token: number): { readonly width: number; readonly height: number } | null
  export function renderDocument(
    fragment: string,
    token: number,
    hasAuthorizedImage?: boolean,
    reportLayout?: boolean,
    theme?: 'light' | 'dark',
  ): string | null
  export function createHeightCache(limit?: number): {
    get(key: string): number | undefined
    set(key: string, height: number): void
  }
}

declare module '*/webview-policy.mjs' {
  export const controlledPreviewWebViewProps: Record<string, unknown>
  export const allowControlledPreviewNavigation: (request: { readonly url?: string }) => boolean
}

declare module '*/math-mermaid/index.js' {
  export const MATH_ROUTE: {
    readonly DEEPSEEK_BEAUTY: string
    readonly NATIVE_FAST: string
    readonly KATEX_STANDARD: string
    readonly SOURCE_FALLBACK: string
  }
  export function createMathBridge(options?: Record<string, unknown>): {
    decide(node: Record<string, unknown>): {
      readonly route: string
      readonly markup?: string
      readonly rawLatex?: string
      readonly diagnosticCode?: string
    }
    buildHostProps(node: Record<string, unknown>, decision: Record<string, unknown>, options?: Record<string, unknown>): Record<string, unknown>
  }
  export function createMermaidStage(host: unknown, options?: Record<string, unknown>): Record<string, any>
}

declare module '*/inline-math-flow.mjs' {
  export function collectInlineMathFlow(node: Record<string, unknown>): readonly Record<string, unknown>[] | null
}

declare module '*/math-host-manager.js' {
  export function getMathHostManager(): {
    activeBatch(): unknown
    activeBatchDocument(): unknown
    subscribe(listener: () => void): () => void
    peek(request: Record<string, unknown>): unknown
    retain(request: Record<string, unknown>): () => void
    markMounted(batchId: number): void
    handleHostError(code: string, batchId?: number): void
    handleMessage(raw: unknown, batchId?: number): unknown
  }
}

declare module '*/math-work-host.js' {
  export function injectLockedMathEngine(html: string, engineText?: string): string
}

declare module '*/mermaid-stage.js' {
  export function createMermaidStage(host: unknown, options?: Record<string, unknown>): Record<string, any>
  export function parseGraphicsHostMessage(raw: string): {
    readonly ok: boolean
    readonly progress?: boolean
    readonly diagnosticCode?: string
  }
  export function verifyLockedMermaidAsset(options?: { readonly requireLoaded?: boolean }): {
    readonly ok: boolean
    readonly reasons: readonly string[]
  }
}

declare module '*/offline-assets-loader.js' {
  export function isMathAssetsReady(): boolean
  export function isMermaidAssetReady(): boolean
  export function preloadMathAssets(): Promise<boolean>
  export function preloadMermaidAsset(): Promise<string>
}

declare module '*/math-vector-native.js' {
  export function MathVectorFigure(props: Record<string, unknown>): any
}

declare module '*/shared-worker-slot.js' {
  export function nativeSlotTestId(prefix: string, id: number): string
  export function useNativeWebViewSlot(enabled: boolean, role: 'viewer' | 'worker', identity: unknown): number | null
  export function useSharedViewerSlot(enabled: boolean): boolean
  export function useSharedWorkerSlot(enabled: boolean): boolean
}

declare module '*/webview-budget.js' {
  export const WEBVIEW_KIND: {
    readonly MATH_STATIC: string
    readonly MATH_TYPESET_HOST: string
    readonly RICH_HOST_STATIC: string
    readonly GRAPHICS_WORK_HOST: string
    readonly GRAPHICS_VIEWER: string
  }
}

declare module '*/webview-budget-react.js' {
  export function useWebviewBudget(kind: string, token: unknown, enabled?: boolean): void
}

declare module '*/webview-event-port.mjs' {
  export function dispatchMathReply(host: unknown, raw: unknown, batchId?: number): unknown
}

declare module '*/chat-graphics-policy.mjs' {
  export const chatGraphicsRoute: Record<string, unknown>
  export const GRAPHICS_ENVELOPE_LIMIT: number
  export const isolatedGraphicsProps: Record<string, unknown>
  export function createGraphicCacheIndex(host: unknown): {
    get(request: Record<string, unknown>): unknown
    remember(request: Record<string, unknown>, result: Record<string, unknown>): void
  }
  export function currentGraphicViewer(viewer: unknown, identity: unknown, state: Record<string, unknown>): unknown
}

declare module '*/normal-chat-graphics-runtime.js' {
  export function setNormalChatGraphicsRuntime(host: unknown, stage: unknown): {
    readonly host: any
    readonly stage: any
    readonly cache: any
  }
  export function getNormalChatGraphicsRuntime(): {
    readonly host: any
    readonly stage: any
    readonly cache: any
  } | null
  export function subscribeNormalChatGraphicsRuntime(
    listener: (runtime: { readonly host: any; readonly stage: any; readonly cache: any } | null) => void,
  ): () => void
}

declare module '*/fitLayoutMath.mjs' {
  export const TABLE_INLINE_MIN_SCALE: number
  export const MERMAID_MAX_INLINE_FIT_RATIO: number
  export const MERMAID_MAX_INLINE_UPSCALE: number
  export function computeFitScale(intrinsicWidth: number, viewportWidth: number, minScale?: number): number
  export function computeContainBox(
    intrinsicWidth: number,
    intrinsicHeight: number,
    maxWidth: number,
    maxHeight: number,
    options?: { readonly minScale?: number; readonly maxScale?: number },
  ): {
    readonly scale: number
    readonly width: number
    readonly height: number
    readonly overflowsWidth: boolean
    readonly overflowsHeight: boolean
  }
  export function computeScaledBox(
    intrinsicWidth: number,
    intrinsicHeight: number,
    viewportWidth: number,
    options?: { readonly minScale?: number; readonly minHeight?: number; readonly maxHeight?: number },
  ): {
    readonly scale: number
    readonly visualWidth: number
    readonly visualHeight: number
    readonly needsHorizontalScroll: boolean
    readonly offsetX: number
    readonly offsetY: number
  }
}

declare module '*/compileMessageBlocks.js' {
  export const MAX_SURFACE_GROUP_BLOCKS: number
  export function compileMessageBlocks(
    messageId: string,
    text: string,
    options?: {
      readonly streaming?: boolean
      readonly revision?: number
      readonly htmlSanitizeMode?: 'silent' | 'strict'
    },
  ): {
    readonly sections: readonly Record<string, any>[]
    readonly blocks: readonly Record<string, any>[]
    readonly items: readonly Record<string, any>[]
  }
}

declare module '@whalefall/renderer/native' {
  export function getProcessRichHostPool(): unknown
  export class GraphicsWorkHost {
    constructor(pool: unknown)
  }
  export function createContentSurface(
    props: Record<string, unknown>,
    config: Record<string, unknown>,
  ): {
    subscribe(listener: () => void): () => void
    mount(): Promise<{ readonly ok: boolean; readonly reasonCode?: string }>
    dispose(): void
    setViewportWidth(width: number): void
    updateProps(next: Record<string, unknown>): void
    getState(): { readonly status: string }
    getTree(): unknown
    getRenderVersion(): number
    getBlockIds(): readonly string[]
    getBlockNode(blockId: string): unknown
    getSliceRowItems(): readonly {
      readonly flatIndex: number
      readonly blockId: string
      readonly blockIndex: number
      readonly sliceIndex: number
      readonly sliceId: string
      readonly estimatedHeightPx?: number
      readonly inWindow?: boolean
    }[]
  }
  export function toPlatformElement(node: unknown, primitives: Record<string, unknown>): any
}

declare module '*/platformProjectionCache.js' {
  import type { ReactNode } from 'react'
  export function projectCachedPlatformNode(node: unknown, rowPrimitives: object): ReactNode
}

declare module '*/trimTrailingMargin.mjs' {
  export function stripTrailingMarginBottom<T>(node: T): T
}
