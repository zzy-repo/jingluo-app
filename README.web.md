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
   - **多文件混合选择、PDF 与 Office 文档附件解析**：聊天与原地编辑消息附件选择器全面开启多选（`multiple: true`），支持一次选取多份 PDF、Word（`docx`/`doc`）、纯文本（`txt`/`md`）与多张图片原子批量入列并顺序解析；`webPdfAttachmentHost.ts` 动态按需加载 `pdfjs-dist` 并按基线几何聚类还原阅读行序。
   - **上下文压缩、图片理解、语音输入、支付回跳与帮助反馈直连**：同源反代全覆盖 `/api/v1/`（含 `POST /api/v1/feedback` 脱敏诊断一键直传）、`/v1/`（无缓冲 SSE 流式）与 `/compact-api/`；内置 `webVoiceRecorderPort.ts` 实时频谱录音与 `webPayReturnPort.ts` 支付返回自动查单。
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

## 最新上游同步（PR #350–#386 已集成）

- **聊天与原地编辑多文件批量选择（PR #374、#385）**：文件附件入口与相册入口统一支持多选（`<input type="file" multiple>` / `pickMultiple`），多份文档与图片一次性原子追加至草稿栏、顺序解析并联合计算上下文预算，中途移除单个草稿自动取消后续解析写回。
- **帮助与反馈一键同源直连提交（PR #386）**：移除所有手动复制按钮，统一通过同源反代 `POST /api/v1/feedback` 直传 `<= 180 KiB` 全量脱敏诊断载荷（含 Web 冷启动救援态 `location.origin` 同源自动对齐），提交后在双主题 `Modal` 内展示回执编号与「发送成功」确认视图。
- **侧边栏置顶会话零掉帧零闪烁拖拽与重命名硬化（PR #368、#373、#379、#381–#383）**：拖拽生命周期零 React `useState` 重渲染、松手落位无跳变闪烁，Web 端同时支持整行长按拖拽与图钉即按即拖（`touch-action: none` 防手机浏览器滚动打断）；收起侧栏/切换会话自动提交重命名并采用 O(1) `loadSessionMeta` 校验。
- **Liquid Glass v2 边缘折射、触控透传与 SQLite 会话背景（PR #350–#360、#374–#377、#380）**：完整同步 Liquid Glass v2 扁平边缘折射控件、抽屉边缘模糊层触控透传、响应式 Bento 聊天背景网格，以及双引擎兼容的 Web SQLite `app_assets` 会话自定义背景持久化。
- **阅读字号持久化、8.2x 旧库迁移加速与超大备份流式分块（PR #361–#367、#370、#371、#378、#384）**：阅读字号同步落库并在 `visibilitychange`/`pagehide` 时串联刷盘；同步 8.2x 旧版桥接迁移加速、历史消息树断链自愈、`file-objects-migration` 启动保护点容错及 `>64 MiB` 备份 `4 MiB` 流式分块读取。
