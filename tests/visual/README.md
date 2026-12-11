# tests/visual —— 视觉回归基线

入口不在这里，在 `scripts/visual-regression.mjs`（与 `tests/golden` + `tests/run-golden.mjs` 同一套路：
套件自己的 runner，不进 `run-layer.mjs` 的分层枚举，所以本目录**不放** `*.test.mjs`）。

```bash
node scripts/visual-regression.mjs                                  # 比对（永不写基线）
node scripts/visual-regression.mjs --update-baseline --i-have-reviewed   # 重录（本机、且只在本机）
```

基线的含义、判据、审批流程、覆盖清单：见 [`docs/VISUAL-REGRESSION.md`](../../docs/VISUAL-REGRESSION.md)。
