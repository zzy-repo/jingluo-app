# alpha（夹具）

- owner（负责人）：w8-04 夹具维护者
- 公开 API：`index.ts` 导出 `alpha`
- 数据归属：alpha 自己的数据
- 依赖白名单：见 `index.ts` / `view.ts` 头部的 `// mod-deps:` 声明
- 测试映射：`tests/unit/w8-04-d01-gate.test.mjs`

本目录是 `scripts/check-module-boundaries.mjs` 的故意违规夹具（d01-cross-feature-internal）。
README 合规，违规只出在依赖声明与引用路径上。
