# 本机数据继承与单一作用域（Android）

本文记录「从旧版 Capacitor/IndexedDB 存储迁移到新版 SQLite 存储」这条链路的现状、
2026-12-03 那次「打开看不到旧会话」事故的定位过程，以及最终采用的单一作用域策略。
排查同一类问题时先读这里，不要从代码猜。

## 1. 两代存储

| | 旧版（vc50 及以前） | 新版（本仓库） |
| --- | --- | --- |
| 载体 | Capacitor + WebView | React Native（Hermes） |
| 存储 | IndexedDB，库名 `chat-demo` v15 | SQLite，`jingluo-main.db` |
| 位置 | `app_webview/Default/IndexedDB/https_localhost_0.indexeddb.leveldb` | `files/SQLite/jingluo-main.db`（另有 `-wal` / `-shm`） |
| origin | `https://localhost` | 不适用 |

两者在**同一个包名**（`com.example.deepseekchat`）下，因此覆盖安装（`install -r`）后
两份数据同时存在。卸载才会清空私有目录；覆盖安装不删除任何一侧。

## 2. 迁移链路

1. **只读读取旧库**：原生侧 `LegacyIdbWebViewReader.kt` 在旧 origin 下开 WebView 跑一段只读脚本，
   把旧的 IndexedDB 内容导成结构化快照。旧库全程只读，不写、不删。
2. **首启闸门**：`apps/mobile/app/_layout.tsx` 用 `createLegacyReadProbePort` +
   `runFirstRunGatedBoot` 判一次「旧数据在不在」，得到 `found` / `absent` / `unknown`。
   判不出来就是 `unknown`，绝不折成「空库」。
3. **迁移/合并**：`migrateLegacySourceToMainOnNative` 把快照写进 `jingluo-main.db`。
   主库已有会话时走合并（两边都保），没有则视为迁移。
4. **落标记**：只有真正提交且校验通过，才写迁移完成标记
   （`LEGACY_MIGRATION_MARKER_KEY = 'jingluo.legacy-migration.marker.v1'`）。
   标记命中后，下次启动跳过探测直接开库。

## 3. 作用域模型的三次变化

`account_object_ownership(object_kind, object_id, scope_id, assigned_at)` 是归属的唯一书面记录。
主库 `sessions` 表**没有** scope 列，归属只认这张表。

| 阶段 | 活动作用域 | 结果 |
| --- | --- | --- |
| 最初 | `normalizeScopeId(accountId) ?? GUEST_SCOPE_ID` | 迁移时按当时登录的账号登记，换账号登录后列表为空 |
| 2026-12-03 上半场 | 恒为 `SHELL_DEVICE_SCOPE_ID`（`device-global`） | 方向对，但**取值与既有归属对不上**，列表仍为空 |
| 2026-12-03 下半场（现行） | 恒为 `device-global`，且**列表不再按归属过滤** | 全量返回，正常显示 |

`claim()` 的契约是「同一个 scope 重复登记 = 幂等；换成另一个 scope 登记 = 抛错（不改归属）」。
所以**不能靠代码把已有记录的 scope 改掉**，这也决定了最终方案必须落在读取侧。

## 4. 2026-12-03 事故：打开看不到旧会话

### 现象

覆盖安装新版后打开 app，会话列表为空。旧版数据此前明确被继承过一次。

### 排查过程

1. 启动日志里有一条 `legacyProbe: blocked（missing-bridge）`。
   **这是干扰项**：`bootPorts.ts` 的注释写明「Expo 侧现在拿不到……如实返回 `undefined`」，
   这条永久存在，不参与实际启动决策。
2. release 包 `run-as` 被拒（`package not debuggable`），读不到私有目录。
3. 打一个 `debuggable true` 的诊断包覆盖安装（同签名，仍是覆盖，不清数据），
   用 `run-as` 拉出文件后得到确凿事实：

```
app_webview/Default/IndexedDB/https_localhost_0.indexeddb.leveldb/   存在
files/SQLite/jingluo-main.db          4,096 B
files/SQLite/jingluo-main.db-wal      1,886,992 B
```

