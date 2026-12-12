# 鲸落（Jingluo）生产级 Web 版架构与部署指南

本分支（`jingluo-web`）基于 `felix4396/jingluo` 新一代 Monorepo 端口与适配器架构，补齐了完整的生产级 Web 存储引擎、全功能业务适配器、多路径旧版会话无损继承、全格式导入导出以及多机型移动端浏览器视口适配。

## 一、 核心能力全景

1. **零丢数据存储底座（`wa-sqlite` + `OPFS` + `CAS`）**
   - `packages/infrastructure/src/storage/sqlite/waSqliteDriver.ts` + `waSqliteWorkerRuntime.ts`：在 Dedicated Worker 中运行真实 SQLite 3（首选 `OPFSCoopSyncVFS` 页级同步刷盘，受限环境自动降级 `IDBBatchAtomicVFS`），无需配置 `COOP`/`COEP` 隔离头；通过 `Web Locks` + `BroadcastChannel` 实现多标签页主从路由与关闭主标签页自动无缝接管。
   - `packages/infrastructure/src/filesystem/opfs.ts`：实现完整 `DurableFilePort`（`256KiB` 有界内存流式 `hashFile` / `copyStream` + 临时文件原子交换 + 回读摘要核验），激活 `@jingluo/infrastructure/filesystem/content-store` 内容寻址原件仓，将大附件物理剥离出 SQLite 主库。
   - `apps/mobile/src/shell/adapters/webStoragePorts.ts`：启动自动调用 `navigator.storage.persist()` 请求持久化配额豁免，避免浏览器自动驱逐站点数据。

2. **四条会话无损继承路径**
   - **同源旧版 Capacitor / Web IndexedDB（`chat-demo` v12–v15）原地自动升级**：首启探测并自动桥接迁入 `wa-sqlite`，保留完整分支消息树与图片原件。
   - **预览版整库快照（`jingluo-main.db.snapshot.json`）自动升级**：单笔排他事务导入全部历史表并通过 `PRAGMA foreign_key_check` 与行数对账，紧接着将 `file_objects.bytes` 自动剥离至 OPFS 原件仓。
   - **旧版 App 备份三件套手动导入（`legacyBackupImportWeb.ts`）**：在「设置 → 导入旧版鲸落备份」直接支持选取 `.manifest.json` + `.zip` + `.attachments.zip`，按 `4MiB` 滚动分块有界读取并合并入库。
   - **标准 `deepseek_data-*.zip`（v3）与分享链接导入**：支持合并或覆盖模式导入，以及 `.jlenc` 加密归档透明解封。

3. **全格式导出与移动端浏览器分享兼容**
   - 全量历史导出 ZIP、侧边栏多选会话导出 ZIP、单会话 Markdown（`.md`）/ 纯文本（`.txt`）导出、`.jlenc` 口令加密归档导出、诊断日志导出。
   - 在 iOS Safari、Android Chrome 及微信/抖音内置浏览器中优先支持 Web Share API Level 2（`navigator.share({ files })`）调起系统原生保存/分享面板，桌面端回退标准 `<a download>`。

4. **全业务功能对齐与多手机屏幕适配**
   - **PDF 与 Office 文档附件解析**：`webPdfAttachmentHost.ts` 动态按需加载 `pdfjs-dist` 并按基线几何聚类还原中文/英文阅读行序，配合纯 TS `docx`/`doc`/`txt` 解析器覆盖主流文档。
   - **上下文压缩、图片理解、语音输入与支付回跳对账**：同源反代全覆盖 `/api/v1/`、`/v1/`（无缓冲 SSE 流式）与 `/compact-api/`；内置 `webVoiceRecorderPort.ts` 实时频谱录音与 `webPayReturnPort.ts` 支付返回自动查单。
   - **多机型视口与安全区（`+html.tsx` + `webViewportPort.ts` + `screenInsets.ts`）**：支持 `100dvh` + `window.visualViewport` 软键盘高度实时跟随、Fail-Open 防整页橡皮筋滚动锁死、iOS 输入框 `16px` 防自动缩放、全面屏/灵动岛 `env(safe-area-inset-*)` 像素安全区，以及窄屏（小于 `960px`）左边缘右滑打开会话抽屉与桌面端（大于等于 `960px`）常驻双栏切换。

## 二、 本地开发与静态构建

环境要求：Node.js 22+ 与 `pnpm`。

