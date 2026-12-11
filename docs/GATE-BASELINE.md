# 门禁棘轮基线（GATE-BASELINE）

本文件说明两道依赖门禁的**棘轮（ratchet）机制**：

| 门禁 | 脚本 | 基线文件 |
| --- | --- | --- |
| 未声明依赖 | `scripts/check-undeclared-deps.mjs`（`pnpm check:undeclared`） | `scripts/baselines/undeclared-deps.json` |
| 模块边界（MOD-* / BND-*） | `scripts/check-module-boundaries.mjs`（`pnpm check:boundaries:matrix`） | `scripts/baselines/module-boundaries.json` |

## 0. 为什么要有它（验收标准 A⑥「防回流」）

这两道门禁原先在 CI 里是 `--report` 档：**只改退出码、不改判定**，抓到红线也拦不住合并 ——
「跑了」但没有「拦住」，等于没有门禁。而它们真抓到 17 处问题，且 17 处**全部落在 UI 主线领地**
（`packages/ui-native/**`、`apps/mobile/src/presentation/**`、`apps/mobile/app/**`），
依赖治理这条线不许改那些文件。于是只有两条路：

- 等 UI 主线清干净再阻断 —— 在此之前门禁一直是摆设，且没人知道什么时候能清完；
- **棘轮**：把存量登记成版本化基线，判定从「有没有违规」改成「有没有**基线外的新**违规」。

选了后者：存量不算红线，但**一处都不许再多**。这就是「防回流」——门禁从「报告器」变成「只进不出的锁」。

## 1. 判定逻辑

```
扫描 → 得到违规集合 V
baseline.entries = 已登记存量（每条带 rule / file / count / reason / owner / issue）
对 V 里每一项按规则算 key：
    命中基线条目 且 该条已用次数 < count  → known（基线内，通过）
    否则                                  → fresh（基线外，失败）
扫完后逐条核对基线：实际命中 0 次 = 条目过期；< count = 条目虚高（都只提示）
```

- **exit 0**：`fresh` 为空。存量再多也只打印「基线内（已知存量）」。
- **exit 1**：`fresh` 非空。逐条打印位置（`文件:行` + 规则 id + 说明）。
- **exit 2**：工具故障 —— 含基线文件缺失/解析失败/条目缺字段。
- **基线过期只提示、不改判定**（打印 `⚠ 基线过期 N 条`，仍然 exit 0）。
  原因：过期条目本身不危险，但不管它就会把棘轮腐化成永久豁免；写成 fail 又会让「修好一处」
  变成一次红 CI，反而劝退修。提示即可，review 时要求顺手删。

### 匹配键为什么不含行号

| 门禁 | key | count 含义 |
| --- | --- | --- |
| undeclared-deps | `rule + package + file` | 该文件里允许的 import 处数 |
| module-boundaries | `rule + file + spec` | 该文件里这条规则允许的命中处数 |

行号在 UI 主线手里天天漂（上方插一行就变），按行号匹配会把「挪了一行」误判成新增违规 → 误红。
按文件 + 次数匹配既抗漂移，又能挡住真正的新增：

- 新文件 import 同一个包 → 新 key，红；
- 同一文件多 import 一处 → 突破 count，红；
- 同一文件同一包挪了行 → key 不变、次数不变，绿；
- 改掉了 → 实际命中变少 → 报「基线过期」，提示删条目/下调 count。

## 2. 命令与开关

```bash
# 阻断档（CI 用这两个，不带任何 flag）
node scripts/check-undeclared-deps.mjs
node scripts/check-module-boundaries.mjs            # 全量（MOD-* + BND-*）
node scripts/check-module-boundaries.mjs --matrix-only   # 只跑依赖矩阵（CI 用这句）

# 本地排查：--report 只改退出码，判定照跑照打印（CI 不用它）
node scripts/check-undeclared-deps.mjs --report

# 核对总数：忽略基线，所有违规都算新增（等于棘轮之前的严格档）
node scripts/check-undeclared-deps.mjs --no-baseline
node scripts/check-module-boundaries.mjs --matrix-only --no-baseline

# 换一份基线（排查/演练）
node scripts/check-undeclared-deps.mjs --baseline /tmp/baseline.json
```

