// [layer: unit | 纯 Node，临时目录里造一棵迷你 i18n 树 | 耗时: ~1s]
// issue #182：check:i18n 的解析器以前在 zh.ts / en.ts 末尾的顶层展开 `...w14_xxZh` 处直接中断：
//   ① 门禁在 main 上恒红（变成背景色）；② 片段里的 key 根本不参与 R1–R5。
// 现在解析器认顶层 `...ident`（经 import 解析到 fragments/*.ts，认 `key:` / `'a.b':` / `Object.freeze({`），
// 片段 key 并入同一张表。本文件在**临时目录**里复制脚本 + 造最小树，逐条证明它真能红：
//   F0 正例：展开片段 + 对齐 → exit 0，且表里算进了片段的 key
//   F1 片段里删一个 en key → R1（只在 zh 里）
//   F2 片段里 en 占位符改掉 → R2
//   F3 片段里 en 值置空 → R5
//   F4 展开了一个读不出的标识符（不是 import 进来的）→ 解析失败，而不是静默跳过
//   F5 展开了一个空片段 → 解析失败（不许「展开了 0 个 key 也算过」）
//   F6 片段 key 与主表 key 重名 → R1 重复
//   F7 片段 key 没人引用且不在基线 → R4；被 t('…') 引用后 → 过
//   F8 t() 引用了不存在的点号 key → R3
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const ZH_FRAGMENT = `export const zh = {
  'auth.a': '甲 {name}',
  'auth.b': '乙',
  // 注释
  'auth.c':
    '丙' +
    '丁',
} as const
`
const EN_FRAGMENT = `import { zh } from './zhFrag'
export const en: Record<keyof typeof zh, string> = {
  'auth.a': 'A {name}',
  'auth.b': 'B',
  'auth.c': 'C' + 'D',
}
`
const FROZEN_FRAGMENT = `export const fz_zh = Object.freeze({
  'fz.one': '一',
})
export const fz_en: Readonly<Record<string, string>> = Object.freeze({
  'fz.one': 'one',
})
`
const ZH_MAIN = `import { zh as authZh } from './fragments/auth.js'
import { fz_zh as fzZh } from './fragments/fz.js'

export const zh = {
  hello: '你好',
  ...authZh,
  ...fzZh,
} as const
`
const EN_MAIN = `import { en as authEn } from './fragments/auth.js'
import { fz_en as fzEn } from './fragments/fz.js'

export const en = {
  hello: 'Hello',
  ...authEn,
  ...fzEn,
} as const
`
const USAGE = `export const use = (t: (k: string) => string) => [t('hello'), t('auth.a'), t('auth.b'), t('auth.c'), t('fz.one')]\n`

