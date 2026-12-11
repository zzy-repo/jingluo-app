# alpha（夹具）

- owner（负责人）：w8-04 夹具维护者
- 公开 API：`index.ts` 导出 `alpha`
- 数据归属：alpha 自己的数据，不跨 feature 落库
- 依赖白名单：`features/beta/index.ts`（跨 feature 只能走公开入口）
- 测试映射：`tests/unit/w8-04-d01-gate.test.mjs`

本目录是 `scripts/check-module-boundaries.mjs` 的**故意违规**夹具（MOD-DEEP-IMPORT）。
README 本身是合规的 —— 夹具只在一个点上违规，才能证明红来自那条规则。
