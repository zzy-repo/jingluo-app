/**
 * 代码块的「行号」与「下载文件名扩展名」—— 纯逻辑，不碰 UI（上游 #486 / #821 的纯逻辑部分）。
 *
 * 只做两件事，都没有 React / DOM / 平台依赖，Web 与 RN 两个渲染层可以共用：
 *
 *   1. `computeCodeLines(source)`：把一段代码原文切成**按源码行**编号的行列表。
 *      标题栏那个「行号」开关打开后，渲染器逐行吐 `no` 即可。
 *
 *   2. `numberVisualLines(visuals)`：软换行之后的**视觉行**怎么编号。
 *      上游口径是「自动换行的续行仍与源码列对齐，不会把折行算成新的一行」——
 *      也就是说折出来的续行**不编号**（`no: null`），只留一个悬挂列给渲染器用。
 *      这一步必须在渲染层之外定死，否则 Web 与 RN 各写一遍，折一次就多一个号。
 *
 *   3. `guessExtensionByLanguage(language)`：代码块下载时的默认文件名后缀。
 *
 * ── 行数口径（写死并测到，别再各处自己数）─────────────────────────────────
 *
 * | 原文          | 行数 | 说明                                             |
 * | ------------- | ---- | ------------------------------------------------ |
 * | `''`          | 0    | 空代码块没有行，不产生「第 1 行是空的」          |
 * | `'a'`         | 1    |                                                  |
 * | `'a\n'`       | 1    | 末尾换行**不**产生多余空行                       |
 * | `'a\nb\n'`    | 2    | 同上（文件末尾带换行是最常见的形式）             |
 * | `'a\nb\n\n'`  | 3    | 作者手写的空行要保留（只吃掉末尾那一个终结符）   |
 * | `'\n'`        | 1    | 一行空行                                         |
 *
 * 三种换行（`\r\n` / `\r` / `\n`）等价对待，且**不**出现在任何一行的 `text` 里：
 * 行号是按源码行算的，把 `\r` 留在行尾会让 RN 的 `<Text>` 里多出一个不可见的回车。
 */

/** 一行源码。`no` 是 1 起的源码行号（不是视觉行序号）。 */
export interface CodeLine {
  readonly no: number
  readonly text: string
}

export interface CodeLines {
  readonly lines: readonly CodeLine[]
  /** 源码行数 = `lines.length`；单独给出来是为了调用方不必再数一遍 */
  readonly lineCount: number
}

/** 一个终结符算一次折行：`\r\n` 必须在 `\r` 之前匹配，否则会被拆成两个空行 */
const lineTerminator = /\r\n|\r|\n/g

/**
 * 把代码原文切成按源码行编号的行。
 *
 * 末尾只吃掉**一个**终结符带来的空段：`'a\nb\n'` 是 2 行（文件末尾换行是常态，不该多出一个
 * 空的「第 3 行」），但 `'a\nb\n\n'` 是 3 行（那个空行是作者写的）。
 * 空字符串是 0 行 —— 空代码块不该显示「1」。
 */
export const computeCodeLines = (source: string): CodeLines => {
  if (source === '') {
    return { lines: [], lineCount: 0 }
  }
  const texts = source.split(lineTerminator)
  if (texts.length > 1 && texts[texts.length - 1] === '') {
    texts.pop()
  }
  const lines = texts.map((text, index) => ({ no: index + 1, text }))
  return { lines, lineCount: lines.length }
}

/**
 * 软换行之后的一个视觉行。
 *
 * `sourceLine` 是它来自的源码行号（1 起）：软换行出来的续行与它的首行**同号**。
 */
export interface VisualLine {
  readonly text: string
  readonly sourceLine: number
}

/** 视觉行的编号结果：续行的 `no` 是 `null`（留空，不重复编号也不另起一号）。 */
export interface NumberedVisualLine {
  readonly no: number | null
  readonly text: string
}

/**
 * 给视觉行编号：同一条源码行折出来的续行**不编号**。
 *
 * 上游口径「折行不算新的一行」就落在这一个判断上：`no` 只在源码行的第一个视觉行上出现。
 * 渲染器拿到 `null` 就画等宽的空档（`marginLeft` / 空 span 都行），行号列因此天然对齐。
 */
export const numberVisualLines = (visuals: readonly VisualLine[]): readonly NumberedVisualLine[] =>
  visuals.map((visual, index) => ({
    no: index > 0 && visuals[index - 1].sourceLine === visual.sourceLine ? null : visual.sourceLine,
    text: visual.text,
  }))

/**
 * 代码块语言名 → 下载文件名扩展名（含点，因此空语言回落 `.txt`）。
 *
 * 覆盖常用语言与它们的常见别名；表里没有的按纯文本处理 —— 猜错的扩展名比 `.txt` 更烦人
 * （双击用错程序打开），所以这里**不**做模糊猜测。
 */
