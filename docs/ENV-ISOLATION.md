# 环境隔离规范（Environment Isolation Standard）

> **本文件是本仓库「环境隔离 / 可共享判据」的唯一规范来源。**
> 原环境共享策略文档（`ENV-SHARING-POLICY.md`，已并入本文件并删除），不要再新建第二份环境策略文档 ——
> 两份平行文档就是上一轮内容漂移（`.npmrc` 写着旧值、`pnpm-workspace.yaml` 写着新值、
> 文档写着第三种值）的成因。
>
> 一句话结论：**每个 worktree 的虚拟 store 用仓库内相对路径 `.pnpm-store`**（配置文件只有一份，
> 行为天然 per-worktree，且绝不嵌套）；**全局 CAS `<store-global>` 可以放心共享**；
> **可变、单文件覆盖写、目录级清理的东西必须隔离**。
>
> 相关实现：`scripts/check-env-conflicts.mjs`（静态冲突检测，只读）、
> `scripts/worktree-init.mjs`（worktree 初始化，默认 dry-run，**当前仍未跟上本文的相对路径方案**，
> 见第 7.2 节）、`scripts/build/lib/paths.mjs`（构建数据通道路径）。

>
> **路径占位约定（#533 起）**：本文记录的是事故当时那台 Windows 机器上的实测。为避免把
> 本机绝对路径写进仓库（`check-repo-hygiene` 的 `[win-drive]` 规则），原文的盘符路径
> 统一换成了下列占位符；**原值保留在 #533 / #291 的事故记录里**，换台机器就不一样，别照抄。
>
> `<repo>` 本仓库主树 · `<ui-repo>` 与本仓库共享 git 对象库的 UI 主线 worktree ·
> `<store-global>` 全局 CAS store（pnpm 内容寻址） · `<store-shared>` UI 主线独占的虚拟 store 根 ·
> `<store-build>` 构建树自己的 store 根 · `<store-legacy>` 旧绝对路径方案的 store 根 ·
> `<worktree>` / `<worktree-env>` / `<worktree-build>` 各 worktree 根目录 ·
> `<worktrees>` 存放 worktree 的父目录 · `<tmp>` 系统临时目录（`%TEMP%` / `os.tmpdir()`） ·
> `<drive>` MSYS 下的盘符挂载点。

---

## 1. 冲突模型：为什么"store 嵌套"会互相清空

### 1.1 事故复盘（2026-11-30 实测，非推测）

pnpm 的 `virtualStoreDir`（虚拟 store）是**该 worktree 独占**的目录：里面每个子目录是一个
已解包的包实例（`<name>@<version>_<hash>/node_modules/<name>`），worktree 里各包的
`node_modules/<pkg>` 全是**指向它的符号链接**。

实测证据：

```
$ ls -la <repo>/node_modules/clsx
lrwxrwxrwx ... node_modules/clsx -> <store-shared>\\vstore\\clsx@2.1.1\\node_modules\\clsx
```

而同机另一条线 `<ui-repo>`（UI 主线，与本仓库同一 git 对象库的另一个 worktree）的
`virtualStoreDir` 是：

```yaml
# <ui-repo>/pnpm-workspace.yaml:20
virtualStoreDir: <store-shared>
```

也就是说：**它把整个 `<store-shared>` 当作自己的虚拟 store 根目录**，而我方的 `<store-shared>/vstore`
恰好就长在它根目录里面。这是**已确认的冲突源**。

### 1.2 冲突是怎么发生的

pnpm 每次 `install` 都会让虚拟 store 与当前 lockfile 对齐：**不属于本次 lockfile 的
条目会被删掉**（否则 `node_modules` 里会残留上一版依赖）。所以：

```
<ui-repo> 跑 pnpm install
  → 它认为 <store-shared> 下只该有自己 lockfile 里的包
  → <store-shared>/vstore/（全是"不认识的目录"）被整个清掉
  → <repo>/node_modules/* 的符号链接全部指向不存在的路径 = 断链
  → 构建 / tsc / dev server 全线报 "Cannot find module"
```

**关键点：这不是权限问题，也不是并发写坏文件**，而是两个 worktree 对"谁的目录"有
互斥主张，pnpm 只是忠实执行了"清理不属于我的东西"。**任何一方 install 都会伤到另一方，
且先动手的总是受害者看不见的那一方。**