/** 造一棵迷你树；overrides 以相对路径覆盖文件内容。返回 {run, dir, cleanup} */
const makeTree = (overrides = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'check-i18n-frag-'))
  mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  cpSync(path.join(ROOT, 'scripts/check-i18n.mjs'), path.join(dir, 'scripts/check-i18n.mjs'))
  const files = {
    'src/i18n/zh.ts': ZH_MAIN,
    'src/i18n/en.ts': EN_MAIN,
    'src/i18n/fragments/auth.ts': `${ZH_FRAGMENT}\n${EN_FRAGMENT.replace("import { zh } from './zhFrag'\n", '')}`,
    'src/i18n/fragments/fz.ts': FROZEN_FRAGMENT,
    'src/use.ts': USAGE,
    ...overrides,
  }
  // auth.ts 同时导出 zh / en（和 w14-02 / w14-03 同形态）
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    writeFileSync(path.join(dir, rel), content)
  }
  // 脚本登记的「本地补充文案表」必须存在（真文件拷过来；缺失本身由 F10 证明会红）。
  // 按脚本自己的登记表动态拷，避免硬编码特定本地表导致假红。
  const gateSource = readFileSync(path.join(ROOT, 'scripts/check-i18n.mjs'), 'utf8')
  const registered = [
    ...gateSource.matchAll(/\{\s*file:\s*'([^']+)',\s*zh:\s*'([^']+)',\s*en:\s*'([^']+)'\s*\}/g),
  ].map((match) => match[1])
  for (const rel of registered) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    cpSync(path.join(ROOT, rel), path.join(dir, rel))
  }
  // 这些目录脚本会 readdir，必须存在
  for (const rel of ['apps/mobile/src', 'apps/mobile/app', 'packages/ui-native/src']) {
    mkdirSync(path.join(dir, rel), { recursive: true })
  }
  return {
    dir,
    run: () => {
      const r = spawnSync(process.execPath, [path.join(dir, 'scripts/check-i18n.mjs')], { cwd: dir, encoding: 'utf8' })
      return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const withTree = (overrides, fn) => {
  const tree = makeTree(overrides)
  try {
    return fn(tree)
  } finally {
    tree.cleanup()
  }
}

const authFragment = ({ zhBody, enBody }) =>
  `export const zh = {\n${zhBody}\n} as const\nexport const en: Record<keyof typeof zh, string> = {\n${enBody}\n}\n`

test('F0 正例：顶层展开的片段 key 并入同一张表（含 quoted key / 字符串拼接 / Object.freeze），exit 0', () => {
  withTree({}, ({ run }) => {
    const { status, out } = run()
    assert.equal(status, 0, out)
    // zh: hello + 3 + 1 = 5 个 key —— 少于 5 说明片段没被算进去
    assert.match(out, /i18n OK：5\/5 keys/)
  })
})

test('F1 负向对照：片段里删一个 en key → R1 报「只在 zh 里」', () => {
  withTree(
    {
      'src/i18n/fragments/auth.ts': authFragment({
        zhBody: "  'auth.a': '甲 {name}',\n  'auth.b': '乙',\n  'auth.c': '丙',",
        enBody: "  'auth.a': 'A {name}',\n  'auth.c': 'C',",
      }),
    },
    ({ run }) => {
      const { status, out } = run()
      assert.equal(status, 1, out)
      assert.match(out, /\[R1\] `auth\.b` 只在 zh 里，en 缺/)
    }
  )
})

test('F2 负向对照：片段里 en 占位符被改 → R2', () => {
  withTree(
    {
      'src/i18n/fragments/auth.ts': authFragment({
        zhBody: "  'auth.a': '甲 {name}',\n  'auth.b': '乙',\n  'auth.c': '丙',",
        enBody: "  'auth.a': 'A {nmae}',\n  'auth.b': 'B',\n  'auth.c': 'C',",
      }),
    },
    ({ run }) => {
      const { status, out } = run()
      assert.equal(status, 1, out)
      assert.match(out, /\[R2\] `auth\.a` 占位符不一致/)
    }
  )
})

test('F3 负向对照：片段里 en 值为空白 → R5', () => {
  withTree(
    {
      'src/i18n/fragments/auth.ts': authFragment({
        zhBody: "  'auth.a': '甲 {name}',\n  'auth.b': '乙',\n  'auth.c': '丙',",
        enBody: "  'auth.a': 'A {name}',\n  'auth.b': '   ',\n  'auth.c': 'C',",
      }),
    },
    ({ run }) => {
      const { status, out } = run()
      assert.equal(status, 1, out)
      assert.match(out, /\[R5\] .*`auth\.b` 是空值/)
    }
  )
})

test('F4 负向对照：展开的标识符不是 import 进来的片段 → 解析失败（不静默跳过）', () => {
  withTree(
    { 'src/i18n/zh.ts': ZH_MAIN.replace('...fzZh,', '...mystery,') },
    ({ run }) => {
      const { status, out } = run()
      assert.equal(status, 1, out)
      assert.match(out, /\[解析\] .*`\.\.\.mystery` 不是从相对路径 import 进来的片段/)
    }
  )
})

test('F5 负向对照：展开一个空片段 → 解析失败（展开 0 个 key 不算通过）', () => {
  withTree(
    { 'src/i18n/fragments/fz.ts': 'export const fz_zh = {}\nexport const fz_en = {}\n' },
    ({ run }) => {
      const { status, out } = run()
      assert.equal(status, 1, out)
      assert.match(out, /\[解析\] .*解析出 0 个 key/)
    }
  )
})

test('F6 负向对照：片段 key 与主表 key 重名 → R1 重复', () => {
  withTree(
    { 'src/i18n/zh.ts': ZH_MAIN.replace("hello: '你好',", "hello: '你好',\n  'auth.b': '主表里也写了',") },
    ({ run }) => {
      const { status, out } = run()
      assert.equal(status, 1, out)
      assert.match(out, /\[R1\] src\/i18n\/zh\.ts 里 key `auth\.b` 重复定义/)
    }
  )
})

test('F7 负向对照：片段 key 无人引用且不在基线 → R4（对照：被 t() 引用后即过）', () => {
  withTree({ 'src/use.ts': USAGE.replace(", t('auth.c')", '') }, ({ run }) => {
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /\[R4\] `auth\.c` 定义了但/)
  })
  withTree({}, ({ run }) => {
    assert.equal(run().status, 0)
  })
})

test('F8 负向对照：t() 引用了不存在的点号 key → R3', () => {
  withTree({ 'src/use.ts': `${USAGE}export const bad = (t: (k: string) => string) => t('auth.nope')\n` }, ({ run }) => {
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /\[R3\] .*引用了不存在的 key `auth\.nope`/)
  })
})

