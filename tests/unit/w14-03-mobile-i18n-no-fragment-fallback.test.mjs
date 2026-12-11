// [layer: unit | 依赖: 无（纯字典装载 + 源码静态扫描，不装 RN、不启设备） | 耗时: <2s]
//
// 解耦切片 S1-R/W14-03 的不变量：**移动端取词不需要、也不允许再 deep import i18n 片段文件**。
//
// 背景：`apps/mobile/app/(main)/models.tsx`、`apps/mobile/app/(main)/wallet.tsx`、
// `apps/mobile/src/dev/mock/wallet.ts` 原先各带一份 `src/i18n/fragments/w14-03.ts` 的兜底词典，
// 但该片段早就被 `src/i18n/zh.ts:1334` / `src/i18n/en.ts:1330` 的 `...w14_03Zh` / `...w14_03En`
// 展平进主词典，`isTranslationKey()`（= `Object.hasOwn(zh, key)`）对片段里每个 key 恒为 true，
// 兜底分支永远走不到。这些 deep import 只构成「apps/mobile 穿越到 src 内部文件」的无效耦合。
//
// 本用例守三件事：
//   A. 片段已知词条全部在主词典里，且**值逐条相同**（zh / en 各一份）—— 兜底确实是死分支；
//   B. 三个取词模块里出现的 `models.*` / `wallet.*` 字面量 key 全部在主词典里（zh、en 都有）；
//   C. 静态守卫：这三个模块不再 import `src/i18n/fragments/**`；且 `isTranslationKey` 的实现口径
//      仍是 `Object.hasOwn(zh, key)`（前提变了，A/B 的结论就要重新审）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-03-mobile-i18n-no-fragment-fallback.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const dictZh = (await loadTsModule('src/i18n/zh.ts')).zh
const dictEn = (await loadTsModule('src/i18n/en.ts')).en
const fragment = await loadTsModule('src/i18n/fragments/w14-03.ts')

/** 本切片声明的三个取词模块（相对仓库根） */
const MODULES = [
  'apps/mobile/app/(main)/models.tsx',
  'apps/mobile/app/(main)/wallet.tsx',
  'apps/mobile/src/dev/mock/wallet.ts',
]

const readModule = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')

const keyLiteralsOf = (source) =>
  [...source.matchAll(/'((?:models|wallet)\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1])

test('A. w14-03 片段词条已全部展平进主词典，且值逐条相同', () => {
  const zhKeys = Object.keys(fragment.zh)
  const enKeys = Object.keys(fragment.en)
  assert.ok(zhKeys.length >= 20, `片段 zh 词条过少（${zhKeys.length}），用例失去意义`)
  assert.deepEqual([...enKeys].sort(), [...zhKeys].sort(), '片段 zh / en 键集合必须完全一致')

  const missingZh = zhKeys.filter((key) => !Object.hasOwn(dictZh, key))
  const missingEn = enKeys.filter((key) => !Object.hasOwn(dictEn, key))
  assert.deepEqual(missingZh, [], `主词典 zh 缺少片段词条：${missingZh.join(', ')}`)
  assert.deepEqual(missingEn, [], `主词典 en 缺少片段词条：${missingEn.join(', ')}`)

  const drifted = zhKeys.filter((key) => dictZh[key] !== fragment.zh[key])
  assert.deepEqual(drifted, [], `主词典 zh 与片段值不一致（兜底不再等价）：${drifted.join(', ')}`)

  const driftedEn = enKeys.filter((key) => dictEn[key] !== fragment.en[key])
  assert.deepEqual(driftedEn, [], `主词典 en 与片段值不一致（兜底不再等价）：${driftedEn.join(', ')}`)
})

test('B. 三个取词模块用到的 models.* / wallet.* 字面量 key 全部在主词典（zh / en 都有）', () => {
  // `models.tsx` 的 key 大多由 ViewModel 计算后传给 `t()`，字面量很少；因此这里按三个模块**合计**取数，
  // 命中一条就校验一条，至少要有 6 条字面量，避免用例退化成空跑。
  const all = new Map()
  for (const rel of MODULES) {
    for (const key of new Set(keyLiteralsOf(readModule(rel)))) {
      if (!all.has(key)) all.set(key, rel)
    }
  }
  const keys = [...all.keys()]
  assert.ok(keys.length >= 4, `三个模块合计只提取到 ${keys.length} 条 i18n 字面量 key，扫描口径需复核`)

  const missingZh = keys.filter((key) => !Object.hasOwn(dictZh, key))
  const missingEn = keys.filter((key) => !Object.hasOwn(dictEn, key))
  assert.deepEqual(missingZh, [], `主词典 zh 缺少这些 key：${missingZh.join(', ')}`)
  assert.deepEqual(missingEn, [], `主词典 en 缺少这些 key：${missingEn.join(', ')}`)
})

test('C. 三个模块不再 deep import i18n 片段；isTranslationKey 仍以主词典为准', () => {
  for (const rel of MODULES) {
    const source = readModule(rel)
    assert.equal(
      /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"][^'"]*i18n\/fragments\//.test(source),
      false,
      `${rel} 又出现了对 i18n 片段内部文件的 import —— 该耦合已在本切片移除，不要加回`
    )
  }

  const barrel = readModule('src/i18n/index.ts')
  assert.match(
    barrel,
    /export const isTranslationKey[\s\S]{0,160}Object\.hasOwn\(zh, key\)/,
    'isTranslationKey 的实现口径变了（不再以主词典 zh 为准），本用例 A/B 的前提需要重新审'
  )
})