### 1.3 嵌套判据（一条就够）

> 若 worktree A 的 `virtualStoreDir` 是 worktree B 的 `virtualStoreDir` 的**子路径**，
> 则 B 每次 install 都会破坏 A。**两个 store 必须平级、互不包含。**

注意判据要按**路径分段**比较，不能用字符串前缀：旧 store 根 `<store-legacy>` 的目录名以 UI store 根
`<store-shared>` 的目录名开头（原值分别是 `pn-stores` / `pn`），但前者并不在后者里面。
`scripts/worktree-init.mjs` 的 `isInside()` 与
`scripts/check-env-conflicts.mjs` 的 `isInsideOrEqual()` 都按分段实现，这条保护由它们守着。

**相对路径同样要过这条判据**：`.pnpm-store` 先按 worktree 根解析成绝对路径再比较
（`check-env-conflicts.mjs` 的 `resolveStorePath()` 就是这么做的），不存在"相对路径就免检"。

### 1.4 第二类根因：git 跟踪的配置文件 × per-worktree 的值

嵌套只是"两个 store 打架"。还独立发生过一次**更隐蔽**的事故，它决定了本文件的最终形态：

> `pnpm-workspace.yaml` 由 **git 跟踪**，所有 worktree 检出的是**同一份文件内容**。
> 于是把 `virtualStoreDir` 写死成绝对路径 `<store-legacy>/wt-<id>` 时，**任何人在任何
> worktree 改这一项并提交，就静默改掉了其他所有 worktree 的取值**。

实测事故：`jingluo-env` 把 `virtualStoreDir: <store-legacy>/wt-env` 提交进 main 之后，
**主树 `<repo>` 的 `virtualStoreDir` 也被改成了别人的路径**，而主树的
`node_modules` 实物链接还指向 `<store-legacy>/wt-main` —— 配置与实物对不上。下一次谁在主树
跑 install，pnpm 就会按"别人的"路径重建整棵 `node_modules`。

**解法：用仓库内相对路径 `.pnpm-store`。** 相对值在**每个 worktree 自己的根目录**下解析，
于是：

| 关心的事 | 绝对路径 `<store-legacy>/wt-<id>` | 相对路径 `.pnpm-store` |
| --- | --- | --- |
| 配置真源 | 每个 worktree 一套值（但文件只有一份，谁提交谁覆盖） | **只有一份值**，无需本地覆盖文件 |
| 改一个 worktree 的配置 | ❌ 静默污染其他所有 worktree | ✅ 只影响自己（同一个值，各自解析） |
| 新建 worktree | 必须记得手动改一行，忘了就嵌套/串用 | 天然独立，零配置 |
| 嵌套风险 | 需要靠脚本硬保护拦 | 结构上天然不嵌套（见 7.1 的残留纪律） |

这就是"**配置一份、行为 per-worktree**"：把 per-worktree 的差异交给路径解析，而不是交给
"人记得改 / 记得别提交"。

---

## 2. 目录规约（当前方案）

### 2.1 路径表

| 用途 | 路径 | 所有权 / 可否共享 |
| --- | --- | --- |
| 全局 CAS store（内容寻址） | `<store-global>` | **共享**（pnpm 有文件锁 + 内容寻址） |
| **各 worktree 虚拟 store（当前方案）** | `<worktree>/.pnpm-store`<br>配置：`pnpm-workspace.yaml` → `virtualStoreDir: .pnpm-store` | **只属该 worktree**，被 git 忽略 |
| 数据通道（构建中间产物） | `$TMP/jingluo-build/<worktree-id>/` | **只属该 worktree**（见第 5 节） |
| UI 主线 store 根 | `<store-shared>` | **只属 `<ui-repo>`，禁止任何其它 worktree 使用** |
| 旧方案（**已废弃**，仅历史） | `<store-legacy>/wt-<id>` | 绝对路径写法，见 2.3 |

`.pnpm-store/` 已在 `.gitignore` 中（`a95d8dd` 引入）：里面有 769M 硬链接实体，绝不能进版本库。

### 2.2 为什么是 `.pnpm-store` 而不是默认的 `node_modules/.pnpm`

