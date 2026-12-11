/**
 * 防回归：装配层 / 表现层的纯逻辑模块，加载期不得拖入平台库。
 *
 * 事故：`storageSummaryDeps.ts`（被 Node 单测经 `adapters/index.ts` 加载）静态 import 了 `exportCacheSweep.ts`，
 * 后者当时顶层 import `@jingluo/infrastructure/filesystem/native`（⇒ `expo-file-system`），
 * 整批单测（r2boot-entry 等）因 `ERR_MODULE_NOT_FOUND` 整文件加载失败。
 * 真实 native 实现只许在运行时入口（`app/_layout.tsx`）创建后注入。
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const FILES = [
  "apps/mobile/src/shell/adapters/storageSummaryDeps.ts",
  "apps/mobile/src/presentation/data-protection/exportCacheSweep.ts",
  "apps/mobile/src/shell/adapters/productionAssembly.ts",
]

const FORBIDDEN = [/filesystem\/native/, /^expo-/, /^expo$/]

/** 抹掉注释与字符串之外的干扰：先去块注释 / 行注释，再抽 import / export-from / 动态 import 的说明符。 */
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1")

export const importSpecifiers = (source) => {
  const code = stripComments(source)
  const specs = []
  const patterns = [
    /(?:^|\n)\s*import\s+(?:[^"\x27;]*?\s+from\s+)?["\x27]([^"\x27]+)["\x27]/g, // import x from "y" / import "y"（含多行、import type）
    /(?:^|\n)\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s*)?from\s+["\x27]([^"\x27]+)["\x27]/g, // export … from "y"
    /\bimport\s*\(\s*["\x27]([^"\x27]+)["\x27]\s*\)/g, // 动态 import("y")
    /\brequire\s*\(\s*["\x27]([^"\x27]+)["\x27]\s*\)/g,
  ]
  for (const pattern of patterns) for (const match of code.matchAll(pattern)) specs.push(match[1])
  return specs
}

export const eagerNativeViolations = (source) => importSpecifiers(source).filter((spec) => FORBIDDEN.some((re) => re.test(spec)))

test("三个文件的 import（含动态 import）不出现 filesystem/native 与 expo-*", () => {
  for (const file of FILES) {
    const source = readFileSync(file, "utf8")
    const specs = importSpecifiers(source)
    // exportCacheSweep 是零依赖纯逻辑（本来就没有 import）；另两个必须读到 import，否则扫描器空转
    if (!file.endsWith("exportCacheSweep.ts")) assert.ok(specs.length > 5, `${file}: 扫描器应该读到 import（否则断言空转）`)
    assert.deepEqual(eagerNativeViolations(source), [], `${file}: 不得在加载期拖入平台库`)
  }
})

test("storageSummaryDeps 不再认识 native 实现（不 import exportCacheNativeIo / createNativeExportCacheIo）", () => {
  const source = stripComments(readFileSync(FILES[0], "utf8"))
  assert.equal(/exportCacheNative/.test(source), false)
  assert.equal(/createNativeExportCacheIo/.test(source), false)
})

test("证伪：扫描器遇到含 filesystem/native / expo-* 的样例必须报红", () => {
  const bad = [
    `import { listCacheFiles } from "@jingluo/infrastructure/filesystem/native"\nexport const a = 1`,
    `import * as FS from \x27expo-file-system\x27`,
    `import {\n  a,\n  b,\n} from "@jingluo/infrastructure/filesystem/native"`,
    `import "expo-sharing"`,
    `import type { X } from "expo-file-system"`,
    `export { y } from "@jingluo/infrastructure/filesystem/native"`,
    `const m = await import("@jingluo/infrastructure/filesystem/native")`,
  ]
  for (const sample of bad) {
    assert.ok(eagerNativeViolations(sample).length > 0, `应当被识别：${sample}`)
  }
  // 反例：注释里提到、或无关说明符，不误报
  assert.deepEqual(eagerNativeViolations(`// import x from "expo-file-system"\n/* import y from "expo-x" */\nimport { a } from "./a.js"`), [])
})
