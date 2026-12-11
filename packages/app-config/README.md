# @jingluo/app-config

共享业务层**唯一**允许接触构建期配置的出口（Issue #5 / #6）。

## 为什么要有这个包

改造前，共享层（`src/features/**`、`src/services/**`、`src/infrastructure/**`）在模块顶层直接读五个
构建期全局：

| 标识符 | 含义 |
| --- | --- |
| `__ENDPOINTS__` | 端点表（chat / invite / feedback / legacyHosts / 分发机） |
| `__API_ORIGIN__` | 公开 API 地址 |
| `__INTERNAL_BUILD__` | 是否内测构建 |
| `__APP_VERSION__` | 版本名 |
| `__APP_VERSION_CODE__` | versionCode |

问题不是「全局不好看」，而是**业务代码因此依赖了具体构建工具的注入手法**：

- 旧壳 rspack：`DefinePlugin` 编译期把标识符**直替**成字面量（`globalThis.__X` 形式的读法它不换，
  实测见 `rspack.config.ts` 的注释）；
- 新壳 Expo/Metro：`apps/mobile/babel.config.js` 往文件顶部插 `globalThis.__X = <字面量>`（运行时定义）；
- node 单测：`tests/helpers/injected.mjs` 预加载兜底。

三种壳、两套语义，业务层却按「标识符一定在」来写。任何一个壳的注入断了，坏的是业务代码，
而且报错点（`ReferenceError: __ENDPOINTS__ is not defined`）离原因很远。

现在这五个标识符**只允许出现在 `src/runtime.ts`**，其余源码一律：

```ts
import { getAppConfig, getChatBaseUrl } from '../../../packages/app-config/src/index.js'

const base = getChatBaseUrl()          // 便利访问器
const all = getAppConfig()             // 一次拿全
```

两个构建工具退化成**注入实现**：注入照旧，但它们不再是业务代码的前提。

## 接口封装：只许从包入口 import

**外部只许从包入口 import，禁 deep import。** 合法写法只有一种：

```ts
import { getAppConfig, getChatBaseUrl } from '@jingluo/app-config'
```

`package.json#exports` 只开 `.` 一个入口（`types` / `default` 都指向 `./src/index.ts`），
`src/runtime.ts` / `src/schema.ts` 是**内部实现**，不出现在导出面上 ——
`import ... from '@jingluo/app-config/src/runtime'` 这类深路径不受支持，改内部实现时不承诺兼容。
新增对外能力就加到 `src/index.ts`，不要开子路径。

> 门禁脚本（禁 deep import 的静态检查）由 Issue #19 的另一部分负责接入；本包这里只保证
> 导出面本身是干净的。

### 唯一的例外：构建期的 `identity.mjs`（不是 exports 子路径）

`identity.mjs` + `identity.d.mts`（`loadAppIdentity()`，读并校验 `config/appIdentity.json`）是
**Node 构建/校验脚本专用**的模块，`import` 了 `node:fs`，**不进 exports 面**（上面的单入口规矩照样成立：
`Object.keys(exports)` 仍然只有 `["."]`），也**不许 app 代码 import**（打进 bundle 会把 `node:fs` 拖进
RN/Web 产物）。

为什么放在本包：它有两个消费方 —— 根 `scripts/**` 的构建/校验脚本与移动端自己的体检脚本
（`apps/mobile/scripts/cross-platform-check.mjs` 要取包名去 `adb` 查设备上装没装）。模块边界矩阵
（`scripts/lib/boundary-rules.mjs` 的 `apps/mobile` 行）规定新壳只能依赖 `packages/*` 与业务层、
**不能依赖根 `scripts/*`**，所以读取器归位到这个两端都允许依赖的包；`scripts/lib/appIdentity.mjs`
从这里 re-export，「已发布身份」的断言与字面量扫描仍留那边（那是门禁，不是读取）。实现只有一份。

消费方式（monorepo 内部，走相对路径，不经包名子路径）：

```js
import { loadAppIdentity } from '../../../packages/app-config/identity.mjs'
```

> 为什么不开 `./identity` 子路径：本包的 `exports` 直接指向 `.ts` 源码、由打包器做 `.js → .ts`
> 解析，多开一个入口会把「哪些是运行时、哪些是构建期」搅在一起；而且包内测试钉死了「只许 `.`
> 一个入口」。构建期消费者都是 Node 脚本，相对路径已经足够，且边界门禁同样认得这条边。

## 独立验证（包级独立性）

不依赖仓库根、不依赖其它包，本包自己就能验：

```bash
cd packages/app-config
npx tsc -p tsconfig.json --noEmit   # pnpm typecheck
node --test                         # pnpm test
```

- `tsconfig.json` 用**相对路径** `extends "../build-config/tsconfig/package.json"`
  （workspace 还没 link，包名写法在没有 `node_modules/@jingluo/build-config` 的环境里解析失败；
  装包之后可换成 `"@jingluo/build-config/tsconfig/package.json"`，语义等价）。`include` 覆盖
  `src/**/*.ts`，只排除测试文件（测试跑在 `node --test` 的类型剥离下，需要 `@types/node` ≥ 22 的
  `registerHooks` 类型）。
- `src/env.d.ts`：五个构建期全局的**类型声明**（只有类型，没有值）。声明跟着代码走，
  所以本包单独 `tsc -p` 不会因为「根 `src/env.d.ts` 看不见」而 `Cannot find name '__ENDPOINTS__'`。
- `src/app-config.test.ts`：`node --test` 的独立验证 —— 缺值口径、注入生效（含 `false` / `0` 边界）、
  版本注入、导出面「不多不少」、exports 收口。它不依赖 `tests/helpers/**`。

## 缺值的口径

缺字段时给**显式默认值**（地址空串、版本空串 / 0、开关 false），并在
`process.env.NODE_ENV !== 'production'` 时 `console.warn` 一次（生产静默）。
默认值的语义是「没有」，不是「编一个能用的地址」—— 空串在下游一律被当作「没配」。

## 零依赖、零构建

`exports` 直接指向 `.ts` 源码：rspack 用 `extensionAlias` 解析 `.js → .ts`，Metro 有自己的
`.js → .ts` 兜底，node 单测用 `--experimental-transform-types`；包本身不引任何依赖，也没有 build 步骤。

## 不要在别处复制配置

- 地址 / 端口 / 版本 / 包名的字面量副本：`scripts/check-config-parity.mjs` 与
  `pnpm check:ip`、`check:endpoints` 一起盯。
- 新增字段：先改 `src/schema.ts`，再改对应的真源文件（`config/endpoints.json` /
  `config/appIdentity.json` / 根 `package.json`）—— 少一边 `check:config` 就红。
