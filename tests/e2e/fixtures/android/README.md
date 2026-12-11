# tests/e2e/fixtures/android —— 安卓设备侧共享驱动（W14-07）

这里**只有脚本与说明**，没有图片、没有日志、没有账号密码。

| 文件 | 作用 |
| --- | --- |
| `adb-driver.mjs` | 三个入口共用的设备驱动：解析真 `adb` 可执行文件 → 只 attach 到指定 serial → 轮询 `sys.boot_completed` → `uiautomator dump` 解析 → `screencap` → 凭证打码 → 步骤台账 |

使用它的三个入口：

- `scripts/emu-smoke.mjs` —— 一条命令冒烟（安装 / 启动 / logcat / 登录 / 发消息 / 逐步截图）
- `scripts/emu-screenshot.mjs` —— 按步骤名采证（`<step>.png` + 同一时刻的 `<step>.xml` + `index.md`）
- `tests/e2e/android-migration.test.mjs` —— 覆盖升级 / 强杀恢复 / 删除墓碑 / 10 万字长会话演练

## 为什么放在 fixtures 而不是 scripts/

`scripts/` 是「人手动跑的入口」，`tests/` 是用例与其夹具。这份驱动同时被两者使用，放在夹具侧更符合
`scripts/check-test-layout.mjs` 的口径：`tests/**/fixtures/` 目录被排除在「用例枚举」之外
（`walkTests` 跳过 `fixtures`/`helpers`/`tools`），所以它不会被当成一个跑不到的孤儿用例。
放 `scripts/` 再反向 `import '../tests/...'` 会把依赖方向搞反。

## 三条约定（改代码前先读）

1. **所有 adb 调用都带 `-s <serial>`**。`emulator-5554` 是外部陈旧实例，默认拒绝（`assertNotShared`），
   要碰必须显式 `allowShared`。多台模拟器同时跑会互相抢 `adb forward`，也会抢内存。
2. **凭证只走环境变量**（`JINGLUO_TEST_EMAIL` / `JINGLUO_TEST_PASSWORD`），这里不存、不打印。
   已经进了字符串的那一份由 `makeRedactor()` 擦掉：email → `2067…qq.com`，password → `<已脱敏>`。
3. **没有设备 / 没有 APK / 没有凭证 → `NOT_RUN`**，不降级成 `PASS`，也不升级成 `FAIL`。
   这条与仓库规矩「不许伪造完成」一致：没跑到就写没跑到。

## 已知坑（都踩过）

- Windows 上 `execFileSync('adb')` 会 `ENOENT`：PATH 上的 `adb` 往往是 `.cmd` 包装器，而 `.cmd`
  必须经 shell 才能执行。`resolveAdb()` 因此会**从包装器脚本内容里抠出真 exe 路径**。
- `uiautomator dump` 在界面动画中会报 `could not get idle state`，所以要重试（默认 3 次）。
- `uiautomator dump` **看不到 WebView 内部 DOM**；RN 的 `TextInput` 是原生 `EditText`，可见可点，
  但纯 WebView 渲染的页面里就只剩一个空的容器节点 —— 那种情况一律 `NOT_RUN` 并打印界面文本供人校准。
- `adb shell input text` 里空格必须写成 `%s`，且**不支持换行**（多行文本要拆成多次输入）。
- 界面选择器（`resource-id` / 文案）只能从真机 dump 校准，所以 `android-migration.test.mjs` 留了
  `JINGLUO_SESSION_ITEM_ID` / `JINGLUO_MESSAGE_ITEM_ID` 两个旋钮；找不到就 `NOT_RUN`，不猜。
