# `@jingluo/build-config` · Monorepo 公共构建配置基座

Issue #19 第 1 项。这个包**只有配置、没有代码**：把「全仓该怎么编译 / 该怎么 lint」收成一处真源，
各包 `extends` 它，而不是各自抄一份 `compilerOptions` 与 130 行 oxlint 规则。

| 导出面 | 文件 | 作用 |
| --- | --- | --- |
| `@jingluo/build-config/tsconfig/base.json` | `tsconfig/base.json` | **全仓共享 compilerOptions**：逐条抄自仓库根 `tsconfig.json`（strict / target ESNext / NodeNext / jsx react-jsx / lib DOM+ESNext / types node / noUnused* / noImplicit* / skipLibCheck …）。**不含** `include`/`exclude`/`files` —— 继承方必须自己写 include。 |
| `@jingluo/build-config/tsconfig/package.json` | `tsconfig/package.json` | **包（`packages/*`）预设**：在 base 之上固定产物形态 —— `noEmit: true`，`declaration`/`declarationMap`/`sourceMap`/`composite`/`incremental` 全关。理由：本仓库的包是**源码包**（`exports` 直接指 `.ts`），没有 `dist/`，composite 无处落盘。 |
| `@jingluo/build-config/oxlint.json` | `oxlint.json` | **共享 lint 规则**：`plugins` / `categories` / `env` / `rules` 逐条抄自根 `.oxlintrc.json`，等价不加严。故意没搬 `$schema`（路径相对根）与 `ignorePatterns: ["src/services/memory/**"]`（根 Web 树专用的 vendored 目录豁免，见 #417）。 |

## 怎么继承

### 1. 包（`packages/*`）：源码包，零 DOM

```jsonc
// packages/<pkg>/tsconfig.json
{
  "extends": "@jingluo/build-config/tsconfig/package.json",
  "compilerOptions": {
    "lib": ["ESNext"],   // 包内收紧才写这里；「与根一致」的部分别抄
    "types": []
  },
  "include": ["./**/*.ts"],
  "exclude": ["./**/*.test.ts"]
}
```

要点：

- **收紧是包的事，base 不动。** base 的口径是「和根 `tsconfig.json` 一致」；某个包要把 DOM 类型摘掉、
  要加 `paths`、要换 `lib`，都在自己的 tsconfig 里覆盖。
- **`extends` 的写法有两种，语义等价**：
  - 包名写法 `"@jingluo/build-config/tsconfig/package.json"` —— **推荐**，需要在包的 `devDependencies`
    里声明 `"@jingluo/build-config": "workspace:*"` 并让 pnpm 建好 `node_modules` 链接；
  - 相对写法 `"../build-config/tsconfig/package.json"` —— 不依赖 install 也能 `npx tsc -p` 跑通，
    在没有链接的环境（例如禁止 install 的并行开发期）用它。
- **`include` 一定要写。** 根 `tsconfig.json` 的 include 只有 `["src", "rspack.config.ts"]`，
  不带过来的话，`tsc -p` 会「通过」但实际上一个文件都没检查。

### 2. 应用（`apps/*`）：需要 DOM / JSX 的

```jsonc
// apps/<app>/tsconfig.json
{
  "extends": "@jingluo/build-config/tsconfig/base.json",
  "compilerOptions": { "paths": { /* 应用自己的模块映射 */ } },
  "include": ["src", "app", "web"]
}
```

应用要的是 base 的 strict 开关与 `module: NodeNext` 口径；产物由 bundler（rspack / Metro）出，
所以不用 `tsconfig/package.json` 那个「源码包 noEmit」预设。

### 3. lint

```jsonc
// 包的 .oxlintrc.json
{ "extends": ["./node_modules/@jingluo/build-config/oxlint.json"], "ignorePatterns": ["dist/**"] }
```

或者一次性从根跑：`oxlint -c packages/build-config/oxlint.json packages/<pkg>/src`。

## 接口封装：只许从包入口 import

**外部只许经 `exports` 里声明的那三个子路径引用，禁 deep import**（本包没有 `.` 入口，
也没有 `src/`：它只有配置，没有运行时代码）。合法写法：

```jsonc
{ "extends": "@jingluo/build-config/tsconfig/package.json" }
{ "extends": ["./node_modules/@jingluo/build-config/oxlint.json"] }
```

`exports` 就三条：`./tsconfig/base.json`、`./tsconfig/package.json`、`./oxlint.json`。
别去引 `tsconfig.check.json` / `verify/minimal.ts` —— 那两个是**本包自测**用的靶子（见下节），
不是对外契约。

## 独立验证（包级独立性）

```bash
cd packages/build-config
npx tsc -p tsconfig.check.json --noEmit   # pnpm typecheck：证明两个预设能被 tsc 解析
node --test                               # pnpm test：配置本身的结构与等价性
```

- `tsconfig.check.json` 是 typecheck 的靶子：它 `extends` 导出面里的那个预设
  （`./tsconfig/package.json` → `./base.json`），`include` 指向 `verify/minimal.ts`，
  **不覆盖任何 compilerOptions**。预设写坏（开关名拼错、extends 断链、JSONC 语法错）→ `tsc` 立刻红。
  `verify/minimal.ts` 只是让 `tsc -p` 有输入（否则 TS18003），其中用了几处只有 strict 口径下
  才成立的写法，兼作「strict 真的开着」的探针。
- `verify.test.mjs`：合法 JSONC + extends 链路可解析 + check 配置自洽 + exports 收口 +
  `oxlint.json` 与根 `.oxlintrc.json` **逐条等价（101 === 101）**。

## 边界（本轮刻意不做）

- **不改** 根 `tsconfig.json`、根 `package.json` 里既有条目、`.github/workflows/ci.yml` 去引用本包 ——
  那三处正在被其它并行改动占用，接线留到合并时做（合并后的目标形态见上文的继承示例）。
- 根 `.oxlintrc.json` 保持原样：本包的 `oxlint.json` 是它的**副本**，不是被它反向引用。
  两边等价性靠「改动时同改两处」，等接线那一步再把根换成 `extends`。