const extensions: Readonly<Record<string, string>> = {
  // 脚本 / 前端
  js: '.js',
  javascript: '.js',
  mjs: '.mjs',
  cjs: '.cjs',
  node: '.js',
  jsx: '.jsx',
  ts: '.ts',
  typescript: '.ts',
  tsx: '.tsx',
  coffee: '.coffee',
  // 数据 / 配置
  json: '.json',
  json5: '.json5',
  jsonc: '.jsonc',
  yaml: '.yaml',
  yml: '.yaml',
  toml: '.toml',
  ini: '.ini',
  conf: '.conf',
  env: '.env',
  dotenv: '.env',
  properties: '.properties',
  // 标记 / 样式
  html: '.html',
  htm: '.html',
  xml: '.xml',
  svg: '.svg',
  vue: '.vue',
  svelte: '.svelte',
  astro: '.astro',
  css: '.css',
  scss: '.scss',
  sass: '.scss',
  less: '.less',
  stylus: '.styl',
  md: '.md',
  markdown: '.md',
  mdx: '.mdx',
  rst: '.rst',
  tex: '.tex',
  latex: '.tex',
  // 后端 / 系统
  py: '.py',
  python: '.py',
  python3: '.py',
  rb: '.rb',
  ruby: '.rb',
  java: '.java',
  kt: '.kt',
  kotlin: '.kt',
  kts: '.kts',
  scala: '.scala',
  groovy: '.groovy',
  gradle: '.gradle',
  c: '.c',
  h: '.h',
  cpp: '.cpp',
  'c++': '.cpp',
  cc: '.cpp',
  cxx: '.cpp',
  hpp: '.hpp',
  'c#': '.cs',
  cs: '.cs',
  csharp: '.cs',
  go: '.go',
  golang: '.go',
  rs: '.rs',
  rust: '.rs',
  swift: '.swift',
  m: '.m',
  mm: '.mm',
  objc: '.m',
  objectivec: '.m',
  php: '.php',
  lua: '.lua',
  r: '.r',
  dart: '.dart',
  pl: '.pl',
  perl: '.pl',
  jl: '.jl',
  julia: '.jl',
  ex: '.ex',
  exs: '.exs',
  elixir: '.ex',
  erl: '.erl',
  erlang: '.erl',
  hs: '.hs',
  haskell: '.hs',
  clj: '.clj',
  clojure: '.clj',
  fs: '.fs',
  'f#': '.fs',
  fsharp: '.fs',
  vb: '.vb',
  vbnet: '.vb',
  asm: '.asm',
  // shell
  sh: '.sh',
  bash: '.sh',
  shell: '.sh',
  shellscript: '.sh',
  zsh: '.sh',
  console: '.sh',
  ps1: '.ps1',
  powershell: '.ps1',
  bat: '.bat',
  batch: '.bat',
  cmd: '.cmd',
  // 查询 / 协议 / 基础设施
  sql: '.sql',
  graphql: '.graphql',
  gql: '.graphql',
  proto: '.proto',
  protobuf: '.proto',
  prisma: '.prisma',
  tf: '.tf',
  terraform: '.tf',
  hcl: '.hcl',
  docker: '.dockerfile',
  dockerfile: '.dockerfile',
  makefile: '.mk',
  make: '.mk',
  cmake: '.cmake',
  nginx: '.conf',
  // 纯文本与给不出语言的
  txt: '.txt',
  text: '.txt',
  plaintext: '.txt',
  plain: '.txt',
  diff: '.diff',
  patch: '.diff',
  log: '.log',
  csv: '.csv',
}

/** 未知语言的回落值。 */
export const FALLBACK_EXTENSION = '.txt'

/**
 * 按语言猜下载用的文件扩展名（含点）。
 *
 * 入参就是 mdast `code` 节点的 `lang`：可能为 `null`（围栏后什么都没写），
 * 也可能带着 info string 的其余部分（` ```js title="a" ` 里 mdast 给的 `lang` 已经是 `js`，
 * 但别的解析器会给整串 `js title="a"`）—— 所以只取第一个词。
 * 大小写不敏感，前导点忽略（` ```.ts ` 这种写法也给 `.ts`）。
 * 认不出来一律 `FALLBACK_EXTENSION`（`.txt`）。
 */
export const guessExtensionByLanguage = (language: string | null | undefined): string => {
  const first = (language ?? '')
    .trim()
    .split(/\s+/)[0]
    .toLowerCase()
    .replace(/^\./, '')
  return Object.hasOwn(extensions, first) ? extensions[first] : FALLBACK_EXTENSION
}