```bash
# 1. 安装工作区依赖
pnpm install --frozen-lockfile=false

# 2. 启动带同源反代的 Web 开发服务器（默认端口 8085）
pnpm run dev:web

# 3. 构建生产级静态产物（输出至 dist-web/）
pnpm run build:web

# 4. 本地同源反代预览生产构建产物（默认端口 8090）
pnpm run preview:web
```

## 三、 生产环境一键部署（必须启用 HTTPS 与同源反代）

上游消费与推理网关不返回 CORS 头，且浏览器 WebCrypto 加密、持久化存储配额与麦克风录音均依赖 HTTPS 安全上下文（`window.isSecureContext === true`）。

- **Docker + Caddy 自动 HTTPS 部署**：修改 `deploy/web/Caddyfile` 中的域名后，在 `deploy/web/` 目录运行 `docker compose up -d --build`。
- **Nginx 部署**：将 `dist-web/` 部署到站点目录，参考 `deploy/web/nginx.conf` 配置 `/api/v1/`、`/v1/`（保持 `proxy_buffering off;`）与 `/compact-api/` 同源转发。

## 最新上游同步（PR #350–#364 已集成）

- **Liquid Glass 3.0 / Classic 双主题实时切换**：完整同步双主题 UI 架构，Web 端通过原生 CSS `backdrop-filter` / `-webkit-backdrop-filter` 与渐隐边缘遮罩（`mask-image`）呈现液态玻璃折射质感，同时零原生 Android 视图依赖。
- **官方与第三方全协议流式网关**：同步 DeepSeek 官方渠道（`/anthropic/v1/messages` 流式 SSE）、第三方 OpenAI（`/v1/responses` 首包前无损自动回退 `/v1/chat/completions` 并持久化端点偏好）及第三方 Anthropic（`/v1/messages` 流式与 Web CORS 头自适应重试）多协议支持。
- **流式切后台即时刷盘与超大会话提速**：Web 装配接入 `AppState` 可见性桥接，手机锁屏或切换标签页时立即触发 `flushCheckpoints()` 刷入 `wa-sqlite`；同步 9,500+ 消息超大会话投影缓存与分块结构共享优化。
- **OPFS 磁盘流式归档防 OOM 与瞬态锁自愈**：`deliverArchiveZipStream` 在 Web 端优先直写 OPFS `.export-tmp/` 生成磁盘映射 `File` 再触发下载或系统分享（JS 堆内存 O(1)）；`WaSqliteDriver` 对齐 `SQLITE_BUSY` 指数退避重试与启动暂态锁自动恢复。
- **卡密商城新标签页直跳与回跳查单协同（PR #359）**：同步 `config/endpoints.json` 的 `pay.cardShopUrl`（`wzyp.cn` 店铺直跳），Web 端优先通过 `window.open(..., '_blank', 'noopener,noreferrer')` 打开收银台并在切回标签页时自动触发查单核验。
- **自适应登录/弹层布局、短会话防滚动卡死与消息气泡液态玻璃化（PR #360）**：同步登录与设置弹层在窄屏/桌面视口下的自适应布局、短会话列表滚动解锁及消息气泡 Liquid Glass 光学材质。
- **历史消息树断链自愈与多行提示词滑动修复（PR #361）**：同步旧库导出器、SQLite 会话仓储与消息树投影的断链自愈（自动修复缺失 `selectedChildId`、悬空 `parentId`、`null` 根节点与过期 `__activeHistoryTipV1`），保障 Web 升级与三件套导入会话 100% 恢复完整对话链；同时修复聊天设置弹层多行自定义提示词手势冲突与 HTTP `304` 协商缓存诊断识别。
- **启动装配 `subStage` 诊断与问题反馈闭环（PR #362）**：Web 启动链（`sqlite-open`、`legacy-gate`、`feature-ports`）全面接入 `runBootStage` 诊断标签，若发生浏览器存储受阻或迁移异常，`FeedbackSheet` 可直接导出真实脱敏启动故障码与阶段历史。
- **快速首帧流式检查点与后台 WAL 被动刷盘（PR #363）**：同步 160 字符快速首帧流式落盘阈值，Web 端在 `visibilitychange(hidden)` 与 `pagehide` 时串联执行 `flushBackgroundPersistenceFromEnvironment` 与 `wa-sqlite` `PRAGMA wal_checkpoint(PASSIVE)`。
- **历史导入全阶段细粒度百分比进度（PR #364）**：打通 Web 浏览器本地与直链导入的 `download` → `unzip` → `validate` → `write` 全链路单调百分比进度（含单超大对话逐消息写入进度与帧让出防卡顿）。