Windows 长路径。CMake 会把源文件绝对路径镜像进 `.cxx` 对象目录，使**包根绝对路径在一条
对象路径里出现两次**（实测 `react-native-screens` 最深 337 字符、`react-native-worklets`
379 字符）。默认前缀 `<repo>/node_modules/.pnpm/`（按原值计）有 35 字符；`.pnpm-store` 比它
**短 7 字符**，比原绝对路径方案 `<store-legacy>/wt-<id>` **短 3 字符**，是三种写法里最短的。

`virtualStoreDirMaxLength` 继续保留缩短 store 内目录名的作用，取值仍由各 worktree 自己维护
（主线 36 / 构建树 24）。实测 pnpm 12.21.0 默认值是 60（不是文档常说的 120）。

### 2.3 为什么不用绝对路径 `<store-legacy>/wt-<id>`（历史沿革）

> ⚠ 下面两种写法**已过时，不要再用**，保留在此只为读懂历史文档、历史提交与盘上的旧目录。

- `virtualStoreDir: <store-legacy>/wt-<id>` —— 2026-11-30 之前的方案。缺点是本文 1.4 描述的
  "git 共享文件被任意 worktree 改写"；盘上仍留有它的产物（`<store-legacy>/wt-main` 等）。
- `virtualStoreDir: <store-shared>/vstore`（主树原值）/ `<store-build>`（构建树原值）—— 更早的绝对路径方案，
  前者正是 1.1 事故的形态（嵌套在 `<store-shared>` 里）。

### 2.4 相对路径下的残留纪律

1. **不要把一个 worktree 建在另一个 worktree 的 `.pnpm-store` 里面** —— 那样它的
   `.pnpm-store` 就真的嵌套了（判据仍按 1.3 成立）。
2. **不要在 `pnpm-workspace.yaml` 里写回绝对路径**，哪怕只是"临时试一下"——
   这个文件会被提交然后污染所有人。临时实验用 `JINGLUO_BUILD_STATE_DIR`（第 5.3 节）之类
   的**环境变量**，不要改共享配置。
3. `<ui-repo>` 的 `virtualStoreDir: <store-shared>` **永不改动**（它是 UI 主线的 store 根，
   也是判据里的"外侧目录"）。

---

## 3. 可共享 vs 必须隔离（清单）

| 资源 | 结论 | 理由 |
| --- | --- | --- |
| 全局 CAS store `<store-global>` | ✅ **可共享** | 内容寻址 + 硬链接 + pnpm 内置文件锁；多 worktree 并发写是设计内行为，重复安装不重复占盘 |
| git 对象库（`.git`，所有 worktree 共享同一个） | ✅ **可共享** | worktree 本就是同一仓库的多个检出：只读对象库 + 各自独立的 HEAD / index |
| 只读 fixture / 测试基线（`scripts/fixtures`、`tests/fixtures`、`docs/regression-baseline`） | ✅ **可共享** | 只读即无冲突；但**不要**在多处并行改写同一 fixture |
| `virtualStoreDir`（`<worktree>/.pnpm-store`） | ❌ **必须隔离** | 见第 1 节：pnpm 按当前 lockfile 做**目录级清理**，嵌套即互相掏空 |
| `$TMP/jingluo-build` 数据通道（`env/sign/compile/package/run.json`） | ❌ **必须隔离** | 单文件整份覆盖写、无锁；两个 worktree 同时构建会读到对方的结论 |
| Metro cache（`$TMP/metro-cache`） | ❌ **必须隔离**（建议） | 并发写同一份 shard 会产出错误增量；缓存是被信任的输入，错了不报错、只打出怪包。做法见第 6 节 |
| `android/app/build/`、`.cxx`、各 worktree `dist/` | ❌ 必须隔离（**天然**隔离） | 位于各自 worktree 目录内；增量编译按绝对路径索引，串用会产生幽灵产物 / 链接错误 |
| `<repo>/dist`（线上部署源） | 🚫 **禁止写入**（不是"共享"问题） | 产物真源，只由发布流程在主线写；任何 worktree 都不得写它 |

判据见第 4 节；一句话：**「可变 + 谁写谁读」的一律隔离，「不可变 / 有内建并发保护」的才可以共享。**

---

## 4. 共享判据：一个新资源该不该共享

**可以共享的三个条件（满足任一即可）**

1. **只读**：没有任何 worktree 会写它（fixture、基线、git 对象）。
2. **内容寻址**：文件路径由内容哈希决定，写同样的内容等于写同一份，不会产生"我的版本覆盖了
   你的版本"（pnpm CAS）。