`--root <dir>` 指向测试夹具时**默认不带基线**：夹具树里没有基线文件，也不该自带豁免。
`--json` 的结构里多了 `baseline: { file, enabled, entries, known, fresh, stale }`，
`ok` 的含义是「基线外是否还有新增违规」——负向对照靠它判红。

## 3. 基线里的 17 处（15 条条目）与责任人

全部 `owner = ui-mainline`，关联单 `#19`（Monorepo 依赖治理）。**这些文件本线不得修改**。

### 3.1 `scripts/baselines/undeclared-deps.json` —— 4 个包 / 14 处

| # | 包 | 文件 | 行 | reason 摘要 |
| --- | --- | --- | --- | --- |
| 1 | `fflate` | `apps/mobile/src/presentation/settings/archiveZip.ts` | 15 | 归档导出压缩；`apps/mobile` 补 `dependencies`（版本对齐根的 0.8.3）需一次 install |
| 2 | `react-native-reanimated` | `packages/ui-native/src/chat/ReplyArea.tsx` | 36 | 聊天区动效；`ui-native` 补 peerDependencies 需一次 install 验证 |
| 3 | `react-native-reanimated` | `packages/ui-native/src/chat/ScrollToBottomButton.tsx` | 29 | 同上（回到底部按钮动画） |
| 4 | `react-native-reanimated` | `packages/ui-native/src/chat/Spectrum.tsx` | 30 | 同上（频谱动画） |
| 5 | `react-native-reanimated` | `packages/ui-native/src/chat/StreamCursor.tsx` | 28 | 同上（流式光标动画） |
| 6 | `react-native-reanimated` | `packages/ui-native/src/chat/VoiceButton.tsx` | 39 | 同上（语音按钮动画） |
| 7 | `react-native-reanimated` | `packages/ui-native/src/settings/SettingsDialogShell.tsx` | 9 | 同上（设置弹层切页过渡） |
| 8 | `react-native-svg` | `packages/ui-native/src/chat/DragMask.tsx` | 34 | SVG 绘制遮罩；与 reanimated 同一批 install |
| 9 | `react-native-svg` | `packages/ui-native/src/chat/FileIcon.tsx` | 18 | SVG 文件图标 |
| 10 | `react-native-svg` | `packages/ui-native/src/icons/icons14.tsx` | 13 | SVG 14px 图标集 |
| 11 | `react-native-svg` | `packages/ui-native/src/icons/icons16.tsx` | 13 | SVG 16px 图标集 |
| 12 | `react-native-svg` | `packages/ui-native/src/icons/icons20.tsx` | 13 | SVG 20px 图标集 |
| 13 | `react-native-svg` | `packages/ui-native/src/icons/iconsMisc.tsx` | 13 | SVG 杂项图标集 |
| 14 | `@shopify/flash-list` | `packages/ui-native/src/components/List.tsx` | 22 | 长列表虚拟滚动；`ui-native/package.json` 的 `matrixNote` 已登记「补 peer 需 install，由 Lead 统一决定」 |

> 每条 `count: 1`（该文件只允许 1 处 import）。收口动作：
> `apps/mobile` 的 `dependencies` 加 `fflate`；`packages/ui-native` 加 3 个 `peerDependencies`
> （reanimated / svg / flash-list）并跑一次 `pnpm install` 验证 peer 解析不炸 —— 一次安装批次做完，
> 然后把对应条目从基线删掉。

### 3.2 `scripts/baselines/module-boundaries.json` —— 2 处（1 条条目）

| 规则 | 文件 | 行 | spec | reason 摘要 |
| --- | --- | --- | --- | --- |
| `BND-APP-MOBILE-FORBIDDEN` | `apps/mobile/app/(screen)/sessions.tsx` | 26、34 | `../../../../src/presentation/settings/index.js` | RN 新壳会话屏仍复用旧壳屏幕层的设置弹层；收口要把这两行改成 `apps/mobile/src/presentation/` 自有实现或业务层 port，需连带重写该屏 ViewModel 与主题接线 |

`count: 2`（同一文件、同一 spec 的两处 import 合成一条，`lines` 字段仅记录首见行号供人看）。

## 4. 怎么加一条新基线条目

**默认答案是不许加。** 新增违规的正确处理是**改代码**。只有同时满足下面全部条件才允许进基线：

1. 违规文件**不在你可改的范围**（例如 UI 主线领地、别人的并行分支）；
2. 你有一个**明确、可执行**的收口动作，且已写进 `reason`；
3. 有**关联 Issue**（`issue` 字段，如 `#19`）承接这条收口；
4. `owner` 是真实责任人（本仓库存量一律 `ui-mainline`）。