4. 把 `db` / `-wal` / `-shm` 三个文件一起导出后查询：

```
sessions                     2 行
messages                     8 行
account_object_ownership     scope_id = '1'（object_kind = session）
```

**数据一条没丢。** 空列表的原因是：归属登记在 `scope_id = '1'`（当时登录的账号 id），
而代码按 `device-global` 过滤，两者对不上，于是全被筛掉。

### 结论

不是数据丢失，不是 IndexedDB 被清，是**读取侧筛选条件选错了**。

## 5. 现行方案：一台手机一个库

改动集中在 `apps/mobile/src/shell/accountScopeGuard.ts` 的 `createScopedSessionStore`：

- `loadSessionSummaries` —— 直接 `input.store.loadSessionSummaries()`，**不再按归属过滤**
- `loadSession` / `renameSession` / `deleteSession` —— 不再做归属断言，直通底层仓储
- `saveSession` —— 仍 `claim()` 登记归属：幂等、无副作用，是排查时唯一能查「这条属于谁」的凭证
- 已删除 `assertWritable` 与 `assertOwnedOrUnclaimed` 两个断言函数

口径：数据只存在本机、只有一份，登录哪个账号看到的都是同一份。
多账号隔离在本机**有意取消**。

### 如果将来要恢复隔离

必须**同时**回退这三处，缺一处就会再次出现「列表为空」或「跨账号串数据」：

1. `apps/mobile/src/shell/adapters/accounts.ts` —— `currentScope()`、作用域守卫初值、`applyScope` 目标
2. `apps/mobile/src/shell/sessionsScreenWiring.ts` —— `currentScopeId()`
3. `apps/mobile/src/shell/accountScopeGuard.ts` —— 恢复列表过滤与两个归属断言

并且要处理存量归属（`scope_id` 是历史账号 id 的行），不能直接靠 `claim()` 改写。

## 6. 备份分区另有一层 scopeKey

备份目录按 scopeKey 分区：`files/backups/<scopeKey>/`、`files/backups.index/<scopeKey>.json`。
登录前手动做的备份可能落在另一个 scopeKey 分区里，因此那份备份可能不在当前列表中出现
（数据本身没删）。重做一次「立即备份」即可。

## 7. 打包与安装（本机）

- 构建机 `pkpm@pkpm:~/jingluo-build`，SDK `~/Android/Sdk`
- 临时构建脚本 `jl-build-inheritance-candidate.sh`：tar 同步源码 → `:app:assembleRelease -PreactNativeArchitectures=arm64-v8a` → scp 回 → 校验
- **同步面必须包含** `packages/ui-native/src`、`packages/core/src`、根 `src/`，
  否则这几处的改动不会进包（最初漏过一次）
- 产物：`com.example.deepseekchat`，`versionCode 52` / `2.0.2`，仅 `arm64-v8a`
- 签名 SHA-256 固定为 `e7c5baee517ca2b2258950e934521f2fad448d00f72f2ff7297bdf4fa00aa8a1`
- 真机 `fc987824`（Android 15）：`adb install -r`，**永不卸载、不清数据**

### 诊断包的做法与还原

```bash
# 构建机上临时给 release 加 debuggable
sed -i "s/minifyEnabled enableMinifyInReleaseBuilds/&\n            debuggable true/" app/build.gradle
# 诊断完必须还原，否则会发出可调试的正式包
mv -f app/build.gradle.bak app/build.gradle
```

`debuggable` 会出现在 `aapt dump badging` 的 `application-debuggable` 行，发版前核对这一行必须消失。

## 8. 速查

| 要确认的事 | 怎么确认 |
| --- | --- |
| 旧 IndexedDB 还在不在 | `adb exec-out run-as <pkg> ls app_webview/Default/IndexedDB/`（需 debuggable 包） |
| 主库有几条会话 | 导出 `db`/`-wal`/`-shm` 后用 sqlite3 查 `sessions` |
| 会话挂在哪个作用域 | 查 `account_object_ownership` 的 `scope_id` |
| 启动走了哪条决策 | `adb logcat -d \| grep ReactNativeJS`（先 `logcat -c` 再重启才能抓到干净的启动序列） |