3. **有并发安全锁 / 原子操作**：生产者显式加文件锁或 CAS 语义（pnpm store 的锁、`rename`
   原子替换）。

**必须隔离的三个信号（命中任一即隔离）**

1. **单文件覆盖写**：`writeFile(json, ...)` 这类整份替换，两个进程后写者赢，且读方无从察觉
   （本仓的 `env.json` / `sign.json` / `run.json` 正是这一类）。
2. **目录级清理**：拿"当前配置里有什么"去删"目录里剩下什么"（pnpm 的 virtual store、
   `--clear` 类缓存清理）。
3. **无锁**：并发写同一路径没有互斥，也没有原子替换。

判定顺序：**先问"会不会写"，再问"写是不是幂等 / 加锁"，最后才看"共享省不省资源"。**
省磁盘永远不是共享的理由。

---

## 5. 构建数据通道：`$TMP/jingluo-build/<worktree-id>/`

`scripts/build/lib/paths.mjs` 把构建中间数据从**单层共享目录**改为**按 worktree 分子目录**：

```
改前：$TMP/jingluo-build/{env,sign,compile,package,run}.json   ← 所有 worktree 共写
改后：$TMP/jingluo-build/<worktree-id>/{env,sign,compile,package,run}.json
```

### 5.1 `worktree-id` 的构成规则

```
<worktree-id> = <git rev-parse --show-toplevel 的目录名>-<--absolute-git-dir 路径 sha256 前 8 位>
```

| worktree | 标识 |
| --- | --- |
| `<repo>` | `jingluo-d8070cd5` |
| `<worktree-build>` | `jingluo-build-29c60d22` |
| `<worktree-env>` | `jingluo-env-8b227936` |

- **可读**：目录名带 worktree 名，人一眼看出这条数据属于谁。
- **唯一**：兜底 hash 吃的是 `--absolute-git-dir`（主树 `<repo>/.git`，链接树
  `<repo>/.git/worktrees/<name>`），**每个 worktree 都不同** —— 所以两个同名 worktree
  （`<path-a>/jingluo-env` 与 `<path-b>/jingluo-env`）也不会撞。
- **稳定**：hash 只吃路径，不吃时间 / pid / 随机量，同一 worktree 反复跑得到同一个 id。

**为什么不用 `--git-common-dir`**：那个值在所有 worktree 之间**是同一个**（指向共享的
git 对象库）。拿它做 hash 等于根本没兜底 —— 所有 worktree 会算出同一个 id，回到"共写一份
env.json"的老问题。

### 5.2 `JINGLUO_BUILD_STATE_DIR` 覆盖

```bash
# 整条数据通道搬走（CI、压测、临时实验都该这么做）
JINGLUO_BUILD_STATE_DIR=<tmp>/x node scripts/build/index.mjs --all
```

覆盖时 `STATE_DIR_SOURCE = env`，**旧共享数据的只读兜底自动关闭** —— 你指定了干净目录，
就不该再被机器上的历史残留污染。这也是让 CI / 压测把状态目录指到自己地盘、不碰任何现有
worktree 的手段。

### 5.3 向后兼容：旧值只读一次

迁移前的 `$TMP/jingluo-build/env.json` 里可能有当前有效的环境结论（JDK / SDK / ninja 档位）。
所以 `readHandoff()` 在**新路径不存在、旧共享文件存在**时：

- **读**一次旧值，stderr 打一行 `[warn] 读到旧共享数据：... 建议重跑 env-init`
  （同一文件只 warn 一次，不刷屏）；
- **写永远写新路径** —— 下一次 `env-init` 就把新目录补齐，之后再也不会走兜底。

**旧文件不删**：`$TMP/jingluo-build/env.json` / `compile.json` / `run.json` 等是**历史遗留**，
可能有别的分支 / 别的 worktree 还在读，新代码不再写这里。任何清理都必须先确认没有消费者。

---

## 6. Metro / rspack 缓存

### 6.1 Metro —— 默认共享（`$TMP/metro-cache`）

实测：`<tmp>/metro-cache` 存在且约 29M，内含 `00/ 01/ ...`
分片目录 —— 与 Metro 的 `FileStore` 把根放在 `os.tmpdir()/metro-cache` 一致。
**这是跨 worktree 共享的一层。**