格式（两个文件同构）：

```json
{
  "rule": "UNDECL-PKG",                        // 规则 id；undeclared 固定 UNDECL-PKG，boundaries 用 BND-*/MOD-*
  "member": "@jingluo/ui-native",              // 仅 undeclared：哪个 workspace 成员
  "package": "react-native-svg",               // 仅 undeclared：包名
  "file": "packages/ui-native/src/icons/icons16.tsx",   // 仓库相对 posix 路径，禁止通配
  "line": 13,                                  // 首见行号，仅供人看（不参与匹配）
  "spec": "../../../../src/presentation/settings/index.js",  // 仅 boundaries：import 说明符（参与匹配）
  "targetModule": "src/presentation",           // 仅 boundaries：仅供人看
  "count": 1,                                  // 必填正整数：该 key 允许的命中处数
  "reason": "为什么允许这条存量 + 收口动作是什么（≥4 字，实际写清楚）",
  "owner": "ui-mainline",
  "issue": "#19"
}
```

脚本会校验：`rule` / `file`（无通配）/ `count`（正整数）/ `reason` / `owner` / `issue` 齐全，
同一 key 不许重复登记。**缺任何一项直接 exit 2**（基线不允许糊弄，糊弄一次就成了永久豁免）。

加完在本地跑一遍：

```bash
node scripts/check-undeclared-deps.mjs            # 或 --matrix-only 那条
```

新条目应显示为「基线内」，且「过期」为 0。

## 5. 基线过期怎么处理

三种情况，都只打印 `⚠ 基线过期 N 条`（exit 0）：

| 提示 | 含义 | 处理 |
| --- | --- | --- |
| `已无对应违规（那处改掉了 / 文件挪走了）→ 请删除该条目` | 违规已被修好或文件没了 | **删掉该条目**（这正是棘轮变小的时候，删了才算真收紧） |
| `声明 count=2 但实际只剩 1 处 → 请把 count 下调到 1` | 部分修好 | 把 `count` 改成实际值 |
| （文件被删） | 同第一行 | 删条目 |

纪律：**PR 里修好一处存量，就必须在同一个 PR 里删掉对应基线条目**，否则下一个人看到的是
「还在豁免」，而实际代码已经干净 —— 基线与代码不同步时，棘轮就退化成一张过期的白名单。
Review 时把「过期提示」当作待处理项看一眼即可，不必让它变红。

## 6. CI 接线

`.github/workflows/ci.yml`（`checks` job）：

| 步骤 | 改动 |
| --- | --- |
| `未声明依赖（check:undeclared，阻断档 + 棘轮基线）` | `pnpm run check:undeclared` —— 去掉原 `-- --report` |
| `模块依赖矩阵（check:boundaries:matrix，阻断档 + 棘轮基线）` | `pnpm run check:boundaries:matrix` —— 去掉原 `-- --report` |

`--report` 开关**保留**（本地排查有人要用），只是 CI 不再用它。

两条负向对照仍然保留，且改成需要**基线外**的违规 + 断言 `exit 1`：

- undeclared：往 `packages/design-tokens/` 塞 `import 'left-pad-not-a-real-dependency'`（不存在的包，必然在基线外）；
- boundaries：往 `packages/design-tokens/` 塞 `import '@jingluo/ui-native'`（零依赖包的新边，必然在基线外）。

两处都不碰 UI 领地；造的违规都**不可能**命中基线（基线里没有 design-tokens 的任何条目），
所以「负向对照仍然会红」这件事继续成立。阻断档下命令本来就该 exit 1，
因此脚本里用 `set +e` 取退出码再断言 `code -eq 1 && ok=false`（原来靠 `--report` 让退出码为 0 的写法已不适用）。

## 7. 相关

- 同类的既有棘轮用法：`tests/test-layout-baseline.json`（`scripts/check-test-layout.mjs`）、
  `scripts/log-coverage-baseline.json`（`scripts/check-log-coverage.mjs`）。
- 规则真源：`scripts/lib/import-graph.mjs`（import 解析）、`scripts/lib/boundary-rules.mjs`（BND-* 矩阵）。
  本次改动**没有**动这两个文件的规则内容，只加了基线加载与判定。
