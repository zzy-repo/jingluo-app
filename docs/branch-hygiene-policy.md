# 分支卫生与基线棘轮（2026-12-02 生效）

> 本文件是**纪律条款**，配套 `parallel-decouple-execution-plan.md`（并行解耦与验收方案，已归档清理）。
> 基线：`<repo>`，`origin = https://github.com/felix4396/jingluo.git`，
> `origin/main = c6439fcf82e38e3f4679b4705e1fad2baa95eb70`。

## 1. 现状事实（复核于 2026-12-02，逐条命令可复现）

| 项 | 事实 | 取证 |
| --- | --- | --- |
| 远端非 main 分支 | **77 条** | `git for-each-ref refs/remotes/origin` |
| 已合并（尖端是 main 祖先） | **49 条** | `git merge-base --is-ancestor <tip> origin/main` |
| 未合并 | **28 条**，全部落后 main **316–501** 个提交 | `git rev-list --left-right --count origin/main...<ref>` |
| 未合中「零独有补丁」 | 11 条（`git cherry` 全 `-`，只剩一份等价的端基点提交） | `git cherry origin/main <ref>` |
| 未合中「内容已被 main 吸收」 | 14 条（独有提交的新增行在 main 树里逐行命中 90–100%） | 行级比对 |
| **需要整支合并的分支** | **0 条** | 见 `parallel-decouple-execution-plan.md` §1.2 |
| 只剩文件级残留 | 3 处（`fix/account-struct@70114c7f` 独有的 `account-struct-registry.md`（位于 `docs/`，**main 树里没有这个文件**）、`#183` 证据包、`#157` 空串门控 + w14-07 用例） | 同上 §1.3 |

**结论**：分支不是当前的瓶颈，耦合与门禁覆盖才是。继续在落后的分支上 cherry-pick，只会把已交付内容重新变成冲突。

## 2. 分支纪律（写死，后续所有模型必须遵守）

1. **唯一开分支方式**：`git fetch origin main` 后，从**最新** `origin/main` 新建短命分支。
   命名 `fix/<issue>-<slug>`、`feat/<slug>`、`decouple/<slice>`、`docs/<slug>`；一个分支只做一件事。
2. **禁止多级中转分支**：不得新建 `rc/*`、`batch*/*`、`integrate/*`、`int/*` 之类的集成分支并留在远端。
   集成在**本地** worktree 完成，合入 `main` 后立即删除。
3. **合完即删**：分支合入 `main` 当天执行 `git push origin --delete <branch>`，本地分支同时删除。
   跨天存活的分支视为技术债，须在下一次站会前清理。
4. **已推送分支不 rebase**：需要换基底就重开一个新分支，旧分支删除（历史上 `fix/invite-l2-2`、
   `fix/wallet-data` 因此出现 multiple merge base，无法再用 `git cherry` 判断）。
5. **不再往落后分支上追加提交**：分支落后 main 超过 50 个提交即判定为过期，
   需要的工作内容在**新分支**上按当前 main 重做，不在旧分支续命。

## 3. 清理前的备份（保留取证能力）

远端分支删除前，先在本机留一份全量可恢复副本：

```bash
git bundle create <archive>/jingluo-all-refs-20261202.bundle --all
git bundle verify <archive>/jingluo-all-refs-20261202.bundle
```

恢复任意分支：`git clone <archive>/jingluo-all-refs-20261202.bundle <dir>`（bundle 内保留全部分支尖端）。

## 4. 远端清理（需联网，本文件不代为执行）

```bash
# 49 条已合并：直接删（内容已在 main，无独有提交）
git push origin --delete <branch>            # 逐条或批量

# 28 条未合并：删除前确认第 3 节的 bundle 已生成并 verify 通过
#   其中 3 条残留已按「文件级摘取」处理，不需要保留分支本体：
#     · fix/account-struct@70114c7f       → docs/account-struct-registry.md 单独摘取
#     · fix/invite-input-183@097b3350     → #183 证据包按需摘取（代码已被 main 吸收）
#     · fix/157-register-payload@5fda17cf → 已由 fix/157-tail 落 main（w14-07 用例 + 空串门控）
```

`git fetch --prune origin` 当前失败（`Recv failure: Connection was reset`，本机无外网），
远端跟踪引用是 2026-12-01 21:01 的快照；**联网后先 `git ls-remote --heads origin` 复核尖端**，
再按复核结果执行删除。

## 5. 基线棘轮（只减不增）

每次改动前后都要能回答「跨层引用减了多少」。当前基线见
`docs/gate-baseline-snapshot-20261202.md`：`apps/mobile → 根 src` 的穿越边数与深引数**只许下降**。
新增跨层 import 必须同时给出配额内替换，否则视为回归。
