/**
 * 文件类型图标 —— 逐条复刻旧版 `src/components/files/FileIcon.tsx`(133 行) 的 7 个 `<svg>`。
 *
 * 复刻口径（与 `src/icons/**` 同一套）：
 *   · `<svg>`→`<Svg>`、`<path>`→`<Path>`、`<rect>`→`<Rect>`、`<g>`→`<G>`；
 *   · `viewBox="0 0 28 28"`、`width/height=28`、`strokeWidth`、`fillOpacity`、`transform="translate(-N)"`
 *     全部逐字照抄，不做任何简化（那几个 translate 是旧版把多枚图标拼在同一张 sprite 里留下的位移，
 *     去掉就会只画到视框外）；
 *   · 扩展名 → 图标的分派顺序也照抄改版后那份（图片 → PDF → 表格 → PPT → Word → 文本 → 其他）。
 *
 * 颜色：旧版这 7 个图标把品牌色**写死**在 `FileIcon.tsx` 里（`#418CFF` / `#EE5138` / `#3FB67F` /
 * `#8B76F6` / `#FB8E34` / `#2B579A` / `#6B7785`），`theme.css` 里**没有**这些变量。
 * 本仓库规矩是「颜色只用 tokens、禁止字面 hex」，所以这里逐条落到 `palette` 同色相的最近一档，
 * 对照表见 `FILE_ICON_COLORS` 的注释；近似处已记进 gaps（移交设计侧决定是否补 7 档静态色）。
 * `fill="white"` 的细节（折角、行、表格格）取 `palette.bluish00`（`--dsw-static-neutral-bluish-00`）。
 */
import type { ReactElement } from 'react'
import { G, Path, Rect, Svg } from 'react-native-svg'

import type { Tokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'

/** 旧版 svg 的 `width`/`height`（`FileIcon.tsx:35`）：卡片图标位就是 28×28 */
export const FILE_ICON_SIZE = 28

/** 旧版 `FileIcon.tsx:3` `IMAGE_EXTS` */
const IMAGE_EXTS = ['JPG', 'JPEG', 'PNG', 'GIF', 'WEBP', 'BMP', 'SVG', 'HEIC', 'TIF', 'TIFF']
/** 旧版 `FileIcon.tsx:4` `TABLE_EXTS` */
const TABLE_EXTS = ['XLS', 'XLSX', 'CSV']
/** 旧版 `FileIcon.tsx:5` `PPT_EXTS` */
const PPT_EXTS = ['PPT', 'PPTX']
/** 旧版 `FileIcon.tsx:7` `WORD_EXTS`（#480 文档附件只收 DOC/DOCX） */
const WORD_EXTS = ['DOC', 'DOCX']
/** 旧版 `FileIcon.tsx:8` `TEXT_EXTS` */
const TEXT_EXTS = ['TXT', 'MD', 'MARKDOWN']

/**
 * 旧版 `src/services/attachments.ts:346` `getExtension` 的同口径实现（大写扩展名，没有就空串）。
 *
 * 为什么不从 `src/services/attachments.ts` import：那是 Web 树（`src/**`），RN 侧只共享
 * `features/**` 这类纯逻辑；文件名的扩展名归一只有三行，复制一份比跨树依赖更安全。
 * 与 `ChatBubble.tsx:326` 的 `extensionOf` 同源（那份未导出，故此处另立一份并导出）。
 */
export const fileExtensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot <= 0 || dot === name.length - 1 ? '' : name.slice(dot + 1).toUpperCase()
}

/** 七种图标（旧版按扩展名分派的那七支） */
export type FileIconKind = 'image' | 'pdf' | 'table' | 'ppt' | 'word' | 'text' | 'other'

/**
 * 扩展名 → 图标种类。顺序逐条照抄旧版 `FileIcon.tsx:11-31`（PDF 先于表格、表格先于 PPT …）。
 */
