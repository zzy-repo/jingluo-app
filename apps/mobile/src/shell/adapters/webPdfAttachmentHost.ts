/**
 * Web 端 PDF 文本层解析宿主（实现 `@jingluo/attachment-sdk/ports` 的 `NativeAttachmentHost`）。
 *
 * 设计要点：
 *  1. 仅声明 `formats: ['pdf']`，让 DOCX / DOC / TXT / MD 继续走 `@jingluo/infrastructure/parsers` 纯 TS 解析；
 *  2. 动态按需加载 `pdfjs-dist`，首屏零体积负担；
 *  3. 完整复刻旧版 `zzy-repo/jingluo-app` 经真机验收的几何行聚类算法（按基线 y 降序、x 升序恢复阅读顺序，
 *     CJK 相邻不补空格，英文单词按字号间隙补空格，逐页添加 `[第N页]` 锚点）；
 *  4. 严格遵循预算与失败分类：缺 `%PDF-` 报 `corrupt`，含 `/Encrypt` 或口令保护报 `encrypted`，
 *     纯扫描无文本层报 `unsupported`，运行期未安装 `pdfjs-dist` 如实报 `no-capability`。
 */
import type {
  NativeAttachmentHost,
  NativeParseRequest,
  NativeParseResult,
} from '@jingluo/attachment-sdk/ports'
import { looksEncryptedPdf } from '@jingluo/infrastructure/parsers'

const ASCII_PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d] as const // "%PDF-"
const HEADER_SCAN_BYTES = 1024
const MAX_PDF_PAGES = 500
const MIN_AVG_CHARS_PER_PAGE = 12
const MIN_LINE_TOLERANCE = 1
const SPACE_GAP_RATIO = 0.25
const CJK_CHAR = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/

type LayoutItem = {
  readonly text: string
  readonly x: number
  readonly end: number
  readonly y: number
  readonly size: number
}

export interface PdfJsPageLike {
  getTextContent(): Promise<{ readonly items?: readonly unknown[] }>
  cleanup?(): void
}

export interface PdfJsDocumentLike {
  readonly numPages: number
  getPage(pageNumber: number): Promise<PdfJsPageLike>
  destroy?(): Promise<void> | void
}

export interface PdfJsModuleLike {
  readonly version?: string
  readonly GlobalWorkerOptions?: { workerSrc?: string }
  getDocument(params: {
    readonly data: Uint8Array
    readonly disableWorker?: boolean
    readonly disableFontFace?: boolean
    readonly isEvalSupported?: boolean
    readonly useSystemFonts?: boolean
  }): { readonly promise: Promise<PdfJsDocumentLike> }
}

const hasPdfHeader = (bytes: Uint8Array): boolean => {
  const limit = Math.min(HEADER_SCAN_BYTES, bytes.byteLength) - ASCII_PDF_HEADER.length
  for (let i = 0; i <= limit; i += 1) {
    let match = true
    for (let j = 0; j < ASCII_PDF_HEADER.length; j += 1) {
      if (bytes[i + j] !== ASCII_PDF_HEADER[j]) {
        match = false
        break
      }
    }
    if (match) return true
  }
  return false
}

const toFinite = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

const toLayoutItem = (raw: unknown): LayoutItem | null => {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown }
  if (typeof item.str !== 'string' || item.str.length === 0) return null
  const transform = Array.isArray(item.transform) ? item.transform : []
  const x = toFinite(transform[4])
  const y = toFinite(transform[5])
  const size = Math.abs(toFinite(transform[3])) || toFinite(item.height) || MIN_LINE_TOLERANCE * 10
  const width = toFinite(item.width)
  return { text: item.str, x, end: x + width, y, size }
}

const needsSpace = (previous: LayoutItem, next: LayoutItem): boolean => {
  const gap = next.x - previous.end
  if (gap <= next.size * SPACE_GAP_RATIO) return false
  const left = previous.text.charAt(previous.text.length - 1)
  const right = next.text.charAt(0)
  if (/\s/u.test(left) || /\s/u.test(right)) return false
  return !CJK_CHAR.test(left) && !CJK_CHAR.test(right)
}

const joinLine = (items: readonly LayoutItem[]): string => {
  const sorted = [...items].sort((a, b) => a.x - b.x)
  let line = ''
  let previous: LayoutItem | null = null
  for (const item of sorted) {
    if (previous && needsSpace(previous, item)) {
      line += ' '
    }
    line += item.text
    previous = item
  }
  return line.replace(/[ \t]+$/u, '')
}