const LOCAL_FIXTURE_PATH = 'apps/mobile/src/presentation/wallet/walletCopy.ts'
const LOCAL_FIXTURE_SOURCE = `const ZH = Object.freeze({
  'wallet.balanceUnwired': '余额服务未接通',
})
const EN = Object.freeze({
  'wallet.balanceUnwired': 'Balance service is not connected',
})
`
const withRegisteredLocalTable = (overrides, fn) =>
  withTree(overrides, (ctx) => {
    const scriptPath = path.join(ctx.dir, 'scripts/check-i18n.mjs')
    const raw = readFileSync(scriptPath, 'utf8')
    writeFileSync(
      scriptPath,
      raw.replace(
        /const LOCAL_COPY_TABLES = \[[\s\S]*?\]/,
        `const LOCAL_COPY_TABLES = [{ file: '${LOCAL_FIXTURE_PATH}', zh: 'ZH', en: 'EN' }]`,
      ),
    )
    return fn(ctx)
  })

test('F10 负向对照：登记的本地补充文案表被删 → 解析失败（不崩溃、不静默放过）', () => {
  withRegisteredLocalTable({}, ({ run }) => {
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /\[解析\] .*walletCopy\.ts：文件读不出来/)
  })
})

test('F11 本地补充文案表：t() 引用它的 key 不误报 R3；它自己 zh/en 不齐 → R1', () => {
  const usage = `${USAGE}export const w = (t: (k: string) => string) => t('wallet.balanceUnwired')\n`
  withRegisteredLocalTable({ 'src/use.ts': usage, [LOCAL_FIXTURE_PATH]: LOCAL_FIXTURE_SOURCE }, ({ run }) => {
    assert.equal(run().status, 0, run().out)
  })
  withRegisteredLocalTable({ 'src/use.ts': usage, [LOCAL_FIXTURE_PATH]: LOCAL_FIXTURE_SOURCE }, ({ dir, run }) => {
    const file = path.join(dir, LOCAL_FIXTURE_PATH)
    const text = readFileSync(file, 'utf8')
    const at = text.indexOf('const EN')
    const enPart = text.slice(at).replace(/\n {2}'wallet\.balanceUnwired':\n?\s*'[^\n]*',?(?=\n\}\))/, '')
    assert.notEqual(enPart, text.slice(at), '夹具没改动：正则没匹配到 EN 表里的 wallet.balanceUnwired')
    writeFileSync(file, text.slice(0, at) + enPart)
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /\[R1\] .*本地文案 `wallet\.balanceUnwired` 只在 ZH 里，EN 缺/)
  })
})

