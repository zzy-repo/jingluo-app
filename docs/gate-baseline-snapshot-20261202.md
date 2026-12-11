# 门禁基线快照（2026-12-02）

> 基线提交：`origin/main = c6439fcf82e38e3f4679b4705e1fad2baa95eb70`（含 `fix/157-tail` 之前的 main）。
> 用途：后续所有解耦改动都以本表为棘轮起点，**只许下降，不许上升**。

## 1. 五条基线命令（实测退出码）

| 命令 | 退出码 | 关键输出 |
| --- | --- | --- |
| `node scripts/check-mono-boundaries.mjs` | 0 | 扫描 752 个文件，包分布见输出 |
| `node scripts/check-module-boundaries.mjs` | 0 | 规则 6 条；`src/features` 15 个 feature / 141 个文件；跨 feature 引用 1 处（allowlist 放行） |
| `node scripts/check-circular-deps.mjs` | 0 | 1130 个源码文件 / 3727 条依赖边（外部依赖 741 条跳过），1.07s |
| `pnpm type`（= `tsc -p tsconfig.json`） | 0 | 无输出 |
| `pnpm type:mobile`（= `tsc -p tsconfig.mobile.json --noEmit`） | 0 | 无输出 |

**这五条对 `apps/mobile` 的覆盖是空的**：`check-architecture` 的 `CONFIG.srcDir='src'`；
`check-module-boundaries` 只扫 `src/features`；`check-circular-deps` 只查 `src/**`；
`type` 的 `include` 只有 `src` + `rspack.config.ts`；`lint` 是 `oxlint src rspack.config.ts`。
`type:mobile` 只做类型检查，没有任何「跨层 import」判据。→ **补 `check-mobile-imports` 是下一阶段的第一件事。**

## 2. `apps/mobile → 根 src` 跨层引用基线

取数口径：遍历 `apps/mobile` 下全部 `.ts/.tsx/.js/.mjs`（排除 `node_modules`/`dist`/`.expo`），
取每条相对 import 说明符，按真实路径解析（`.js`→`.ts/.tsx` 回退、目录→`index.*`），
只统计**解析结果落在根 `src/`** 的边；落回 `apps/mobile` 自身的相对 import 不算跨层。

| 指标 | 基线值 |
| --- | --- |
| 扫描文件数 | 313 |
| **跨层边（穿越根 `src`）** | **303** |
| 跨层 import 方文件 | 115 |
| 被引根 `src` 目标文件 | 105 |
| **深引边（指向非 `index.*` 内部实现）** | **198** |
| 深引目标文件 | 88 |
| 其中 `src/i18n` 相关边 | 35 |

## 3. 与其他文档口径的对应关系（防止再抄错）

- 历史方案里的「**123 个文件**」是 `check-module-boundaries.mjs` 的扫描统计（15 feature / 123 文件），
  **与 `apps/mobile` 的跨层耦合无关**，不得作为解耦配额。
- `823a1414` 快照上的 235 / 76 / 85 同样是旧数，本表以 `c6439fcf` 实测为准。
- 裸 `grep '\.\./.*src/'` 得到的 354 含 119 条实际解析回 `apps/mobile` 自身的相对 import，是假数。

## 4. 棘轮规则

1. 任何改动后重跑第 2 节的统计脚本，`跨层边` 与 `深引边` **不得增加**。
2. 要新增跨层 import，必须在同一个 PR 里删掉至少等量的既有跨层 import。
3. 配额目标（按方案 §3.3 的四个切片）：S1-R routes 深引 ≤4、S2-P presentation 深引 ≤60、
   S3-A shell/adapters 深引 ≤40、S4-C shell 顶层 + bootstrap 深引 ≤20。
