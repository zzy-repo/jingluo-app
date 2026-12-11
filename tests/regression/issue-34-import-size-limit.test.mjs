// [layer: regression | 依赖: 无（纯函数，storage 用内存替身） | Issue #34（关联 #24 / #23）]
//
// 回归对象：导入体积上限的**唯一口径**——src/services/chat/history/importLimit.ts。
//
// 修复前症状（#34 / #24）：链接导入把 200MB 的包误报成「文件过大」；上限散落在多处、
//   调用方传 0 或负数时被当成「无上限」直接放行，随后内存三份拷贝把 WebView 拖死。
// 修复后预期：默认上限 200MB 且向下取整算 MB；调用方传非法值（NaN / ≤0 / 非数字）一律退回默认，
//   **不接受「无上限」这个语义**。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 装配（`.js→.ts` 解析）：走公共入口，不在这里手抄 registerHooks（见 tests/helpers/dom-env.mjs 文件头）。
//
// 为什么必须有这一句：`importLimit.ts` 内部写的是 `import { DEFAULT_MAX_IMPORT_BYTES } from '../../limits.js'`
// （NodeNext 约定：源码写 `.js`、磁盘上是 `limits.ts`），而裸 node 的 ESM 解析严格按字面找文件。
// 以前这个文件直接 `await import('…/importLimit.ts')`、没装任何 hook，于是子模块在 **module link 阶段**
// 就抛 ERR_MODULE_NOT_FOUND —— 整个文件崩在加载期，下面 3 条断言一行都没执行过（不是 skip，是「物理上没跑」）。
// 同目录其余用例各自装了 hook 或压根不 import `.ts`，所以只有这条守着 #34 的回归保护一直是死的。
// 顺序要求：hook 必须在*动态* import 被测源码之前装好（静态 import 会被提升到 hook 之前求值）。
installTsResolve()

const { DEFAULT_MAX_IMPORT_BYTES, maxImportMegabytes, resolveMaxImportBytes } = await loadTsModule(
  'src/services/chat/history/importLimit.ts'
)

test('#34 默认上限是 200MB，提示文案按 MB 向下取整', () => {
  assert.equal(DEFAULT_MAX_IMPORT_BYTES, 200 * 1024 * 1024)
  assert.equal(maxImportMegabytes(), 200)
  assert.equal(maxImportMegabytes(200 * 1024 * 1024 - 1), 199, '宁可提示小一点，也不要报未达的余量')
  assert.equal(maxImportMegabytes(1024 * 1024), 1)
})

test('#34 调用方传入的合法上限原样生效（默认值不许被顺手改掉）', () => {
  assert.equal(resolveMaxImportBytes(1024 * 1024), 1024 * 1024)
  assert.equal(resolveMaxImportBytes(1), 1)
})

test('#34 非法上限一律退回默认值，绝不解释成「无上限」', () => {
  for (const value of [undefined, 0, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(
      resolveMaxImportBytes(value),
      DEFAULT_MAX_IMPORT_BYTES,
      `${String(value)} 必须退回默认上限（无上限会让 WebView 直接 OOM）`
    )
  }
})