export const pdfTextItemsToLines = (items: readonly unknown[] | undefined): string[] => {
  if (!items || items.length === 0) return []
  const layout: LayoutItem[] = []
  for (const raw of items) {
    const item = toLayoutItem(raw)
    if (item !== null) layout.push(item)
  }
  if (layout.length === 0) return []
  layout.sort((a, b) => (a.y === b.y ? a.x - b.x : b.y - a.y))

  const lines: string[] = []
  let current: LayoutItem[] = []
  let currentY = 0
  const flush = (): void => {
    if (current.length === 0) return
    const line = joinLine(current)
    if (line !== '') lines.push(line)
    current = []
  }

  for (const item of layout) {
    if (current.length === 0) {
      current = [item]
      currentY = item.y
      continue
    }
    const first = current[0]
    const tolerance = Math.max(MIN_LINE_TOLERANCE, Math.min(item.size, first ? first.size : item.size) * 0.5)
    if (Math.abs(item.y - currentY) <= tolerance) {
      current.push(item)
      continue
    }
    flush()
    current = [item]
    currentY = item.y
  }
  flush()
  return lines
}

const defaultLoadPdfJs = async (): Promise<PdfJsModuleLike | null> => {
  try {
    const mod = (await import('pdfjs-dist')) as unknown as PdfJsModuleLike & { default?: PdfJsModuleLike }
    return typeof mod.getDocument === 'function' ? mod : (mod.default ?? null)
  } catch {
    return null
  }
}

export interface WebPdfAttachmentHostOptions {
  readonly loadPdfJs?: () => Promise<PdfJsModuleLike | null>
  readonly maxPages?: number
}

export const createWebPdfAttachmentHost = (
  options: WebPdfAttachmentHostOptions = {},
): NativeAttachmentHost => {
  const loadPdfJs = options.loadPdfJs ?? defaultLoadPdfJs
  const maxPages = options.maxPages ?? MAX_PDF_PAGES

  return {
    engineVersion: 'pdf=pdfjs-web-1',
    formats: ['pdf'],
    async parse(request: NativeParseRequest, signal?: AbortSignal): Promise<NativeParseResult> {
      if (signal?.aborted) {
        return { ok: false, code: 'cancelled' }
      }
      if (!hasPdfHeader(request.bytes)) {
        return { ok: false, code: 'corrupt', detail: { reason: 'missing-pdf-header' } }
      }
      if (looksEncryptedPdf(request.bytes)) {
        return { ok: false, code: 'encrypted', detail: { reason: 'pdf-encrypt-flag' } }
      }

      const pdfjs = await loadPdfJs()
      if (pdfjs === null || typeof pdfjs.getDocument !== 'function') {
        return { ok: false, code: 'no-capability', detail: { reason: 'pdfjs-not-available' } }
      }

      let doc: PdfJsDocumentLike | null = null
      try {
        const copy = new Uint8Array(request.bytes.byteLength)
        copy.set(request.bytes)
        doc = await pdfjs.getDocument({
          data: copy,
          disableWorker: true,
          disableFontFace: true,
          isEvalSupported: false,
          useSystemFonts: true,
        }).promise

        if (doc.numPages <= 0) {
          return { ok: false, code: 'corrupt', detail: { reason: 'zero-pages' } }
        }
        if (doc.numPages > maxPages) {
          return {
            ok: false,
            code: 'too-large',
            detail: { pages: doc.numPages, maxPages },
          }
        }

        const sections: string[] = []
        const warnings: string[] = []
        let totalChars = 0
        let extractedBodyChars = 0

        for (let pageNo = 1; pageNo <= doc.numPages; pageNo += 1) {
          if (signal?.aborted) {
            return { ok: false, code: 'cancelled' }
          }
          const page = await doc.getPage(pageNo)
          try {
            const textContent = await page.getTextContent()
            const lines = pdfTextItemsToLines(textContent.items)
            if (lines.length === 0) continue
            const pageBody = lines.join('\n')
            extractedBodyChars += pageBody.length
            const block = `[第${pageNo}页]\n${pageBody}`
            if (totalChars + block.length > request.maxChars) {
              const remaining = Math.max(0, request.maxChars - totalChars)
              if (remaining > 0) {
                sections.push(block.slice(0, remaining))
                totalChars += remaining
              }
              warnings.push(`正文达到 ${request.maxChars} 字符预算上限，已在第 ${pageNo} 页截断`)
              break
            }
            sections.push(block)
            totalChars += block.length + 2
          } finally {
            page.cleanup?.()
          }
        }

        const avgChars = extractedBodyChars / Math.max(1, doc.numPages)
        if (extractedBodyChars === 0 || (doc.numPages >= 2 && avgChars < MIN_AVG_CHARS_PER_PAGE)) {
          return {
            ok: false,
            code: 'unsupported',
            detail: { reason: 'pdf-no-text-layer', pages: doc.numPages },
          }
        }

        return {
          ok: true,
          format: 'pdf',
          text: sections.join('\n\n'),
          warnings,
        }
      } catch (error) {
        const errName = (error as { name?: unknown } | null)?.name
        const errMsg = error instanceof Error ? error.message : String(error)
        if (errName === 'PasswordException' || /password|encrypt/i.test(errMsg)) {
          return { ok: false, code: 'encrypted', detail: { reason: 'password-protected' } }
        }
        return { ok: false, code: 'corrupt', detail: { reason: errMsg.slice(0, 120) } }
      } finally {
        try {
          await doc?.destroy?.()
        } catch {
          // Ignore cleanup errors
        }
      }
    },
  }
}
