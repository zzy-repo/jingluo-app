# beta（夹具）

- owner（负责人）：w8-04 夹具维护者
- 公开 API：`index.ts` 导出 `beta`；`internal/` 不对外
- 数据归属：beta 自己的数据
- 依赖白名单：无（夹具里 beta 不依赖任何 feature）
- 测试映射：`tests/unit/w8-04-d01-gate.test.mjs`

`internal/secret.ts` 是给「跨 feature 取内部文件 = 违规」用的靶子。
