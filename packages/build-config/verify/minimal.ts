/**
 * `tsconfig.check.json` 的唯一输入文件。
 *
 * 本包**只有配置、没有代码**，但 `tsc -p` 需要一个真文件才肯编译（不给输入就报
 * TS18003 "No inputs were found"）。这个文件的作用是当那个输入：它的存在让
 * `pnpm typecheck`（`tsc -p tsconfig.check.json --noEmit`）真正把
 * `tsconfig/package.json` → `tsconfig/base.json` 这条继承链走一遍 ——
 * 预设写坏了（开关名拼错、extends 断链、JSONC 语法错、strict 关掉了）当场红。
 *
 * 这里刻意用几个只有在 strict 口径下才成立的写法（显式返回类型、readonly 属性、
 * `noImplicitReturns` 覆盖全部分支），当作「strict 真的开着」的探针。
 */

/** 探针形状：只读、无隐式 any。 */
export interface PresetProbe {
  readonly ok: true
  readonly files: readonly string[]
}

/** 显式返回类型（strict 下 `noImplicitReturns` 要求每条路径都返回）。 */
export const probe = (files: readonly string[]): PresetProbe => ({ ok: true, files })

/** 联合类型 + 穷尽分支：漏一种就报 "not all code paths return a value"。 */
export const describe = (kind: 'tsconfig' | 'oxlint'): string => {
  switch (kind) {
    case 'tsconfig':
      return 'tsconfig 预设'
    case 'oxlint':
      return '共享 lint 规则'
  }
}