export const fileIconKindOf = (ext: string): FileIconKind => {
  if (IMAGE_EXTS.includes(ext)) {
    return 'image'
  }
  if (ext === 'PDF') {
    return 'pdf'
  }
  if (TABLE_EXTS.includes(ext)) {
    return 'table'
  }
  if (PPT_EXTS.includes(ext)) {
    return 'ppt'
  }
  if (WORD_EXTS.includes(ext)) {
    return 'word'
  }
  if (TEXT_EXTS.includes(ext)) {
    return 'text'
  }
  return 'other'
}

/**
 * 图标主色：旧版写死 hex → 本仓库 `palette` 梯级。
 *
 * | 种类 | 旧版字面值 | 落到的 token | 说明 |
 * |------|-----------|-------------|------|
 * | other   | `#418CFF` | `palette.blue400` `#679efe`  | 同色相最近一档 |
 * | pdf     | `#EE5138` | `palette.red400` `#f25a5a`   | 旧版是橘红，调色板只有 red-400 |
 * | table   | `#3FB67F` | `palette.green400` `#4ed17e` | 同色相最近一档 |
 * | image   | `#8B76F6` | `palette.blue600` `#4868b2`  | **调色板没有紫色档**，只能借深蓝，见 gaps |
 * | ppt     | `#FB8E34` | `palette.amber400` `#f7ad31` | 同色相最近一档 |
 * | word    | `#2B579A` | `palette.blue800` `#34415b`  | Word 品牌深蓝，取调色板最深蓝 |
 * | text    | `#6B7785` | `palette.bluish600` `#81858c`| 中性灰，同色相最近一档 |
 */
const FILE_ICON_COLORS = (tokens: Tokens, kind: FileIconKind): string => {
  switch (kind) {
    case 'image':
      return tokens.palette.blue600
    case 'pdf':
      return tokens.palette.red400
    case 'table':
      return tokens.palette.green400
    case 'ppt':
      return tokens.palette.amber400
    case 'word':
      return tokens.palette.blue800
    case 'text':
      return tokens.palette.bluish600
    case 'other':
    default:
      return tokens.palette.blue400
  }
}

export interface FileIconProps {
  /** 大写扩展名（`fileExtensionOf()` 的输出）；不认识 → 其他文件图标 */
  readonly ext: string
  /** 边长，默认 28 = 旧版 svg 的 `width`（`FileIcon.tsx:35`）；`viewBox` 固定 28 等比缩放 */
  readonly size?: number
}

/**
 * 对应旧版 `src/components/files/FileIcon.tsx:11-31` `FileIcon()` 的分派 + `:33-48` `FileIconFrame()`。
 *
 * 底色文档形（`:36-39` 主体 + `:40-44` 折角 `fillOpacity=.7`）+ 各类型自己的白色细节，
 * 全部画在同一个 28×28 视框里。
 */