`apps/mobile/metro.config.js` **不改**（属共享区，风险高）：它已经用 `config.cacheVersion`
给 android 身份构建换过命名空间，再叠一层 worktree 命名空间会牵动 8085/8086 的身份对照基线。

**推荐做法（并发跑多个 worktree 的 dev server 时给每个 worktree 一个独立 TEMP）**：

```bash
# cmd.exe
set TEMP=<worktree>\\.tmp && set TMP=%TEMP% && npx expo start --clear

# bash / MSYS
TEMP=/<drive>/repos/<worktree>/.tmp npx expo start --clear
```

实测（本机 Node v22 + MSYS bash）：`os.tmpdir()` **只认 `TEMP`**，设 `TMP` / `TMPDIR` 不生效
—— 所以写法里给的是 `TEMP=`。`--clear` 只清当前进程的缓存视图，不解决"两个进程同时写一份"，
**必须配合 `TEMP` 重定向**。

> **待查**：`EXPO_NO_CACHE=1` 是否在 Expo SDK 58 生效、以及 Expo 是否给 Metro 的 `cacheStores`
> 额外加了项目级路径。上面 `TEMP` + `--clear` 这条路**已实测可行**，先按它执行。
> 另：`apps/mobile/metro.config.js` 会把生成的 `jingluo-metro-globals.js` 写进
> `apps/mobile/node_modules/.cache/` —— 那在 worktree 内部，**天然隔离**，不用管。

### 6.2 rspack —— 无持久缓存，天然隔离

`rspack.config.ts` 与 `scripts/build/compile.mjs` 里**没有** `experiments.cache` / `cache: {...}`
等持久化缓存配置（grep 无命中）：每次构建都是冷的，缓存只存在于进程内存。
**结论：当前没有共享的构建缓存，天然隔离**；不为"隔离"而新增缓存配置（新增缓存 = 新增一类
需要并发安全证明的共享资源）。

---

## 7. 新建 worktree 标准流程

### 7.1 当前方案（相对路径，手工两步）

```bash
# 1) 建 worktree
git -C <repo> worktree add <worktree>/jingluo-next -b feat/next

# 2) 确认 pnpm-workspace.yaml 里是相对路径（新建 worktree 检出 main 后通常已经是了）
cd /<drive>/repos/jingluo-next
grep -n "^virtualStoreDir" pnpm-workspace.yaml      # 期望：virtualStoreDir: .pnpm-store
#    不是的话手写这一行（不要写绝对路径，见 2.4）

# 3) 装依赖（只有该 worktree 属主可以做）
pnpm install --frozen-lockfile

# 4) 验收：链接指向本树自己的 .pnpm-store，tsc 干净
ls -la node_modules/clsx          # 必须指向 <worktrees>\\jingluo-next\\.pnpm-store\\...
node_modules/.bin/tsc -p tsconfig.json --noEmit; echo "tsc exit=$?"

# 5) 冲突体检（只读，不写盘）
node <repo>/scripts/check-env-conflicts.mjs
```

### 7.2 脚本已适配：`worktree-init.mjs` 写的是相对路径

`scripts/worktree-init.mjs` 已从绝对路径方案切到相对路径：写盘值**恒为** `.pnpm-store`。

- `--store-root` 选项**已删除**（绝对路径模式正是 1.4 事故的成因）；再传会明确报错，
  不是静默忽略。
- 写盘前校验该值确实是相对路径且不越出本 worktree。
- 四条硬保护**无条件生效**（旧版只在绝对路径模式下启用保护 2/3，相对模式等于没有保护，
  这个坑已堵）：一律对 `path.resolve(worktree, value)` 按**路径分段**比较，不用裸
  `startsWith`——否则 `<store-legacy>` 会被 `<store-shared>` 误判为内部。
- 嵌套检测改由 `git worktree list --porcelain` + 硬编码名单（含 `<ui-repo>`，
  其 store 根是 `<store-shared>`）+ 目标自身祖先链共同推导，能发现「worktree 建在别人 store 里」。
- `--apply` 写盘后自动调用 `check-env-conflicts.mjs` 复查，未通过**退出码 3**。
- id 推导规则见 7.3，与 store 路径已解耦：id 现在只服务于构建数据通道
  `$TMP/jingluo-build/<worktree-id>/` 与日志，不再决定 store 落在哪。