/**
 * 数「一张文案表里直接写出来的顶层 key」：两空格缩进的 `key:` / `'a.b':` 条目。
 * 只给 F9 算基线用，不参与门禁判定（真判定用 `scripts/check-i18n.mjs` 自己那套解析器）。
 */
const countTopLevelKeys = (source) =>
  [...source.matchAll(/^ {2}(?:[A-Za-z_$][\w$]*|'[^']*'|"[^"]*")\s*:/gm)].length

/**
 * 片段文件里 zh 侧那张表的 key 数。每个 `src/i18n/fragments/*.ts` 都是「先 export 一张 zh 表、
 * 再 export 一张同名 en 表」（`export const zh` / `export const w14_04Zh` / `export const w17_lane5_zh` …），
 * 所以只取每个文件**第一个** `export const … = {` 块到下一个 `export const` 之间的条目。
 * 当前实测：22+107+79+38+74+1+4+2 = 327。
 */
const countFragmentZhKeys = () => {
  const dir = path.join(ROOT, 'src/i18n/fragments')
  let total = 0
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.ts'))) {
    const lines = readFileSync(path.join(dir, name), 'utf8').split('\n')
    const start = lines.findIndex((line) => /^export const /.test(line))
    const next = lines.findIndex((line, index) => index > start && /^export const /.test(line))
    total += countTopLevelKeys(lines.slice(start, next < 0 ? lines.length : next).join('\n'))
  }
  return total
}

test('F9 本仓库真实树：zh/en 末尾的 ...w14_xxZh 被解析，片段 key 进入总数', () => {
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-i18n.mjs')], { cwd: ROOT, encoding: 'utf8' })
  const out = `${run.stdout}\n${run.stderr}`
  assert.ok(!/读不出 key/.test(out), out)
  const total = /i18n OK：(\d+)\/(\d+) keys/.exec(out)
  assert.ok(total, `没有拿到总数：${out}`)
  // 老 Web 壳退役（030b9149 / 4fbb5ca0 / 6ec0bf81）删掉了一批只在老壳里用的 key，
  // 总水位从「~1000 主表 + 300+ 片段 ≈ 1200+」降到 887：主表 560（zh.ts 里直接写的）
  // + 8 个片段 327（fragments/*.ts 里 `...xxxZh` 展开进来的）= 887。
  // 写死的绝对下限（> 1200）因此必然红，改成按主表推出来的两条相对判据：
  //   ① 总数 > 主表 —— 一个片段都没并进来时两者相等，这条必红；
  //   ② 并入差额 == 片段的 zh key 数 —— 只并了一半（漏一个 `...xxxZh`）也会红。
  const mainTable = countTopLevelKeys(readFileSync(path.join(ROOT, 'src/i18n/zh.ts'), 'utf8'))
  const fragmentKeys = countFragmentZhKeys()
  assert.ok(mainTable > 0 && fragmentKeys > 0, `基线没算出来：主表 ${mainTable} / 片段 ${fragmentKeys}`)
  assert.ok(Number(total[1]) > mainTable, `片段 key 没有并入：主表 ${mainTable} 个，总数 ${total[0]}`)
  assert.equal(
    Number(total[1]) - mainTable,
    fragmentKeys,
    `并入的片段 key 数对不上：总数 ${total[1]} - 主表 ${mainTable} ≠ 片段 ${fragmentKeys}`
  )
  assert.equal(total[1], total[2])
})