export function FileIcon(props: FileIconProps): ReactElement {
  const tokens = useTokens()
  const kind = fileIconKindOf(props.ext)
  const body = FILE_ICON_COLORS(tokens, kind)
  const detail = tokens.palette.bluish00
  const size = props.size ?? FILE_ICON_SIZE
  return (
    <Svg width={size} height={size} viewBox="0 0 28 28" fill="none">
      {/* 对应旧版 FileIcon.tsx:36-39（文档主体，类型色） */}
      <Path
        d="M8.48924 28H19.5108C21.6479 28 22.7165 28 23.5594 27.6509C24.6833 27.1853 25.5762 26.2924 26.0417 25.1685C26.3909 24.3256 26.3909 23.257 26.3909 21.1199V8.79443C26.3909 8.32877 26.3909 8.09593 26.3471 7.87507C26.2887 7.58058 26.173 7.30042 26.0067 7.05048C25.882 6.86303 25.7177 6.69799 25.3893 6.36792L20.0611 1.01354C19.7304 0.681235 19.5651 0.515081 19.3769 0.38885C19.126 0.220541 18.8443 0.103463 18.5481 0.0443412C18.3259 0 18.0915 0 17.6226 0H8.48924C6.35209 0 5.28351 0 4.4406 0.349145C3.31672 0.814671 2.4238 1.70759 1.95828 2.83147C1.60913 3.67438 1.60913 4.74296 1.60913 6.88011V21.1199C1.60913 23.257 1.60913 24.3256 1.95828 25.1685C2.4238 26.2924 3.31672 27.1853 4.4406 27.6509C5.28351 28 6.35209 28 8.48924 28Z"
        fill={body}
      />
      {/* 对应旧版 FileIcon.tsx:40-44（折角，白色 70%） */}
      <Path
        d="M26.3909 7.37445L19.0525 0V3.77445C19.0525 4.89271 19.0525 5.45184 19.2352 5.89289C19.4788 6.48096 19.946 6.94818 20.5341 7.19176C20.9751 7.37445 21.5342 7.37445 22.6525 7.37445H26.3909Z"
        fill={detail}
        fillOpacity={0.7}
      />
      {kind === 'other' ? (
        /* 对应旧版 FileIcon.tsx:52-56 OtherFileIcon：三条白描边 1.6 */
        <>
          <Path d="M8.10132 12.6846H19.8948" stroke={detail} strokeWidth={1.6} />
          <Path d="M8.10132 16.4688H19.8948" stroke={detail} strokeWidth={1.6} />
          <Path d="M8.10132 20.252H16.0199" stroke={detail} strokeWidth={1.6} />
        </>
      ) : null}
      {kind === 'pdf' ? (
        /* 对应旧版 FileIcon.tsx:63-67 PdfIcon：sprite 位移 translate(-40) 一并照抄 */
        <Path
          d="M58.7034 18.7826C57.7262 18.7103 56.7852 18.3483 56.0251 17.6969C54.5412 18.0226 53.1297 18.4931 51.7182 19.0722C50.5962 21.0628 49.5466 22.0762 48.6418 22.0762C48.4608 22.0762 48.2437 22.04 48.0989 21.9314C47.7008 21.7505 47.4836 21.3523 47.4836 20.9542C47.4836 20.6285 47.556 19.7237 50.9943 18.2398C51.7906 16.7921 52.4058 15.3082 52.9125 13.7519C52.4782 12.8832 51.5372 10.7479 52.1887 9.66209C52.4058 9.26397 52.8402 9.04682 53.3107 9.08301C53.6726 9.08301 54.0345 9.26397 54.2517 9.55351C54.7222 10.205 54.686 11.5803 54.0707 13.6071C54.6498 14.6929 55.4098 15.6701 56.3147 16.5025C57.0747 16.3577 57.8348 16.2492 58.5948 16.2492C60.2959 16.2854 60.5492 17.0816 60.513 17.5521C60.513 18.7826 59.3187 18.7826 58.7034 18.7826ZM48.5694 21.0266L48.678 20.9904C49.1847 20.8094 49.5828 20.4475 49.8724 19.977C49.3295 20.1942 48.8952 20.5561 48.5694 21.0266ZM53.3831 10.1688H53.2745C53.2383 10.1688 53.1659 10.1688 53.1297 10.205C52.9849 10.8203 53.0935 11.4717 53.3469 12.0508C53.564 11.4355 53.564 10.7841 53.3831 10.1688ZM53.6364 15.4167L53.6002 15.4891L53.564 15.4529C53.2383 16.2854 52.8764 17.1178 52.4782 17.914L52.5506 17.8778V17.9502C53.3469 17.6607 54.2155 17.4073 55.0117 17.2264L54.9755 17.1902H55.0841C54.5412 16.6473 54.0345 16.032 53.6364 15.4167ZM58.5586 17.3349C58.2329 17.3349 57.9433 17.3349 57.6176 17.4073C57.9795 17.5883 58.3415 17.6607 58.7034 17.6969C58.9567 17.7331 59.2101 17.6969 59.4272 17.6245C59.4272 17.5159 59.2825 17.3349 58.5586 17.3349Z"
          fill={detail}
          transform="translate(-40)"
        />
      ) : null}
      {kind === 'table' ? (
        /* 对应旧版 FileIcon.tsx:75-80 TableFileIcon：四格 translate(-80) */
        <G transform="translate(-80)" fill={detail}>
          <Rect x={89.3879} y={11.6172} width={4.24569} height={4.24569} rx={0.458674} />
          <Rect x={89.3879} y={16.5879} width={4.24569} height={4.24569} rx={0.458674} />
          <Rect x={94.3665} y={11.6172} width={4.24569} height={4.24569} rx={0.458674} />
          <Rect x={94.3665} y={16.5879} width={4.24569} height={4.24569} rx={0.458674} />
        </G>
      ) : null}
      {kind === 'image' ? (
        /* 对应旧版 FileIcon.tsx:88-92 ImageIcon：山与太阳 translate(-120) */
        <G transform="translate(-120)" fill={detail}>
          <Path d="M130.421 15.9204C130.576 15.6558 130.958 15.6558 131.112 15.9204L133.649 20.2696C133.805 20.5362 133.612 20.8711 133.304 20.8711H128.23C127.921 20.8711 127.729 20.5362 127.884 20.2696L130.421 15.9204Z" />
          <Path d="M135.498 13.186C135.65 12.9117 136.045 12.9117 136.197 13.186L140.137 20.2769C140.285 20.5435 140.092 20.8711 139.787 20.8711H131.908C131.603 20.8711 131.411 20.5435 131.559 20.2769L135.498 13.186Z" />
          <Path d="M131.86 11.3997C131.86 12.286 131.142 13.0045 130.256 13.0045C129.369 13.0045 128.651 12.286 128.651 11.3997C128.651 10.5134 129.369 9.79492 130.256 9.79492C131.142 9.79492 131.86 10.5134 131.86 11.3997Z" />
        </G>
      ) : null}
      {kind === 'ppt' ? (
        /* 对应旧版 FileIcon.tsx:100-103 PptFileIcon：两片 translate(-160) */
        <G transform="translate(-160)" fill={detail}>
          <Path d="M172.922 21.2661C175.337 21.2661 177.294 19.3088 177.294 16.8943H172.922V12.5225C170.508 12.5225 168.55 14.4798 168.55 16.8943C168.55 19.3088 170.508 21.2661 172.922 21.2661Z" />
          <Path d="M174.089 10.3672C177.049 10.3672 179.45 12.7674 179.45 15.7283H174.089V10.3672Z" />
        </G>
      ) : null}
      {kind === 'word' ? (
        /* 对应旧版 FileIcon.tsx:112-117 WordFileIcon：正文行 + 一个小表格 */
        <G fill={detail}>
          <Rect x={7.6} y={12.2} width={12.8} height={1.6} rx={0.8} />
          <Rect x={7.6} y={15.8} width={12.8} height={1.6} rx={0.8} />
          <Rect x={7.6} y={19.4} width={7.4} height={1.6} rx={0.8} />
          <Rect x={16.6} y={19.4} width={3.8} height={1.6} rx={0.8} fillOpacity={0.7} />
        </G>
      ) : null}
      {kind === 'text' ? (
        /* 对应旧版 FileIcon.tsx:126-130 TextFileIcon：三条等宽行、逐行更淡 */
        <G fill={detail}>
          <Rect x={7.6} y={12.2} width={12.8} height={1.6} rx={0.8} />
          <Rect x={7.6} y={15.8} width={12.8} height={1.6} rx={0.8} fillOpacity={0.85} />
          <Rect x={7.6} y={19.4} width={8.6} height={1.6} rx={0.8} fillOpacity={0.7} />
        </G>
      ) : null}
    </Svg>
  )
}
