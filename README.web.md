# 鲸落（Jingluo）生产级 Web 版架构与部署指南

本分支（`jingluo-web`）基于 `felix4396/jingluo` 新一代 Monorepo 端口与适配器架构，补齐了完整的生产级 Web 存储引擎、全功能业务适配器、多路径旧版会话无损继承、全格式导入导出以及多机型移动端浏览器视口适配。

## 一、 核心能力全景

1. **零丢数据存储底座（`wa-sqlite` + `OPFS` + `CAS`）**
   - `packages/infrastructure/src/storage/sqlite/waSqliteDriver.ts` + `waSqliteWorkerRuntime.ts`：在 Dedicated Worker 中运行真实 SQLite 3（首选 `OPFSCoopSyncVFS` 页级同步刷盘，受限环境自动降级 `IDBBatchAtomicVFS`），无需配置 `COOP`/`COEP` 隔离头；通过 `Web Locks` + `BroadcastChannel` 实现多标签页主从路由与关闭主标签页自动无缝接管。
   - `packages/infrastructure/src/filesystem/opfs.ts`：实现完整 `DurableFilePort`（`256KiB` 有界内存流式 `hashFile` / `copyStream` + 临时文件原子交换 + 回读摘要核验），激活 `@jingluo/infrastructure/filesystem/content-store` 内容寻址原件仓，将大附件物理剥离出 SQLite 主库。
   - `apps/mobile/src/shell/adapters/webStoragePorts.ts`：启动自动调用 `navigator.storage.persist()` 请求持久化配额豁免，避免浏览器自动驱逐站点数据；会话自定义背景图统一归口 `WaSqliteDriver` `app_assets` 表并以 `Blob` URL 托管预览回收。

2. **四条会话无损继承路径**
   - **同源旧版 Capacitor / Web IndexedDB（`chat-demo` v12–v15）原地自动升级**：首启探测并自动桥接迁入 `wa-sqlite`（享 8.2x 批处理预编译加速），保留完整分支消息树、背景素材与图片原件。
   - **预览版整库快照（`jingluo-main.db.snapshot.json`）自动升级**：单笔排他事务导入全部历史表并通过 `PRAGMA foreign_key_check` 与行数对账，紧接着将 `file_objects.bytes` 自动剥离至 OPFS 原件仓。
   - **旧版 App 备份三件套手动导入（`legacyBackupImportWeb.ts`）**：在「设置 → 导入旧版鲸落备份」直接支持选取 `.manifest.json` + `.zip` + `.attachments.zip`，按 `4MiB` 滚动分块有界读取并合并入库。
   - **标准 `deepseek_data-*.zip`（v3）与分享链接导入**：支持合并或覆盖模式导入，以及 `.jlenc` 加密归档透明解封。

3. **全格式导出与移动端浏览器分享兼容**
   - 全量历史导出 ZIP、侧边栏多选会话导出 ZIP、单会话 Markdown（`.md`）/ 纯文本（`.txt`）导出、`.jlenc` 口令加密归档导出、诊断日志导出。
   - 在 iOS Safari、Android Chrome 及微信/抖音内置浏览器中优先支持 Web Share API Level 2（`navigator.share({ files })`）调起系统原生保存/分享面板，桌面端回退标准 `<a download>`。

4. **全业务功能对齐与多手机屏幕适配**
   - **PDF 与 Office 文档附件解析**：`webPdfAttachmentHost.ts` 动态按需加载 `pdfjs-dist` 并按基线几何聚类还原中文/英文阅读行序，配合纯 TS `docx`/`doc`/`txt` 解析器覆盖主流文档，原地编辑历史消息同样支持多图与文档附件上传。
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

## 最新上游同步（PR #350–#379 已集成）

- **Liquid Glass v2 统一边缘折射与响应式 Bento 背景面板（PR #350–#360、#374–#377）**：完整同步 Liquid Glass v2 扁平边缘折射控件与中性单色调色板、全机型宽度自适应 Bento 聊天背景选择网格、120fps 设置页滚动与滑块交互，Web 端通过原生 CSS `backdrop-filter` 与渐隐边缘遮罩呈现液态玻璃光学质感。
- **原地消息编辑多图/文件上传与 SQLite 会话自定义背景（PR #374）**：支持在原地编辑历史消息时直接追加多张图片与文档附件；Web 端会话自定义背景图统一归口 `WaSqliteDriver` 的 `app_assets` 表持久化（与旧版 `chat-demo` 桥接迁入的 `appAssets` 无缝接轨，并自动纳入全量备份保护点）。
- **侧边栏置顶会话拖拽重排与重命名交互硬化（PR #368、#373、#379）**：支持侧边栏置顶会话上下拖拽重排（Web 端兼容桌面鼠标与手机触屏 `touch-action: none` 防滚动中断），修复会话重命名 Hooks 与中文 IME 提交边界，支持收起抽屉/切换会话/点击内联勾选自动提交重命名及 O(1) `loadSessionMeta` 校验。
- **阅读字号 SQLite 持久化与切后台全链路即时刷盘（PR #363、#370）**：阅读字号与偏好设置同步持久化至 SQLite；Web 端在 `visibilitychange(hidden)` 与 `pagehide` 时串联刷写流式回复增量、偏好设置队列及 `wa-sqlite` `PRAGMA wal_checkpoint(PASSIVE)`。
- **8.2x 旧版桥接迁移加速、保护点容错与启动就绪校验（PR #361–#367、#371、#378）**：同步 8.2x 旧库桥接迁移加速、历史消息树断链自愈、`file-objects-migration` 启动保护点对历史缺损附件的容错解锁、历史导入全阶段细粒度进度以及主库启动会话可读性预检。