配套：`scripts/check-env-conflicts.mjs` 的 `resolveStorePath()` 会把相对路径按 worktree
根解析成绝对路径再比对，所以相对路径方案可被正确体检；其第 10 条规则
`ENV-STORE-ABS-PATH` 专门拦「有人把 yaml 改回绝对路径」。

### 7.3 id 推导规则（脚本的唯一命名约定；识别历史 store 时仍要用）

| worktree basename | id | 旧方案下的虚拟 store |
| --- | --- | --- |
| `jingluo` | `wt-main` | `<store-legacy>/wt-main` |
| `jingluo-<rest>` | `wt-<rest>` | `<store-legacy>/wt-<rest>` |
| 其它 | 不接受（用 `--id` 显式指定） | 同左 |

即：取 worktree 绝对路径的 basename，去掉 `jingluo-` 前缀得 `<rest>`，id = `wt-<rest>`；
basename 恰为 `jingluo`（主线）时特判为 `wt-main`。`--dry-run` 会把本次推导的规则原样打印。
**注意区分**：这个 `wt-<id>` 是旧 store 目录名，与第 5 节的 `worktree-id`
（`jingluo-d8070cd5` 那种，用于 `$TMP/jingluo-build/`）**是两套不同的标识**，别混用。

### 7.4 三条硬保护（脚本直接拒绝，非交互确认）

1. 目标路径含 `jingluo-ui` → 拒绝（UI 主线绝对不能被改）。
2. 目标 store 落在 `<store-shared>`（UI 的 store 根）内部 → 拒绝（这就是 1.1 事故的形态）。
3. 目标 store 落在**任何已知 worktree** 的 `virtualStoreDir` 内部 → 拒绝。

另外：`--apply` 只受理新建隔离区（basename 以 `jingluo-env` 开头）。`<repo>`、
`<worktree-build>`、`<ui-repo>` 一律只读，可以对它们跑 dry-run 看差异，
但写盘必须由各 worktree 属主在协调后执行。

---

## 8. 长期约束（四条）

这四条不是建议，是**写一次就算事故**的红线。

1. **禁止擅自修改其他工作区。** 不得改动别的工作区的依赖、`pnpm-workspace.yaml`、`.npmrc`
   与构建环境。最危险的动作是 `pnpm install`（会按**自己的** lockfile 清理
   `virtualStoreDir`）、写别人的 `node_modules`、覆盖共享的 `$TMP/jingluo-build/*.json`。
2. **配置改动与重装必须在同一个协调窗口里由该 worktree 的属主完成。** 改了配置却不重装，
   会让人误以为环境已经变了；擅自重装又会打断别人正在跑的 dev server。两者都不许隔夜。
   **不可写**清单：`<repo>/dist`、别人工作区的 `node_modules`、任何
   `android/app/build/**`、以及有别的代理在改的 `pnpm-workspace.yaml` / `.github/workflows/**`。
3. **`<ui-repo>` 永不改动**（`virtualStoreDir: <store-shared>`），它是一个已被确认的冲突源的外侧目录。
4. **禁止用 `git checkout -- <file>` / `git restore <file>` "回滚"共享 worktree 的配置**：
   别人在同一工作树里可能有**未提交的本地配置**（实测 `<worktree-build>` 的 `<store-build>` / `24`
   就是未提交值，HEAD 里是 `<store-shared>/vstore` / `36`），checkout 会把它静默抹成提交值。
   回滚请**按实测值手写**，或先 `git stash` / 备份原文件。

---

## 9. 验收标准（六条）

一个 worktree 的"环境合规"必须六条全过，缺一条就是没做完：

