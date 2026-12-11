# F10 settings（用户设置 / 缺省与显式的区分 / 提示词解析）

逻辑模块：目录 + 公开 `index.ts`。不含 UI，不碰 `localStorage`，存储经端口注入。

## owner（负责人）

W8-07。键的白名单（`owner` 字段）是跨 feature 的契约：改它必须同步 `models` / `accounts`
的 README 与 `tests/unit/w8-07-feat-models-settings-memory.test.mjs`。

## 公开 API

| 用例 | 入口 | 说明 |
| --- | --- | --- |
| 读 | `get(deps, spec)` | 返回 `explicit` / `default` / `corrupt` 三态之一，**不把「没动过」和「存了缺省值」压平** |
| 写 | `update(deps, spec, value)` | 只允许 `owner: 'settings'` 的键；返回 `explicit` |
| 恢复默认 | `restoreDefault(deps, spec)` | **删键**（不是写回缺省值），返回 `default` |
| 提示词 | `resolvePrompt({builtinInstruction, customInstruction, appendInstruction?})` | 自定义指令优先；损坏时抛错，绝不静默退回内置文案 |

错误码：`not-owned` / `corrupt-value`（`SettingsError.code`）。

## 数据归属（谁拥有哪个事实）

| 事实 | 归属 | 本模块的角色 |
| --- | --- | --- |
| 阅读/语言/主题/自定义指令等**用户设定值** | **本模块**（`SettingsStorePort` 背后的 localStorage 键） | 唯一所有者 |
| 某个键的缺省值 | 键的 spec（`SettingSpec.defaultValue`，由调用方声明） | 只读，不集中囤一份「全部缺省值」表 |
| 模型设置（当前来源、模型、地址） | **F04 models** | 不存；`owner: 'models'` 的键直接拒绝写入 |
| 账户 / 登录态 | **F05 accounts** | 同上，`owner: 'accounts'` 拒绝 |
| 内置指令文案 | i18n / 产品配置 | 由调用方以 `builtinInstruction` 传入，模块内不写文案常量 |

「缺省 vs 显式」是这一层最重要的语义：`get` 的返回带 `status`，调用方据此回答
「用户到底有没有动过这一项」，并让「恢复默认」只影响真正显式设置过的键。

## 依赖白名单

- **零**外部 import：本目录只用自身文件（`domain/*` / `ports/*` 由 `index.ts` 内部引用）。
  存储、时间（如需）全部经端口注入。

禁止：直接摸 `localStorage` / `sessionStorage` / `idb` / `@capacitor/*` / `src/app/**` /
`src/components/**`、其他 feature 的深层路径、`services/chat/db.ts`。

## 端口

- `SettingsStorePort.read/write/erase(key)` —— 纯键值，无「清空全部」能力。

`ports/fake.ts` 暴露原始 `Map`，用例可以直接构造「损坏值」与断言「删键」。

## 测试映射

`tests/unit/w8-07-feat-models-settings-memory.test.mjs`：

- 缺省 vs 显式：未写过 → `default`；`update` 后 → `explicit`；`restoreDefault` 后存储里键消失、状态回 `default`。
- 不重复保存：`owner: 'models'` / `'accounts'` 的 spec 调 `update` 必须抛 `not-owned`（负向对照）。
- 损坏值：把存储里塞进非法 JSON，`get` 返回 `corrupt`，`resolvePrompt` 抛 `corrupt-value`
  ——而不是安静地用内置文案顶替用户写的内容。

## 已知边界

- 端口的生产实现（接到现有 zustand store / localStorage）需要 shell 层接线，不在本包 write scope 内。
- 本模块不判断「哪些键允许用户改」这类产品策略；那是设置页（presentation）与产品配置的事。
