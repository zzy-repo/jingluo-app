# `@jingluo/testing` —— 测试替身（fakes）的唯一存放地

## 这里放什么

只放**测试替身**：内存实现、故障注入桩、可控时钟/计数器这一类「行为对得上合同、但绝不落盘/不联网」的东西。
当前只有两个，都由 Phase 2 从 `src/services/platform/` 迁入：

| 子路径 | 文件 | 替身对象 | 依赖的契约 |
|---|---|---|---|
| `@jingluo/testing/fakes/file-port` | `src/fakes/file-port.ts` | `FilePort`（+ 供 Web 适配器注入的内存 `ByteStore`） | `@jingluo/contracts/files` |
| `@jingluo/testing/fakes/secure-store` | `src/fakes/secure-store.ts` | `SecureStorePort` | `@jingluo/contracts/security` |

## 铁律：本包只能被测试引用

- **严禁**被 `apps/**` 的生产入口、`packages/core`、`packages/infrastructure`、`packages/contracts` import。
- 只允许 `tests/**` 引用；其它包若真需要，只能写进 **`devDependencies`**，绝不进 `dependencies` 或生产构建图。
- 由 `scripts/check-mono-boundaries.mjs` 的 **`MONO-NO-FAKE-IN-PROD`** 强制（命中即 error，没有豁免额度）：
  按文件名（`*Fake`）、包名（`@jingluo/testing`）与过渡门面路径（`services/platform/*Fake`）三种口径识别。

为什么这条必须硬：内存版 `FilePort` 进了产物，就等于把「文件真的落盘了吗」这个问题的答案
永远改成「是」（它只写一个 `Map`）。病灶 4 就是这么来的 —— 替身与生产代码同目录，谁都能顺手 import。

## 与 `src/services/platform/*Fake.ts` 的关系（过渡，不是双份）

```
src/services/platform/filePortFake.ts      → 一行 export * from packages/testing/src/fakes/file-port.ts
src/services/platform/secureStoreFake.ts   → 一行 export * from packages/testing/src/fakes/secure-store.ts
```

- 这两个文件**只是过渡门面**：Phase 2 保留它们，是为了不打断既有单测的 import 路径；
  真源只有本包一处，门面里没有任何实现。
- 门面存在意味着「生产代码仍能 import 到 Fake」—— 这正是方案病灶 4 残留的形态，
  所以门禁对门面路径单独识别（`services/platform/*Fake`），生产代码一旦引用立刻红。
- **Phase 6 删除这两组门面**（`src/services/platform/*Fake.ts` 与 `tests/fixtures/platform-fakes/*PortFake.ts`），调用方改走 `@jingluo/testing/fakes/*`。

## exports 纪律

`package.json` 的 `exports` 只开两个具体的 fake 子路径，**不写 `"./*"` 通配**。
通配会让本包退化成「可任意深层导入的内部目录」，`src/fakes/` 里将来加什么都会被生产代码顺手引走；
`tests/unit/p2c-fakes-isolation.test.mjs` 守着这条。

## 解析说明

仓库当前**没有 pnpm workspace 链接**（不 install）：运行期由 `tests/helpers/dom-env.mjs` 的
`resolveWorkspacePackage` 把 `@jingluo/<pkg>/<sub>` 映射到 `packages/<pkg>/src/<sub>.ts`，
类型期靠 tsconfig 的 `paths`。真接 pnpm 后改回 workspace 依赖并删掉那两条兜底。

## 唯一允许放测试替身的地方（Phase 5 复核）

**全仓能放测试替身的只有本包一处。** 判据不是「文件叫什么」，而是「真源在谁那里、谁 import 它」：

| 位置 | 是什么 | 状态 |
|---|---|---|
| `packages/testing/src/fakes/*` | 替身**真源**，通过本包 `exports` 暴露 | ✅ 唯一合法落点 |
| `src/services/platform/*Fake.ts`（`filePortFake` / `secureStoreFake`） | Phase 2 的**过渡门面**：一行 `export *` 指向本包，门面里没有实现 | ⏳ 待删（**Phase 6**） |
| `tests/fixtures/platform-fakes/*PortFake.ts`（`appUpdatePortFake` / `checkoutPortFake` / `clipboardAudioPortFake` / `deviceIdentityPortFake` / `lifecyclePortFake`） | W8-16 六端口的替身，与契约、Web 实现同目录 | ⏳ 待搬（**Phase 6**） |

第二、三行都是**过渡门面**，不是第二份实现。它们的危害不在「多一个文件」，而在「生产代码仍能
import 到替身」—— 这正是方案 §1.2 病灶 4 的残留形态，所以：

- 门禁 `MONO-NO-FAKE-IN-PROD` 对三类形态分别识别：`*Fake` 文件名、`@jingluo/testing` 包名、
  `services/platform/*Fake` 过渡门面路径（命中即 error，没有豁免额度）；
- 该门禁对**相对**说明符抓不到 Fake（相对路径先走 `MONO-CROSS-PKG-REL` 分支），所以另有
  `tests/unit/p5b-prod-no-fake.test.mjs` 扫 `apps/mobile/app/**` 与 `apps/mobile/src/**` 兜这一刀；
- Phase 5 已把生产入口对这 5 个 `*PortFake` 的引用摘掉（`apps/mobile/app/_layout.tsx` →
  `apps/mobile/src/shell/adapters/productionPorts.ts`：能接真实现的接 `AppState`，接不了的自报
  `blocked/not-implemented` 并抛错）。**文件没删**：`tests/unit/w8-16-platform-adapters-contract.test.mjs`
  仍在用它们做正/负向对照。

### Phase 6 的删除动作（照这个顺序做，别一把删）

1. 把 `tests/fixtures/platform-fakes/*PortFake.ts` 搬进本包（`src/fakes/port-lifecycle.ts` 之类），
   在 `package.json` 的 `exports` 里逐个开子路径（**仍然不写 `"./*"`**）；
2. 把 `tests/unit/w8-16-platform-adapters-contract.test.mjs` 等调用方改成走 `@jingluo/testing/*`；
3. 删掉 `src/services/platform/*Fake.ts` 与 `tests/fixtures/platform-fakes/*PortFake.ts` 两组门面；
4. 同步删 `MONO-NO-FAKE-IN-PROD` 里针对门面路径的那条判据（门面不存在了，判据留着就是僵尸规则）。