| # | 验收项 | 怎么验 |
| --- | --- | --- |
| 1 | `virtualStoreDir` 是**相对路径**，不含盘符 / 绝对路径 | `grep -n "^virtualStoreDir" pnpm-workspace.yaml` → 必须为 `.pnpm-store` |
| 2 | `.npmrc` 里**没有** pnpm 专有键残留（避免双写漂移） | `grep -nE "^(virtual-store-dir\|virtual-store-dir-max-length\|node-linker)" .npmrc` → 无输出 |
| 3 | `node_modules` 链接指向**本 worktree 自己的** store，不是别人的 | `ls -la node_modules/clsx` → `<worktree>\.pnpm-store\clsx@…` |
| 4 | 类型检查干净（证明依赖树完整、无断链） | `node_modules/.bin/tsc -p tsconfig.json --noEmit; echo "tsc exit=$?"` → `exit=0` |
| 5 | 冲突体检无 `fail` | `node scripts/check-env-conflicts.mjs`（`ENV-STORE-NESTED` / `ENV-WORKTREE-STORE-COLLISION` / `ENV-STORE-INSIDE-OTHER-REPO` / `ENV-BROKEN-LINK` 全 ok） |
| 6 | 构建数据通道落在自己的子目录，且没有写旧共享文件 | `env-init` 后看 `$TMP/jingluo-build/<worktree-id>/env.json` 存在；`$TMP/jingluo-build/env.json` 未被更新（旧文件只读） |

`check-env-conflicts.mjs` 的规则号（全部只读、无副作用）：

```
ENV-STORE-ABS-PATH            virtualStoreDir 写成绝对路径 / 解析到本树之外      fail
                              （a95d8dd 的回归防护：当前 worktree 命中 fail，
                                同机其它 worktree 命中 warn —— 本仓库改不了别人的工作区）
ENV-STORE-NESTED              A 的 store 是 B 的祖先（按路径段比较）            fail
ENV-WORKTREE-STORE-COLLISION  两个 worktree 的 store 指向同一路径              fail
ENV-STORE-INSIDE-OTHER-REPO   store 落在另一个 worktree 的目录树内             fail
ENV-BROKEN-LINK               node_modules 下符号链接的目标不存在              fail
ENV-CONFIG-DOUBLE             .npmrc 与 pnpm-workspace.yaml 取值不一致         warn
ENV-SHARED-MUTABLE-TMP        $TMP/jingluo-build 未按 worktree 分子目录         warn
ENV-SHARED-METRO-CACHE        Metro 默认缓存目录无 per-worktree 隔离            warn
ENV-DEAD-STORE                像 store 但没有任何 pnpm-workspace.yaml 引用它     warn
```

全局 CAS（`<盘>:\.pnpm-store\v*` 或 `~/.pnpm-store`）被**主动放行**：它有文件锁，
多 worktree 共享是安全设计 —— 把安全共享当告警会让真告警被淹掉。

规则集、分级（fail / warn）与平台差异以 `scripts/check-env-conflicts.mjs` 的文件头为权威；
本文件只固定**判据**与**必须成立的结论**，不复制实现细节（避免又一次漂移）。
非 Windows 平台（CI 是 ubuntu-latest）上，两条描述 Windows `$TMP` 共享形态的规则自动 skip。

---

## 10. 主树与各工作区当前状态（**实测，勿误判为故障**）

### 10.1 主树 `<repo>`（已切到相对路径方案，`a95d8dd`）

| 项 | 现状 |
| --- | --- |
| `pnpm-workspace.yaml` | `virtualStoreDir: .pnpm-store`（相对路径） |
| `.npmrc` | 三个 pnpm 专有键已删除，只剩说明性注释（唯一真源 = yaml） |
| 虚拟 store 实体 | `<repo>/.pnpm-store`，**769M**，位于本树内 |
| 链接有效性 | `node_modules/clsx -> <repo>\.pnpm-store\clsx@2.1.1\node_modules\clsx`，有效 |
| 与 UI 的关系 | store **不再位于 `<store-shared>` 下**，1.1 事故的风险窗口已关闭 |

### 10.2 盘上保留的旧目录（**一律不删**）

按用户指令，下列目录**全部保留、不得清理**，哪怕它们已经是孤儿：

| 目录 | 角色 | 处置 |
| --- | --- | --- |
| `<store-legacy>/wt-main` | 主树**旧方案**的实物 store（曾 770M）。主树改用 `.pnpm-store` 后**已成孤儿**（当前实测仅剩 8.1M 残留） | **不删**（用户指令）。它不是任何 `pnpm-workspace.yaml` 的当前取值 |
| `<store-shared>/vstore` | 主树**更早**的 store（770M），1.1 事故中被清理的那一方 | **不删**（用户指令） |
| `<store-build>` | `<worktree-build>` 的 store（2.1G），仍在使用中 | **不删**（构建树自己的 store） |
| `<store-shared>/b` | 历史废弃目录（3.6G） | **不删**（用户指令） |
| `<store-shared>`（本身） | **`<ui-repo>` 的 store 根**（4.3G） | **永不删**，也永不改 |
| `<store-legacy>/wt-env` | `jingluo-env` 的历史 store（3.7G） | 不删（该 worktree 现已用 `.pnpm-store`） |

> 注意：这些目录一旦被 `check-env-conflicts.mjs` 判为 `ENV-DEAD-STORE`（warn，不是 fail），
> **那是预期内的告警**，不代表可以删。删任何 store 都必须人工确认无引用后单独做。

### 10.3 各 worktree 的 store 取值（实测快照）

| worktree | `virtualStoreDir` | 状态 |
| --- | --- | --- |
| `<repo>`（main） | `.pnpm-store` | ✅ 新方案 |
| `<worktree-env>` | `.pnpm-store` | ✅ 新方案 |
| `<worktree-build>` | `<store-build>` | ⚠ 绝对路径（构建树属主自行协调迁移） |
| `<worktree-env-b>` | `<store-legacy>/wt-env-b` | ⚠ 旧绝对路径方案残留 |
| `<worktree-maincheck>` | （无该键） | pnpm 默认 `node_modules/.pnpm` |
| `<ui-repo>`（UI 主线） | `<store-shared>` | 🚫 只读，永不动 |

---

## 11. 回滚与诊断

### 11.1 回滚

隔离改动只碰文本配置，回滚就是改一行 + 立刻重装：

```bash
# 回滚到 pnpm 默认（除非万不得已，别回滚到任何绝对路径写法 —— 见 2.3 / 2.4）
#   pnpm-workspace.yaml: 删掉 virtualStoreDir 行（或改成 node_modules/.pnpm 之外的相对目录）
cd /<drive>/repos/<worktree>
pnpm install --frozen-lockfile          # 必须立刻重装，否则配置与实物不一致
ls -la node_modules/clsx                # 确认指向新 store
node_modules/.bin/tsc -p tsconfig.json --noEmit; echo "tsc exit=$?"

# 只想放弃自己的改动（确认不涉及别人的未提交改动时）
git diff -- pnpm-workspace.yaml .npmrc  # 先看清自己改了什么，再决定怎么回
```

⚠ 回滚纪律见第 8 节第 4 条：**不要用 `git checkout -- <file>` / `git restore`**。

### 11.2 出事后最快的诊断三连

```bash
ls -la node_modules/clsx                                   # 指向哪个 store
du -sh <worktrees>/*/.pnpm-store <store-legacy>/wt-* <store-shared>/vstore <store-build>   # 谁还在盘上、谁变孤儿
grep -rn "^virtualStoreDir" --include=pnpm-workspace.yaml <worktrees> <ui-repo>  # 谁的配置指向哪
```

---

## 12. 一页速查

```
冲突本质：A 的 store 在 B 的 store 里 → B install → A 断链（判据按路径分段，不按字符串前缀）
第二类根因：pnpm-workspace.yaml 由 git 共享 → 绝对路径一提交就污染所有 worktree
现行方案：virtualStoreDir: .pnpm-store（仓库内相对路径，per-worktree 解析，已 gitignore）
安全共享：全局 CAS <store-global>、git 对象库、只读 fixture
必须隔离：virtualStoreDir、$TMP/jingluo-build/<worktree-id>、metro cache、android 产物
禁写：<repo>/dist、别人工作区的 node_modules 与配置
永不动：<store-shared>（<ui-repo> 的 store 根；原值是盘符绝对路径，见 #533 事故记录）
旧目录：<store-legacy>/wt-main、<store-shared>/vstore、<store-build>、<store-shared>/b —— 一律保留不删
共享判据：只读 / 内容寻址 / 有并发锁 → 可共享；单文件覆盖写 / 目录级清理 / 无锁 → 隔离
新建流程：git worktree add → 确认 virtualStoreDir: .pnpm-store → pnpm install → ls -la node_modules/clsx + tsc
          （`worktree-init.mjs` 已写 `.pnpm-store`，`--apply` 后会自动复查并决定退出码）
```

---

## 13. 相关文档

- 构建七步与交接 JSON 契约：`docs/BUILD.md`
- 出包流程与磁盘卫生：`docs/RELEASE-MANUAL.md`
