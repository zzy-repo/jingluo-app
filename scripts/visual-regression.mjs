#!/usr/bin/env node
/**
 * visual-regression.mjs —— 视觉回归机制（10 个用例 × 2 视口）。
 *
 * 用例：设置弹窗（首个，`settings-dialog`）/ 聊天首屏空态 / 聊天抽屉 / 聊天设置 sheet /
 * 设置三子页（外观、通用、账户与消费）/ 登录 / 模型选择 / 深色设置弹窗。清单见 `--list`
 * 与 `docs/VISUAL-REGRESSION.md` 第 6 节。
 *
 * 为什么要有它：本轮 `refactor/ui-modularization` 把设置弹层改退化了两次 —— 外层 Stack 少了
 * `presentation: 'transparentModal'`，expo-router 默认的 `rgb(242,242,242)` 不透明底把遮罩和
 * 聊天页一起盖死；`topGap` 取 `sheetTopGap(760)=152` 而文件其余度量以 `SETTINGS_DIALOG_TOP=88`
 * 为原点，弹层整体下移并矮 64dp（152/608 vs 88/672）。两次都不是「谁写错了逻辑」，而是
 * **没有任何东西盯着「弹层长什么样」**：单测只跑纯逻辑，e2e 只断言文本与路由，看得见的那一层
 * 全靠人眼。人眼只能看一次，所以把它变成一条命令。
 *
 * 两层判据（结构为主、像素为辅，故意这样分工）：
 *   1. **结构 / 数值断言（主判据）**：Playwright 读 `getBoundingClientRect()` 与 `getComputedStyle()`，
 *      和 `tests/visual/baselines/<用例>/meta.json` 里的期望值比。它不受字体渲染、次像素抗锯齿、
 *      GPU 光栅化差异影响 —— 上面两次退化它都能直接说清「y 从 88 漂到 152」「遮罩被 rgb(242,242,242)
 *      盖住」，而像素 diff 只能说「差了 12%」。
 *   2. **像素比对（辅判据）**：整屏截图逐像素比，单通道差 > 8 记一处差异，允差 0.1%（抗抗锯齿）。
 *      它抓得住「结构断言没覆盖到的东西」—— 图标画错、文字被裁、颜色微调、整块元素消失。
 *
 * 「禁止未经批准更新基线」怎么落地（三道闸门，缺一不可，见 docs/VISUAL-REGRESSION.md 第 4 节）：
 *   1. **比对模式永不写基线**：写盘只有 `updateBaseline()` 一个出口，入口先过 `assertWritable()`；
 *      比对路径（`compare()`）里没有任何 `writeFile`。
 *   2. **`--update-baseline` 必须同时给 `--i-have-reviewed`**（人工看过差异才准重录）；
 *   3. **CI 里直接拒绝**：`process.env.CI` 非空 → exit 2，不给绕过的环境变量后门。
 *   重录时会打印「被替换的旧基线路径 + 引入它的 git sha」，并提示 commit message 必须含
 *   `update visual baseline`（`scripts/check-visual-baseline-approval.mjs` 会拿这条去卡提交）。
 *
 * 用法：
 *   node scripts/visual-regression.mjs                          # 比对（默认模式，永不写基线）
 *   node scripts/visual-regression.mjs --case=settings-dialog   # 只跑某个用例
 *   node scripts/visual-regression.mjs --viewport=390            # 只跑某一档视口
 *   node scripts/visual-regression.mjs --list                    # 列出用例与基线状态
 *   node scripts/visual-regression.mjs --update-baseline --i-have-reviewed
 *   node scripts/visual-regression.mjs --json reports/visual.json
 *
 * 环境：`VISUAL_APP_URL`（默认 http://127.0.0.1:8095，Web 调试端）或 `--url=`。
 * 调试端挂了先起：`bash scripts/debug/web-start.sh`。
 *
 * 退出码：0 全部通过 / 1 有断言或像素差异 / 2 用法或环境错误（含 CI 尝试更新基线）
 */
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_ROOT = path.join(ROOT, 'tests', 'visual', 'baselines')
/** 失败时的现场截图落这里（**不是基线**，只是诊断产物；`.gitignore` 已忽略 artifacts/） */
const ARTIFACT_ROOT = path.join(ROOT, 'artifacts', 'visual-regression')
const DEFAULT_APP_URL = process.env.VISUAL_APP_URL || 'http://127.0.0.1:8095'

/** 视口高度固定 760：仓库既有 390 / 360 证据图都是 390×760 / 360×760（`scripts/shot-mobile.mjs` 同源） */
const VIEWPORT_HEIGHT = 760
const DPR = 1
/** 单通道差值 ≤ 8 视为抗锯齿抖动（0 = 逐位严格，字体渲染必假红） */
const PIXEL_CHANNEL_TOLERANCE = 8
/** 像素差异占比上限 0.1%（39 万像素里约 390 个）；只在「核心区」上算，见 diffPng 的 DEV_CORNER */
const PIXEL_DIFF_LIMIT = 0.001
/** dev 调试外壳的落点（左下角 60×90）：Expo/Metro 注入的悬浮球不是产品 UI，且随机出现 */
const DEV_CORNER = { width: 60, height: 90 }

/**
 * 页面内读数助手（一次装到 `window.__vrH`，见 `main()` 里的 `addInitScript`）。
 *
 * 为什么共享一份：`rect()` / `alphaOf()` / 「最上层上色层」这几个口径必须**在所有用例里完全一致**，
 * 否则两个用例的数值没有可比性，改一处口径也没人知道另一处还在用旧写法。而且 `measure()` 是在
 * 浏览器里跑的，没法 import —— 复制粘贴 N 份是最容易悄悄漂移的做法。
 */
const DOM_HELPERS = `
window.__vrH = (() => {
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) }
  }
  const byId = (id) => document.querySelector('[data-testid="' + id + '"]')
  const rectOf = (id) => rect(byId(id))
  const bgOf = (el) => (el ? getComputedStyle(el).backgroundColor : '')
  const alphaOf = (bg) => {
    const m = /^rgba?\\(([^)]+)\\)$/.exec(bg || '')
    if (!m) return 0
    const p = m[1].split(',').map((v) => parseFloat(v))
    return p.length === 4 ? p[3] : 1
  }
  /** 铺满视口且底色带透明度的层（遮罩）；口径与 settings-dialog 用例一致 */
  const fullScrim = () => {
    const vw = innerWidth
    const vh = innerHeight
    for (const el of document.querySelectorAll('*')) {
      const bg = getComputedStyle(el).backgroundColor
      const a = alphaOf(bg)
      if (!(a > 0.05 && a < 0.95)) continue
      const r = el.getBoundingClientRect()
      if (r.width >= vw - 1 && r.height >= vh - 1) {
        return { bg, alpha: a, rect: rect(el), testid: el.getAttribute('data-testid') || el.tagName }
      }
    }
    return null
  }
  /** 某点最上层「真正上色」的那一层（elementsFromPoint 手法，见 docs 3.1） */
  const topPaint = (x, y) => {
    for (const el of document.elementsFromPoint(x, y)) {
      const bg = getComputedStyle(el).backgroundColor
      if (alphaOf(bg) > 0.05) return bg
    }
    return ''
  }
  /** 可见的叶子文本（含 testID 与 rect），用来断言「某段文案在、且在某个位置」 */
  const leaves = (root) => {
    const out = []
    for (const el of (root || document.body).querySelectorAll('*')) {
      if (el.children.length !== 0 || !el.textContent || !el.textContent.trim()) continue
      if (el.getBoundingClientRect().width <= 0) continue
      out.push({ text: el.textContent.trim(), testid: el.getAttribute('data-testid'), rect: rect(el) })
    }
    return out
  }
  /** 1px 分隔线：高 ≤1.5、有宽度、底色非全透明（rgba(0,0,0,0.04) 这种很淡的也算） */
  const ruleLines = (root) => {
    const out = []
    for (const el of (root || document.body).querySelectorAll('*')) {
      const r = el.getBoundingClientRect()
      if (!(r.height > 0 && r.height <= 1.5 && r.width > 10)) continue
      const bg = getComputedStyle(el).backgroundColor
      if (alphaOf(bg) <= 0.02) continue
      out.push({ rect: rect(el), bg })
    }
    return out.sort((a, b) => a.rect.y - b.rect.y)
  }
  return { rect, byId, rectOf, bgOf, alphaOf, fullScrim, topPaint, leaves, ruleLines }
})()
`

/** 数值断言：`undefined` / `null` 一律算不通过（缺读数不等于通过） */
const nearNum = (actual, expected, tol = 0.5) => typeof actual === 'number' && Math.abs(actual - expected) <= tol
/** 差值（用于把「间距」这类派生值 print 出来），任一端缺失就返回 null */
const gapOf = (start, end) => (typeof start === 'number' && typeof end === 'number' ? +(end - start).toFixed(1) : null)

const USAGE = [
  '用法：node scripts/visual-regression.mjs [选项]',
  '',
  '  （无参数）                     比对模式：结构断言 + 像素比对，永不写基线',
  '  --case=<name>                  只跑指定用例（逗号分隔）；默认全部',
  '  --viewport=<w[,w]>             只跑指定视口宽度；默认该用例声明的全部',
  `  --url=<url>                   被测地址（默认 $VISUAL_APP_URL 或 ${DEFAULT_APP_URL}）`,
  '  --list                         列出用例 / 视口 / 基线是否存在',
  '  --json=<file>                  机器可读结果另存一份',
  '  --update-baseline              重录基线（必须同时给 --i-have-reviewed，CI 内直接拒绝）',
  '  --i-have-reviewed              人工确认「我看过这次差异，它确实是正确状态」',
  '  --help                         本帮助',
  '',
  '退出码：0 通过 / 1 有差异 / 2 用法或环境错误（含 CI 尝试更新基线）',
].join('\n')

// ─────────────────────────────────────────────────────────────────────────────
// 用例登记表
//
// 新增用例 = 在这里加一项 + `tests/visual/baselines/<name>/meta.json`。
// `open()` 负责把页面带到「该用例要固定的那个状态」，`measure()` 负责读数值，
// `interactions()` 负责关键交互状态（打开 / 关闭 / 切子页…）的断言。
// 覆盖顺序与优先级见 docs/VISUAL-REGRESSION.md 第 6 节。
// ─────────────────────────────────────────────────────────────────────────────
const CASES = {
  'settings-dialog': {
    title: '设置弹窗（设置主页 /settings）',
    priority: 'P0',
    viewports: [390, 360],
    /** 期望值默认值；`meta.json` 里的 `expect` 是权威，两者不一致会告警（防止有人偷偷放宽） */
    defaults: {
      route: '/settings',
      dialogTop: 88,
      dialogHeight: 672,
      /** Web 弹层是通栏，左右各 16 的内边距落在内容区 —— 内容内宽 = 视口宽 − 32 */
      contentInlineInset: 32,
      /** 遮罩：`tokens.color.overlay`（Modal.module.css:2 的 --overlay-opacity: 0.36） */
      scrimColor: 'rgba(0, 0, 0, 0.36)',
      /** 分组（账户 / 应用 / 数据 / 公告 / 关于）之间的间距 */
      groupGap: 24,
      /** 首次唤起会盖上「什么新」弹窗，先关掉再进设置 */
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    /**
     * 直接打开 `/settings` 路由，而不是「点汉堡菜单 → 点设置」。
     *
     * 这个用例固定的是**设置弹窗**，不是入口路径；而抽屉路径每一步都要跟一个异步挂载的首启弹窗
     * （「什么新」）抢点击权，实测是最主要的假红来源。直接进路由既更稳，也正好把「/settings 这个
     * 路由能独立打开」本身变成断言的一部分（见 `expect.route`）。
     */
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/settings`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.settings.dialog"]', { timeout: 120000 })
      // 首启弹窗会盖在弹层上面，先关掉（关不掉也不影响数值，只影响像素）
      await dismissFirstRunModals(page, this.defaults.dismissTestIds)
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      // 子页切换动画 160ms + 首帧布局；等它彻底落定再量
      await page.waitForTimeout(900)
    },
    /** 页面内读数：全部返回原始数字，断言在 Node 侧算，便于打印 期望/实际 对照 */
    async measure(page) {
      return page.evaluate(() => {
        const q = (sel) => document.querySelector(sel)
        const rect = (el) => {
          if (!el) return null
          const r = el.getBoundingClientRect()
          return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) }
        }
        const alphaOf = (bg) => {
          const m = /^rgba?\(([^)]+)\)$/.exec(bg || '')
          if (!m) return 0
          const parts = m[1].split(',').map((v) => parseFloat(v))
          return parts.length === 4 ? parts[3] : 1
        }
        const vw = window.innerWidth
        const vh = window.innerHeight
        const dialog = q('[data-testid="w8.settings.dialog"]')
        const content = q('[data-testid="w8.settings.dialogContent"]')

        // 遮罩：铺满视口、且底色带透明度的那一层（rgba(0,0,0,0.36)）
        let scrim = null
        for (const el of document.querySelectorAll('*')) {
          const bg = getComputedStyle(el).backgroundColor
          const a = alphaOf(bg)
          if (!(a > 0.05 && a < 0.95)) continue
          const r = el.getBoundingClientRect()
          if (r.width >= vw - 1 && r.height >= vh - 1) {
            scrim = { bg, alpha: a, testid: el.getAttribute('data-testid') || el.tagName }
            break
          }
        }
        // 遮罩区（弹层上方的空白带）最上层「真正上色的那一层」——用来证明遮罩没被不透明灰底盖住
        const stack = document.elementsFromPoint(vw / 2, 20)
        const topPaintbg = stack.map((el) => getComputedStyle(el).backgroundColor).find((bg) => alphaOf(bg) > 0.05) || ''

        // 分组间距：五组标题叶子的父容器 rect 首尾相接处就是间距
        const GROUP_LABELS = ['账户', '应用', '数据', '公告', '关于']
        const groupEls = [...dialog.querySelectorAll('*')].filter(
          (n) => n.children.length === 0 && n.textContent && GROUP_LABELS.includes(n.textContent.trim()),
        )
        const groups = groupEls.map((n) => {
          const parent = n.parentElement
          const r = rect(parent)
          return { label: n.textContent.trim(), y: r.y, height: r.height }
        })
        const groupGaps = groups.slice(1).map((g, i) => +(g.y - (groups[i].y + groups[i].height)).toFixed(1))

        // ScrollView 的 contentContainer（RN-web 渲染成它唯一的子 div）才是带左右内边距的那层，
        // testID 挂在滚动容器本身上（padding 0）。所以量「内容区」要多走一层。
        let padHost = null
        if (content) {
          const kids = [...content.children]
          padHost = kids.find((el) => {
            const s = getComputedStyle(el)
            return parseFloat(s.paddingLeft) > 0 || parseFloat(s.paddingRight) > 0
          }) ?? content.firstElementChild ?? null
        }
        const ps = padHost ? getComputedStyle(padHost) : null
        const contentInnerWidth = padHost
          ? +(padHost.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight)).toFixed(1)
          : null
        return {
          pathname: location.pathname,
          viewport: { width: vw, height: vh, dpr: window.devicePixelRatio },
          dialog: rect(dialog),
          dialogBg: dialog ? getComputedStyle(dialog).backgroundColor : '',
          content: rect(content),
          contentPadding: ps ? { left: ps.paddingLeft, right: ps.paddingRight } : null,
          contentInnerWidth,
          scrim,
          scrimTopPaint: topPaintbg,
          groups,
          groupGaps,
        }
      })
    },
    /**
     * 关键交互状态：容器内切子页（URL 不变）、× 关闭、点遮罩关闭。
     * 一律先断言「关闭前是开的」，避免把「根本打不开」误判成「关得掉」。
     */
    async interactions(page, appUrl) {
      const D = '[data-testid="w8.settings.dialog"]'
      const out = []
      const dialogCount = () => page.locator(D).count()
      const push = (name, expected, actual) => out.push({ name, expected, actual })

      // 1) 「外观」子页切换：URL 不能变，弹层不能关
      await page.click('[data-testid="w8.settings.themeOption"]')
      await page.waitForTimeout(700)
      push('子页切换后 URL 仍为 /settings', '/settings', await page.evaluate(() => location.pathname))
      push('子页切换后弹层仍打开', 1, await dialogCount())

      // 2) × 关闭
      await page.click('[data-testid="w8.settings.dialogClose"]')
      await page.waitForTimeout(900)
      push('点 × 后弹层关闭', 0, await dialogCount())

      // 3) 重新打开 → 点遮罩关闭（遮罩 = 弹层上方那条空白带）
      //    注意：关掉设置会回到聊天页，首启「什么新」弹窗**会重新挂一次**，不先关掉就会卡住点击
      // 重新打开同样直接走 `/settings` 路由（理由见 open()）
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/settings`, { waitUntil: 'domcontentloaded', timeout: 120000 })
      await page.waitForSelector(D, { timeout: 60000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.waitForTimeout(700)
      push('重新打开后弹层存在（下一步的前提）', 1, await dialogCount())
      const vw = page.viewportSize().width
      await page.mouse.click(Math.round(vw / 2), 20)
      await page.waitForTimeout(900)
      push('点遮罩后弹层关闭', 0, await dialogCount())
      return out
    },
  },
}

// ─────────────────────────────────────────────────────────────────────────────
// 后续用例（P0 聊天三态 / P1 各页 / P2 深色）
//
// 一律**加项**：不复制脚本、不另起框架，上面 `settings-dialog` 的读数与断言原样保留。
// 每个用例的契约与首个用例同形：`defaults`（期望值）/ `open()`（把页面带到要固定的状态）/
// `measure()`（页面内读原始数字）/ `checks()`（Node 侧算通过与否）/ `interactions()`（交互状态）。
// `checks` 不给时回落到 `buildChecks`（那是 settings-dialog 的专用断言），新用例都自带 `checks`。
// ─────────────────────────────────────────────────────────────────────────────
const EXTRA_CASES = {
  // ── P0-1 聊天首屏空态 ──────────────────────────────────────────────────────
  'chat-home': {
    title: '聊天首屏空态（/）',
    priority: 'P0',
    viewports: [390, 360],
    defaults: {
      route: '/',
      welcomeText: '今天有什么可以帮到你？',
      disclaimerText: '内容由 AI 生成，请仔细甄别',
      /** 分段控件选中态的底色（实测 `rgb(232,237,255)`，未选中态全透明） */
      modeOnBg: 'rgb(232, 237, 255)',
      modeHeight: 32,
      /** 输入框：左右各 16 的留白，高度 130（文本域 60 + chips 行） */
      composerInset: 16,
      composerHeight: 130,
      inputHeight: 60,
      /** 底部 chips：文字 chip 94×34、图标钮 34×34。 */
      chipHeight: 34,
      chipWidth: 94,
      iconButtonSize: 34,
      /** chips 底边到输入框底边、发送钮右边到输入框右边的留白 */
      chipInset: 12,
      /** 免责声明底边到视口底的留白 */
      disclaimerBottomGap: 14,
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.chat.composerInput"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      await page.waitForTimeout(900)
    },
    async measure(page) {
      return page.evaluate(() => {
        const H = window.__vrH
        const leaves = H.leaves(document.body)
        const pick = (text) => leaves.find((n) => n.text === text) || null
        const modeOf = (id) => {
          const el = H.byId(id)
          return { id, rect: H.rect(el), bg: H.bgOf(el), label: el ? el.getAttribute('aria-label') : null }
        }
        return {
          pathname: location.pathname,
          viewport: { width: innerWidth, height: innerHeight },
          welcome: pick('今天有什么可以帮到你？'),
          disclaimer: pick('内容由 AI 生成，请仔细甄别'),
          modes: [modeOf('w8.chat.modeFast'), modeOf('w8.chat.modeExpert')],
          composer: H.rectOf('w8.chat.composer'),
          input: H.rectOf('w8.chat.composerInput'),
          // 本版「智能搜索」胶囊不露出、左侧回形针已删：左侧只剩「深度思考」一颗，
          // 附件入口是右侧那颗「＋」（`chatToolAttachmentPanel`），不再是 `composerAttach`。
          chips: ['w8.chat.composerThinking', 'w8.chat.chatToolAttachmentPanel', 'w8.chat.composerSend'].map(
            (id) => ({ id, rect: H.rectOf(id) }),
          ),
          thinkingText: H.byId('w8.chat.composerThinking')?.textContent?.trim() ?? null,
          paperclipPresent: Boolean(H.byId('w8.chat.composerAttach')),
          smartSearchPresent: Boolean(H.byId('w8.chat.composerSearch')),
          emptyState: H.rectOf('w8.chat.emptyState'),
        }
      })
    },
    checks(measured, expect, viewport) {
      const checks = []
      const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })
      const m = measured
      const vw = viewport
      const [fast, expert] = m.modes
      const chip = (id) => (m.chips.find((c) => c.id === id) ?? {}).rect ?? null
      const thinking = chip('w8.chat.composerThinking')
      const attachPanel = chip('w8.chat.chatToolAttachmentPanel')
      const send = chip('w8.chat.composerSend')

      push('路由停在 /', expect.route, m.pathname, m.pathname === expect.route)
      push('欢迎语存在', expect.welcomeText, m.welcome ? m.welcome.text : '（缺失）', m.welcome !== null && m.welcome.text === expect.welcomeText)
      push(
        '欢迎语水平居中',
        'x = (视口 − 文本宽) / 2',
        m.welcome ? `${m.welcome.rect.x}（应为 ${((vw - m.welcome.rect.width) / 2).toFixed(1)}）` : '（缺失）',
        m.welcome !== null && nearNum(m.welcome.rect.x, (vw - m.welcome.rect.width) / 2, 1),
      )
      push('模式分段控件两条都量到', 2, m.modes.filter((x) => x.rect !== null).length, m.modes.every((x) => x.rect !== null))
      push('分段控件高度', expect.modeHeight, num(fast?.rect?.height), nearNum(fast?.rect?.height, expect.modeHeight))
      push('两段同一行（y 相同）', 'y 相同', `${fast?.rect?.y} / ${expert?.rect?.y}`, fast?.rect != null && expert?.rect != null && nearNum(fast.rect.y, expert.rect.y))
      push('两段等宽', '宽度相同', `${fast?.rect?.width} / ${expert?.rect?.width}`, fast?.rect != null && expert?.rect != null && nearNum(fast.rect.width, expert.rect.width, 1))
      push(
        '两段首尾相接（分段控件无缝隙）',
        0,
        num(gapOf(fast?.rect && fast.rect.x + fast.rect.width, expert?.rect?.x)),
        nearNum(gapOf(fast?.rect && fast.rect.x + fast.rect.width, expert?.rect?.x), 0),
      )
      push(
        '默认选中「快速模式」',
        `快速=${expect.modeOnBg} / 专家=透明`,
        `快速=${fast?.bg} / 专家=${expert?.bg}`,
        fast?.bg === expect.modeOnBg && expert?.bg !== expect.modeOnBg,
      )

      push('输入框左边距', expect.composerInset, num(m.composer?.x), nearNum(m.composer?.x, expect.composerInset))
      push('输入框宽度 = 视口 − 32', vw - 32, num(m.composer?.width), nearNum(m.composer?.width, vw - 32))
      push('输入框高度', expect.composerHeight, num(m.composer?.height), nearNum(m.composer?.height, expect.composerHeight))
      push('文本域高度', expect.inputHeight, num(m.input?.height), nearNum(m.input?.height, expect.inputHeight))

      push('底部 chips 三个都在（深度思考 / ＋附件 / 发送）', 3, m.chips.filter((c) => c.rect !== null).length, m.chips.every((c) => c.rect !== null))
      push('深度思考显示完整文字', '深度思考', m.thinkingText, m.thinkingText === '深度思考')
      push('有＋时没有重复回形针', false, m.paperclipPresent, !m.paperclipPresent)
      push('不渲染智能搜索', false, m.smartSearchPresent, !m.smartSearchPresent)
      const chipYs = [thinking, attachPanel, send].filter((r) => r !== null).map((r) => r.y)
      push('三个 chips 同一行（y 相同）', 'y 全部相同', chipYs.join(' / '), chipYs.length === 3 && new Set(chipYs).size === 1)
      push(
        '文字 chip（深度思考）尺寸',
        `${expect.chipHeight} × ${expect.chipWidth}`,
        `${thinking?.height} × ${thinking?.width}`,
        thinking !== null && nearNum(thinking.height, expect.chipHeight) && nearNum(thinking.width, expect.chipWidth),
      )
      push(
        '图标钮（＋附件 / 发送）尺寸',
        `${expect.iconButtonSize} × ${expect.iconButtonSize}`,
        `${attachPanel?.width} × ${attachPanel?.height} / ${send?.width} × ${send?.height}`,
        [attachPanel, send].every((r) => r !== null && nearNum(r.width, expect.iconButtonSize) && nearNum(r.height, expect.iconButtonSize)),
      )
      push(
        'chips 底边距输入框底边',
        expect.chipInset,
        num(m.composer && send ? gapOf(send.y + send.height, m.composer.y + m.composer.height) : null),
        nearNum(m.composer && send ? gapOf(send.y + send.height, m.composer.y + m.composer.height) : null, expect.chipInset),
      )
      push(
        '发送钮右边距输入框右边',
        expect.chipInset,
        num(m.composer && send ? gapOf(send.x + send.width, m.composer.x + m.composer.width) : null),
        nearNum(m.composer && send ? gapOf(send.x + send.width, m.composer.x + m.composer.width) : null, expect.chipInset),
      )

      push('页脚免责声明存在', expect.disclaimerText, m.disclaimer ? m.disclaimer.text : '（缺失）', m.disclaimer !== null && m.disclaimer.text === expect.disclaimerText)
      push(
        '免责声明宽 = 视口 − 32',
        vw - 32,
        num(m.disclaimer?.rect?.width),
        nearNum(m.disclaimer?.rect?.width, vw - 32),
      )
      push(
        '免责声明底边距视口底',
        expect.disclaimerBottomGap,
        num(m.disclaimer ? gapOf(m.disclaimer.rect.y + m.disclaimer.rect.height, VIEWPORT_HEIGHT) : null),
        nearNum(m.disclaimer ? gapOf(m.disclaimer.rect.y + m.disclaimer.rect.height, VIEWPORT_HEIGHT) : null, expect.disclaimerBottomGap),
      )
      return checks
    },
    async interactions(page) {
      const out = []
      const push = (name, expected, actual) => out.push({ name, expected, actual })
      const bgOf = (id) => page.evaluate((i) => window.__vrH.bgOf(window.__vrH.byId(i)), id)
      const FAST = 'w8.chat.modeFast'
      const EXPERT = 'w8.chat.modeExpert'
      await page.click(`[data-testid="${EXPERT}"]`)
      await page.waitForTimeout(600)
      push('切到专家模式后「专家模式」= 选中底色', 'rgb(232, 237, 255)', await bgOf(EXPERT))
      push('切到专家模式后「快速模式」= 透明', 'rgba(0, 0, 0, 0)', await bgOf(FAST))
      await page.click(`[data-testid="${FAST}"]`)
      await page.waitForTimeout(600)
      push('切回快速模式后「快速模式」= 选中底色', 'rgb(232, 237, 255)', await bgOf(FAST))
      const toggle = page.getByTestId('w8.chat.chatToolAttachmentPanel')
      const panel = page.getByTestId('w8.chat.attachmentPanel')
      push('附件面板默认收起', false, await panel.isVisible())
      if (await toggle.isVisible()) {
        await toggle.click()
        push('点＋后显示相册', true, await panel.getByRole('button', { name: '相册', exact: true }).isVisible())
        push('点＋后显示文件', true, await panel.getByRole('button', { name: '文件', exact: true }).isVisible())
        await toggle.click()
        push('点×后隐藏附件面板', false, await panel.isVisible())
      }
      return out
    },
  },

  // ── P0-2 聊天抽屉展开 ─────────────────────────────────────────────────────
  'chat-drawer': {
    title: '聊天抽屉展开（点左上 ☰）',
    priority: 'P0',
    viewports: [390, 360],
    defaults: {
      route: '/',
      /** `apps/mobile/app/index.tsx: min(300, 屏宽 − 48)` */
      drawerMaxWidth: 300,
      /** 抽屉右侧留给「点遮罩关闭」的最小可点区 */
      maskMinTapArea: 48,
      scrimColor: 'rgba(0, 0, 0, 0.36)',
      menuLabels: ['开启新对话', '历史对话', '设置'],
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.chat.composerInput"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.click('[data-testid="w8.chat.headerMenu"]')
      await page.waitForSelector('[data-testid="w8.chat.siderDrawer"]', { timeout: 60000 })
      // 抽屉位移 + 遮罩 opacity 是同一条动画，落定前量到的是中间帧
      await page.waitForTimeout(1300)
    },
    async measure(page) {
      return page.evaluate(() => {
        const H = window.__vrH
        const vw = innerWidth
        const mask = H.byId('w8.chat.siderMask')
        const drawer = H.byId('w8.chat.siderDrawer')
        return {
          pathname: location.pathname,
          viewport: { width: vw, height: innerHeight },
          drawer: H.rect(drawer),
          drawerBg: H.bgOf(drawer),
          mask: H.rect(mask),
          /**
           * `siderMask` 本身是透明的可点层，遮罩色画在它的**父层**（Animated.View）上 ——
           * 量 testID 本体会得到 rgba(0,0,0,0)，那是假透明。见 ChatDrawer.tsx 的注释。
           */
          scrimBg: mask ? H.bgOf(mask.parentElement) : '',
          /** 抽屉右侧空白带最上层上色层：应当是遮罩（证明遮罩压在聊天页之上） */
          rightOfDrawerPaint: H.topPaint(vw - 10, Math.round(innerHeight / 2)),
          menu: H.leaves(drawer),
          chatScreen: H.rectOf('w8.chat.screen'),
        }
      })
    },
    checks(measured, expect, viewport) {
      const checks = []
      const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })
      const m = measured
      const vw = viewport
      const wantWidth = Math.min(expect.drawerMaxWidth, vw - expect.maskMinTapArea)
      push('路由仍是 /', expect.route, m.pathname, m.pathname === expect.route)
      push('抽屉宽度 = min(300, 视口 − 48)', wantWidth, num(m.drawer?.width), nearNum(m.drawer?.width, wantWidth))
      push('抽屉贴左、满高', `x=0 y=0 h=${VIEWPORT_HEIGHT}`, m.drawer ? `${m.drawer.x} / ${m.drawer.y} / ${m.drawer.height}` : '（缺失）', m.drawer !== null && m.drawer.x === 0 && m.drawer.y === 0 && nearNum(m.drawer.height, VIEWPORT_HEIGHT))
      push('遮罩铺满视口', `${vw} × ${VIEWPORT_HEIGHT}`, m.mask ? `${m.mask.width} × ${m.mask.height}` : '（缺失）', m.mask !== null && nearNum(m.mask.width, vw) && nearNum(m.mask.height, VIEWPORT_HEIGHT))
      push('遮罩底色（画在 mask 父层上）', expect.scrimColor, m.scrimBg, m.scrimBg === expect.scrimColor)
      push('遮罩压在聊天页之上（抽屉右侧最上层上色层 = 遮罩）', expect.scrimColor, m.rightOfDrawerPaint, m.rightOfDrawerPaint === expect.scrimColor)
      push(
        '抽屉右侧仍留 ≥48 的可点关闭区',
        `≥ ${expect.maskMinTapArea}`,
        num(m.drawer ? gapOf(m.drawer.x + m.drawer.width, vw) : null),
        nearNum(m.drawer ? gapOf(m.drawer.x + m.drawer.width, vw) : null, vw - wantWidth),
      )
      const found = expect.menuLabels.filter((label) => m.menu.some((n) => n.text === label))
      push('菜单项文本都在', expect.menuLabels.join(' / '), found.join(' / '), found.length === expect.menuLabels.length)
      const inDrawer = m.menu.filter((n) => expect.menuLabels.includes(n.text))
      push(
        '菜单项都落在抽屉内',
        'x ≥ 0 且右边 ≤ 抽屉右边',
        inDrawer.map((n) => `${n.text}:${n.rect.x}..${+(n.rect.x + n.rect.width).toFixed(1)}`).join(' '),
        inDrawer.length === expect.menuLabels.length && inDrawer.every((n) => n.rect.x >= 0 && n.rect.x + n.rect.width <= (m.drawer ? m.drawer.width : 0)),
      )
      return checks
    },
    async interactions(page) {
      const out = []
      const push = (name, expected, actual) => out.push({ name, expected, actual })
      const count = (id) => page.locator(`[data-testid="${id}"]`).count()
      const vw = page.viewportSize().width
      push('关闭前抽屉是开的（下一步的前提）', 1, await count('w8.chat.siderDrawer'))
      await page.mouse.click(vw - 20, Math.round(VIEWPORT_HEIGHT / 2))
      await page.waitForTimeout(900)
      push('点遮罩后抽屉关闭', 0, await count('w8.chat.siderDrawer'))
      push('点遮罩后遮罩本身也卸掉', 0, await count('w8.chat.siderMask'))
      await page.click('[data-testid="w8.chat.headerMenu"]')
      await page.waitForTimeout(1300)
      push('再点 ☰ 能重新打开（关闭不是一次性的）', 1, await count('w8.chat.siderDrawer'))
      return out
    },
  },

  // ── P0-3 聊天设置 sheet ───────────────────────────────────────────────────
  'chat-settings': {
    title: '聊天设置 sheet（底部抽屉）',
    priority: 'P0',
    viewports: [390, 360],
    defaults: {
      route: '/',
      sheetTitle: '聊天设置',
      scopeNote: '设置仅对当前聊天生效',
      /** 面板：底部弹出、上圆角 20、高度由内容撑出（实测 248） */
      panelRadius: 20,
      panelHeight: 248,
      scrimColor: 'rgba(0, 0, 0, 0.36)',
      /** sheet 上方那条带子里最上色层 = 聊天页自身底色（白），不是 shell 的不透明灰 rgb(242,242,242) */
      chatVisiblePaint: 'rgb(255, 255, 255)',
      /** 行卡：左右各 12 的内边距，两张卡首尾相接 */
      rowInset: 12,
      rowHeightTop: 70,
      rowHeightBottom: 71,
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.chat.composerInput"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.click('[data-testid="w8.chat.settingsOpen"]')
      await page.waitForSelector('[data-testid="w8.chat.settingsSheet"]', { timeout: 60000 })
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      await page.waitForTimeout(1300)
    },
    async measure(page) {
      return page.evaluate(() => {
        const H = window.__vrH
        const vw = innerWidth
        const sheet = H.byId('w8.chat.settingsSheet')
        /**
         * 面板本身没有 testID（ChatSettingsSheet 里那层 Animated.View），只能按形状认：
         * sheet 后代里唯一一个「有上圆角且高度撑起来」的容器就是它。判据收窄到
         * `borderTopLeftRadius > 0 && height > 100`，量不到就返回 null 让断言红，不猜。
         */
        let panel = null
        if (sheet) {
          for (const el of sheet.querySelectorAll('*')) {
            const s = getComputedStyle(el)
            const b = el.getBoundingClientRect()
            if (parseFloat(s.borderTopLeftRadius) > 0 && b.height > 100) {
              panel = { rect: H.rect(el), radius: s.borderTopLeftRadius, bg: s.backgroundColor }
              break
            }
          }
        }
        const chatScreen = H.byId('w8.chat.screen')
        return {
          pathname: location.pathname,
          viewport: { width: vw, height: innerHeight },
          sheet: H.rect(sheet),
          panel,
          scrim: H.fullScrim(),
          /** sheet 上方那条带子里最上色层 + 该点是否仍落在聊天页容器内 */
          abovePaint: H.topPaint(Math.round(vw / 2), 20),
          chatScreen: H.rect(chatScreen),
          chatScreenBg: H.bgOf(chatScreen),
          title: H.leaves(sheet).find((n) => n.text === '聊天设置') || null,
          scopeNote: H.rectOf('w8.chat.settingsScopeNote'),
          rows: ['w8.chat.settingsPromptRow', 'w8.chat.settingsBackgroundRow'].map((id) => ({ id, rect: H.rectOf(id) })),
        }
      })
    },
    checks(measured, expect, viewport) {
      const checks = []
      const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })
      const m = measured
      const vw = viewport
      const [topRow, bottomRow] = m.rows.map((r) => r.rect)
      const panel = m.panel
      push('路由仍是 /', expect.route, m.pathname, m.pathname === expect.route)
      push('sheet 标题文本', expect.sheetTitle, m.title ? m.title.text : '（缺失）', m.title !== null && m.title.text === expect.sheetTitle)
      push('sheet 容器铺满视口', `${vw} × ${VIEWPORT_HEIGHT}`, m.sheet ? `${m.sheet.width} × ${m.sheet.height}` : '（缺失）', m.sheet !== null && nearNum(m.sheet.width, vw) && nearNum(m.sheet.height, VIEWPORT_HEIGHT))
      push('面板上圆角', `${expect.panelRadius}px`, panel ? panel.radius : '（没量到面板）', panel !== null && panel.radius === `${expect.panelRadius}px`)
      push('面板高度', expect.panelHeight, num(panel?.rect?.height), nearNum(panel?.rect?.height, expect.panelHeight))
      push('面板底边贴视口底', VIEWPORT_HEIGHT, num(panel ? gapOf(0, panel.rect.y + panel.rect.height) : null), nearNum(panel ? panel.rect.y + panel.rect.height : null, VIEWPORT_HEIGHT))
      push('遮罩层颜色', expect.scrimColor, m.scrim ? m.scrim.bg : '（找不到铺满视口的半透明层）', m.scrim !== null && m.scrim.bg === expect.scrimColor)
      push(
        '底层聊天页可见（sheet 上方带子最上色层 = 聊天页底色，不是 rgb(242,242,242) 灰底）',
        expect.chatVisiblePaint,
        `${m.abovePaint}（面板顶边 ${panel ? panel.rect.y : '缺失'}，聊天页容器 ${m.chatScreen ? `${m.chatScreen.y}..${+(m.chatScreen.y + m.chatScreen.height).toFixed(1)}` : '缺失'}）`,
        // 探针在 y=20（聊天头部区）：面板还没开始、也没被不透明灰底盖死，说明遮罩下面是聊天页
        m.abovePaint === expect.chatVisiblePaint && panel !== null && panel.rect.y > 20,
      )
      push('行卡左右内边距均 12（宽 = 视口 − 24）', vw - 2 * expect.rowInset, topRow ? `${topRow.x} / ${topRow.width}` : '（缺失）', topRow !== null && nearNum(topRow.x, expect.rowInset) && nearNum(topRow.width, vw - 2 * expect.rowInset))
      push('第一张行卡高度', expect.rowHeightTop, num(topRow?.height), nearNum(topRow?.height, expect.rowHeightTop))
      push('第二张行卡高度', expect.rowHeightBottom, num(bottomRow?.height), nearNum(bottomRow?.height, expect.rowHeightBottom))
      push('两张行卡首尾相接', 0, num(topRow && bottomRow ? gapOf(topRow.y + topRow.height, bottomRow.y) : null), nearNum(topRow && bottomRow ? gapOf(topRow.y + topRow.height, bottomRow.y) : null, 0))
      push('范围说明行存在', expect.scopeNote, m.scopeNote ? '存在' : '（缺失）', m.scopeNote !== null)
      return checks
    },
    async interactions(page) {
      const out = []
      const push = (name, expected, actual) => out.push({ name, expected, actual })
      const count = (id) => page.locator(`[data-testid="${id}"]`).count()
      push('关闭前 sheet 是开的（下一步的前提）', 1, await count('w8.chat.settingsSheet'))
      await page.click('[data-testid="w8.chat.settingsClose"]')
      await page.waitForTimeout(900)
      push('点 × 后 sheet 关闭', 0, await count('w8.chat.settingsSheet'))
      await page.click('[data-testid="w8.chat.settingsOpen"]')
      await page.waitForTimeout(1200)
      push('再点「聊天设置」能重新打开', 1, await count('w8.chat.settingsSheet'))
      return out
    },
  },
}

// ── P1 设置子页 / 登录 / 模型选择 ────────────────────────────────────────────
/**
 * 设置子页用例的构造器：外观 / 通用 / 账户与消费三页除了「标记元素、分隔线内缩、主页入口行」
 * 以外**契约完全一致**，所以共用一个实现 —— 这是「加项」而不是「复制三份脚本」。
 */
function settingsSubpageCase(spec) {
  return {
    title: spec.title,
    priority: 'P1',
    viewports: [390, 360],
    defaults: {
      route: '/settings',
      dialogTop: 88,
      dialogHeight: 672,
      /** 标记元素 → 期望高度（`null` = 只验存在，不验高度） */
      markers: spec.markers,
      /** 1px 分隔线：条数 / 左内缩（行卡内的分隔线比卡片多缩一个图标位） */
      ruleCount: spec.ruleCount,
      ruleInset: spec.ruleInset,
      /** 设置主页上进入同一子页的那一行（交互里「返回 → 再进」用） */
      reenterRow: spec.reenterRow,
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}${spec.route}`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.settings.dialog"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      await page.waitForTimeout(900)
    },
    async measure(page) {
      const ids = Object.keys(spec.markers)
      return page.evaluate((markerIds) => {
        const H = window.__vrH
        const content = H.byId('w8.settings.dialogContent')
        const markers = {}
        for (const id of markerIds) markers[id] = H.rectOf(id)
        return {
          pathname: location.pathname,
          viewport: { width: innerWidth, height: innerHeight },
          dialog: H.rectOf('w8.settings.dialog'),
          backButton: H.rectOf('w8.settings.dialogBack'),
          content: H.rect(content),
          markers,
          rules: H.ruleLines(content),
        }
      }, ids)
    },
    checks(measured, expect, viewport) {
      const checks = []
      const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })
      const m = measured
      const vw = viewport
      push('子页切换后 URL 仍为 /settings', expect.route, m.pathname, m.pathname === expect.route)
      push('弹层顶边 y 不变', expect.dialogTop, num(m.dialog?.y), nearNum(m.dialog?.y, expect.dialogTop))
      push('弹层高度不变', expect.dialogHeight, num(m.dialog?.height), nearNum(m.dialog?.height, expect.dialogHeight))
      push('子页有返回钮（说明确实进了子页，不是主页）', '存在', m.backButton ? '存在' : '（缺失）', m.backButton !== null)
      for (const [id, want] of Object.entries(expect.markers)) {
        const r = m.markers[id]
        if (want === null || want === undefined) {
          push(`标记元素存在：${id}`, '存在', r ? '存在' : '（缺失）', r !== null)
        } else {
          push(`行 / 卡片高度：${id}`, want, num(r?.height), r !== null && nearNum(r.height, want))
        }
      }
      push('1px 分隔线条数', expect.ruleCount, m.rules.length, m.rules.length === expect.ruleCount)
      if (expect.ruleCount > 0) {
        push('分隔线左内缩', expect.ruleInset, m.rules.map((r) => r.rect.x).join(' / '), m.rules.every((r) => nearNum(r.rect.x, expect.ruleInset)))
        push(
          '分隔线宽 = 视口 − 内缩 − 32',
          vw - expect.ruleInset - 32,
          m.rules.map((r) => r.rect.width).join(' / '),
          m.rules.every((r) => nearNum(r.rect.width, vw - expect.ruleInset - 32)),
        )
      }
      return checks
    },
    async interactions(page) {
      const out = []
      const push = (name, expected, actual) => out.push({ name, expected, actual })
      const pathname = () => page.evaluate(() => location.pathname)
      const count = (id) => page.locator(`[data-testid="${id}"]`).count()
      // 1) 返回 → 设置主页（URL 不能变）
      await page.click('[data-testid="w8.settings.dialogBack"]')
      await page.waitForTimeout(900)
      push('点返回后 URL 仍为 /settings', '/settings', await pathname())
      push('点返回后弹层仍在（返回到的是主页，不是退出）', 1, await count('w8.settings.dialog'))
      push('点返回后子页返回钮消失', 0, await count('w8.settings.dialogBack'))
      // 2) 从主页再进同一子页：URL 仍为 /settings，且返回钮回来
      await page.click(`[data-testid="${spec.reenterRow}"]`)
      await page.waitForTimeout(1000)
      push('从主页再进子页后 URL 仍为 /settings', '/settings', await pathname())
      push('从主页再进子页后返回钮出现', 1, await count('w8.settings.dialogBack'))
      return out
    },
  }
}

Object.assign(EXTRA_CASES, {
  'settings-appearance': settingsSubpageCase({
    title: '设置子页：外观',
    route: '/settings/appearance',
    markers: {
      'w8.settings.themeCardLight': 82,
      'w8.settings.themeCardDark': 82,
      'w8.settings.themeCardSystem': 82,
      'w8.settings.backgroundUpload': 40,
      'w8.settings.backgroundClear': 40,
      'w8.settings.fontReset': 38,
    },
    ruleCount: 2,
    ruleInset: 32,
    reenterRow: 'w8.settings.themeOption',
  }),
  'settings-general': settingsSubpageCase({
    title: '设置子页：通用',
    route: '/settings/general',
    markers: {
      'w8.settings.generalLanguage': 56,
      'w8.settings.generalLanguagePill': 40,
      'w8.settings.generalThinkingPill': 40,
      'w8.settings.generalEnterPill': 40,
    },
    ruleCount: 2,
    ruleInset: 32,
    reenterRow: 'w8.settings.homeGeneral',
  }),
  'settings-account': settingsSubpageCase({
    title: '设置子页：账户与消费',
    route: '/settings/account',
    markers: {
      'w8.settings.openModels': 56,
      'w8.settings.openWallet': 56,
      'w8.settings.openAccount': 56,
    },
    ruleCount: 2,
    ruleInset: 64,
    reenterRow: 'w8.settings.homeAccount',
  }),

  // ── P1-5 登录页 ──────────────────────────────────────────────────────────
  login: {
    title: '登录页（/login）',
    priority: 'P1',
    viewports: [390, 360],
    defaults: {
      route: '/login',
      subtitle: '用邮箱和密码登录，token 只保存在系统安全存储里',
      /** 表单容器在弹层内从 +100 起（弹层顶 88 + 100 = 188） */
      screenTop: 188,
      /** 输入框左右各 29 的留白（字段容器的内边距） */
      fieldInset: 29,
      /** 邮箱底边 → 密码顶边的间距 */
      fieldGap: 62,
      /** 密码底边 → 提交钮顶边的间距 */
      submitGap: 26,
      submitInset: 16,
      submitHeight: 40,
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/login`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.accounts.loginScreen"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      await page.waitForTimeout(900)
    },
    async measure(page) {
      return page.evaluate(() => {
        const H = window.__vrH
        const ids = [
          'w8.accounts.loginScreen',
          'w8.accounts.loginToRegister',
          'w8.accounts.loginEmail',
          'w8.accounts.loginPassword',
          'w8.accounts.loginPasswordToggle',
          'w8.accounts.loginSubmit',
          'w8.accounts.loginForgot',
        ]
        const boxes = {}
        for (const id of ids) boxes[id] = H.rectOf(id)
        const leaves = H.leaves(H.byId('w8.accounts.loginScreen') || document.body)
        return {
          pathname: location.pathname,
          viewport: { width: innerWidth, height: innerHeight },
          boxes,
          subtitle: leaves.find((n) => n.text.startsWith('用邮箱和密码登录')) || null,
          labels: leaves.map((n) => n.text),
        }
      })
    },
    checks(measured, expect, viewport) {
      const checks = []
      const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })
      const m = measured
      const vw = viewport
      const box = (id) => m.boxes[id]
      const email = box('w8.accounts.loginEmail')
      const password = box('w8.accounts.loginPassword')
      const submit = box('w8.accounts.loginSubmit')
      push('路由停在 /login', expect.route, m.pathname, m.pathname === expect.route)
      push('登录表单容器存在', '存在', box('w8.accounts.loginScreen') ? '存在' : '（缺失）', box('w8.accounts.loginScreen') !== null)
      push('表单容器顶边', expect.screenTop, num(box('w8.accounts.loginScreen')?.y), nearNum(box('w8.accounts.loginScreen')?.y, expect.screenTop))
      push('副标题文案', expect.subtitle, m.subtitle ? m.subtitle.text : '（缺失）', m.subtitle !== null)
      push('邮箱 / 密码输入框都在', 2, [email, password].filter((r) => r !== null).length, email !== null && password !== null)
      push('输入框左边距', expect.fieldInset, num(email?.x), nearNum(email?.x, expect.fieldInset))
      push('输入框宽 = 视口 − 58', vw - 2 * expect.fieldInset, num(email?.width), nearNum(email?.width, vw - 2 * expect.fieldInset))
      push('邮箱 → 密码的字段间距', expect.fieldGap, num(email && password ? gapOf(email.y + email.height, password.y) : null), nearNum(email && password ? gapOf(email.y + email.height, password.y) : null, expect.fieldGap))
      push('提交钮宽 = 视口 − 32', vw - 32, num(submit?.width), nearNum(submit?.width, vw - 32))
      push('提交钮高度', expect.submitHeight, num(submit?.height), nearNum(submit?.height, expect.submitHeight))
      push('提交钮左边距', expect.submitInset, num(submit?.x), nearNum(submit?.x, expect.submitInset))
      push('密码 → 提交钮的间距', expect.submitGap, num(password && submit ? gapOf(password.y + password.height, submit.y) : null), nearNum(password && submit ? gapOf(password.y + password.height, submit.y) : null, expect.submitGap))
      push('「注册」「忘记密码？」都在', '注册 / 忘记密码？', `${m.labels.includes('注册') ? '注册' : '—'} / ${m.labels.includes('忘记密码？') ? '忘记密码？' : '—'}`, m.labels.includes('注册') && m.labels.includes('忘记密码？'))
      return checks
    },
    async interactions(page) {
      const out = []
      const push = (name, expected, actual) => out.push({ name, expected, actual })
      const pathname = () => page.evaluate(() => location.pathname)
      const count = (id) => page.locator(`[data-testid="${id}"]`).count()
      await page.click('[data-testid="w8.accounts.loginToRegister"]')
      await page.waitForTimeout(1200)
      push('点「注册」后 URL 变 /register', '/register', await pathname())
      push('点「注册」后到达注册表单', 1, await count('w8.accounts.registerScreen'))
      await page.goBack()
      await page.waitForTimeout(1200)
      push('返回后 URL 回到 /login', '/login', await pathname())
      push('返回后回到登录表单', 1, await count('w8.accounts.loginScreen'))
      return out
    },
  },

  // ── P1-6 模型选择 ────────────────────────────────────────────────────────
  models: {
    title: '模型选择（/models）',
    priority: 'P1',
    viewports: [390, 360],
    defaults: {
      route: '/models',
      rowHeight: 56,
      /** 相邻行顶边步进 = 行高 56 + 1px 分隔线 */
      rowStep: 57,
      rowInset: 8,
      rowLabels: ['内置服务', '第三方服务', 'DeepSeek 官方服务'],
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/models`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.models.screen"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      await page.waitForTimeout(900)
    },
    async measure(page) {
      return page.evaluate(() => {
        const H = window.__vrH
        const rows = ['w8.models.row.builtin', 'w8.models.row.thirdparty', 'w8.models.row.deepseek-official'].map((id) => ({ id, rect: H.rectOf(id) }))
        return {
          pathname: location.pathname,
          viewport: { width: innerWidth, height: innerHeight },
          screen: H.rectOf('w8.models.screen'),
          list: H.rectOf('w8.models.rowList'),
          back: H.rectOf('w8.models.back'),
          rows,
          labels: H.leaves(H.byId('w8.models.screen') || document.body).map((n) => n.text),
        }
      })
    },
    checks(measured, expect, viewport) {
      const checks = []
      const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })
      const m = measured
      const vw = viewport
      const rows = m.rows.map((r) => r.rect)
      push('路由停在 /models', expect.route, m.pathname, m.pathname === expect.route)
      push('列表容器存在', '存在', m.list ? '存在' : '（缺失）', m.list !== null)
      push('三行都量到', 3, rows.filter((r) => r !== null).length, rows.every((r) => r !== null))
      push('每行高度', expect.rowHeight, rows.map((r) => num(r?.height)).join(' / '), rows.every((r) => nearNum(r?.height, expect.rowHeight)))
      push('行宽 = 视口 − 16', vw - 2 * expect.rowInset, rows.map((r) => num(r?.width)).join(' / '), rows.every((r) => nearNum(r?.width, vw - 2 * expect.rowInset)))
      push('行左边距', expect.rowInset, rows.map((r) => num(r?.x)).join(' / '), rows.every((r) => nearNum(r?.x, expect.rowInset)))
      const steps = rows.slice(1).map((r, i) => gapOf(rows[i].y, r.y))
      push('相邻行顶边步进（行高 + 1px 分隔线）', expect.rowStep, steps.join(' / '), steps.length === 2 && steps.every((s) => nearNum(s, expect.rowStep)))
      const found = expect.rowLabels.filter((label) => m.labels.includes(label))
      push('三行文案都在', expect.rowLabels.join(' / '), found.join(' / '), found.length === expect.rowLabels.length)
      return checks
    },
    async interactions(page) {
      const out = []
      const push = (name, expected, actual) => out.push({ name, expected, actual })
      const pathname = () => page.evaluate(() => location.pathname)
      const count = (id) => page.locator(`[data-testid="${id}"]`).count()
      push('返回按钮存在（下一步的前提）', 1, await count('w8.models.back'))
      await page.click('[data-testid="w8.models.back"]')
      await page.waitForTimeout(1200)
      push('点返回后离开 /models（回到设置）', '/settings', await pathname())
      push('点返回后模型列表已卸载', 0, await count('w8.models.screen'))
      return out
    },
  },

  // ── P2 深色主题下的设置弹窗 ──────────────────────────────────────────────
  'settings-dialog-dark': {
    title: '设置弹窗（深色主题 /settings）',
    priority: 'P2',
    viewports: [390, 360],
    defaults: {
      route: '/settings',
      dialogTop: 88,
      dialogHeight: 672,
      contentInlineInset: 32,
      /** 深色下 `--overlay-opacity` 是 0.6（浅色 0.36）——这正是要单独一档基线的理由 */
      scrimColor: 'rgba(0, 0, 0, 0.6)',
      dialogBg: 'rgb(27, 27, 28)',
      groupGap: 24,
      dismissTestIds: ['w8.common.modalConfirm', 'w8.common.modalCancel'],
    },
    /**
     * 走**真路径**切主题（设置 → 外观 → 深色 → 返回主页），而不是给 context 塞
     * `colorScheme: 'dark'`：后者只改浏览器的 prefers-color-scheme，验不到应用内的主题开关，
     * 而「深色下遮罩是 0.6」这条正是由应用内的 theme 令牌决定的。
     */
    async open(page, appUrl) {
      await page.goto(`${String(appUrl).replace(/\/$/, '')}/settings/appearance`, { waitUntil: 'domcontentloaded', timeout: 180000 })
      await page.waitForSelector('[data-testid="w8.settings.dialog"]', { timeout: 120000 })
      await settleFirstRun(page, this.defaults.dismissTestIds)
      await page.click('[data-testid="w8.settings.themeCardDark"]')
      await page.waitForTimeout(1400)
      await page.click('[data-testid="w8.settings.dialogBack"]')
      await page.waitForTimeout(1000)
      await page.evaluate(() => (document.fonts ? document.fonts.ready : null))
      await page.waitForTimeout(400)
    },
    /** 读数与断言全部复用浅色用例（`CASES['settings-dialog']`）；这里只补一条深色底色 */
    checks(measured, expect, viewport) {
      const checks = buildChecks(measured, expect, viewport)
      checks.push({
        name: '深色弹层底色（浅色是 rgb(249, 250, 251)）',
        expected: expect.dialogBg,
        actual: measured.dialogBg || '（缺失）',
        ok: measured.dialogBg === expect.dialogBg,
      })
      return checks
    },
  },
})

// 深色变体直接借浅色用例的 measure()（读的是同一组元素，一行都不用重写）；
// 交互也借浅色的（它们只数 testID 与路径，与主题无关 —— 而 `themeOption` 只有主页才有，
// 所以 open() 里切完主题要先用 dialogBack 回到主页，见上面 open 的说明）。
EXTRA_CASES['settings-dialog-dark'].measure = CASES['settings-dialog'].measure
EXTRA_CASES['settings-dialog-dark'].interactions = CASES['settings-dialog'].interactions

Object.assign(CASES, EXTRA_CASES)

// ─────────────────────────────────────────────────────────────────────────────
// 参数 / git / 小工具
// ─────────────────────────────────────────────────────────────────────────────
function usage(message) {
  if (message) console.error(`${message}\n`)
  console.error(USAGE)
  process.exit(2)
}

function parseArgs(argv) {
  const opts = {
    case: '',
    viewport: '',
    url: DEFAULT_APP_URL,
    list: false,
    help: false,
    json: '',
    updateBaseline: false,
    reviewed: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue // pnpm 会原样透传 `--`
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--list') opts.list = true
    else if (arg === '--update-baseline') opts.updateBaseline = true
    else if (arg === '--i-have-reviewed') opts.reviewed = true
    else if (arg.startsWith('--case=')) opts.case = arg.slice('--case='.length)
    else if (arg.startsWith('--viewport=')) opts.viewport = arg.slice('--viewport='.length)
    else if (arg.startsWith('--url=')) opts.url = arg.slice('--url='.length)
    else if (arg.startsWith('--json=')) opts.json = arg.slice('--json='.length)
    else usage(`未知参数：${arg}`)
  }
  return opts
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

const gitHead = () => git(['rev-parse', 'HEAD']) || 'unknown'
const gitShort = () => git(['rev-parse', '--short', 'HEAD']) || 'unknown'
const gitDirty = () => git(['status', '--porcelain']).length > 0
/** 某个基线文件是哪次提交引入/最后改的（重录时打印，替代它的那个人得能被找到） */
const gitLastCommitFor = (rel) => git(['log', '-1', '--format=%h %ad %s', '--date=short', '--', rel]) || '（未入库）'

const rel = (abs) => path.relative(ROOT, abs).split(path.sep).join('/')
const num = (v) => (v === null || v === undefined ? String(v) : v)

// ─────────────────────────────────────────────────────────────────────────────
// PNG 解码 / 逐像素比对（不引依赖：pngjs 不在 dependencies 里，装包会污染 lockfile）
// 只支持 8-bit、非隔行、color type 2(RGB) / 6(RGBA) —— Chromium 的截图正是这两种
// ─────────────────────────────────────────────────────────────────────────────
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG')
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (pos + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(pos)
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const data = buffer.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += len + 12
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`不支持的 PNG（bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}）`)
  }
  const channels = colorType === 6 ? 4 : 3
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = Buffer.alloc(width * height * 4)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      let value = line[i]
      if (filter === 1) value += a
      else if (filter === 2) value += b
      else if (filter === 3) value += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      line[i] = value & 0xff
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels
      const d = (y * width + x) * 4
      out[d] = line[s]
      out[d + 1] = line[s + 1]
      out[d + 2] = line[s + 2]
      out[d + 3] = channels === 4 ? line[s + 3] : 255
    }
    prev = line
  }
  return { width, height, data: out }
}

function diffPng(expectedBuf, actualBuf) {
  const a = decodePng(expectedBuf)
  const b = decodePng(actualBuf)
  if (a.width !== b.width || a.height !== b.height) {
    return { sizeMismatch: true, expectedSize: `${a.width}x${a.height}`, actualSize: `${b.width}x${b.height}` }
  }
  let changed = 0
  let changedCore = 0
  let changedCorner = 0
  const boxes = new Map()
  for (let i = 0; i < a.data.length; i += 4) {
    const d = Math.max(
      Math.abs(a.data[i] - b.data[i]),
      Math.abs(a.data[i + 1] - b.data[i + 1]),
      Math.abs(a.data[i + 2] - b.data[i + 2]),
      Math.abs(a.data[i + 3] - b.data[i + 3]),
    )
    if (d <= PIXEL_CHANNEL_TOLERANCE) continue
    changed++
    const px = (i / 4) % a.width
    const py = Math.floor(i / 4 / a.width)
    // dev 外壳区：左下角 60×90。Expo/Metro 的调试悬浮球是**注入的**（不是产品 UI），
    // 而且不是每次都在（实测 4 次运行里出现 2 次），所以只有它这一块从「核心区」里剔出去；
    // 核心区仍是 0.1% 的严格阈值。这一块的**产品属性**由结构断言兜着（分组位置/间距/内宽）。
    if (px < DEV_CORNER.width && py > a.height - DEV_CORNER.height) changedCorner++
    else changedCore++
    const key = `${Math.floor(px / 40) * 40},${Math.floor(py / 40) * 40}`
    const box = boxes.get(key) ?? { x: Math.floor(px / 40) * 40, y: Math.floor(py / 40) * 40, count: 0 }
    box.count++
    boxes.set(key, box)
  }
  const total = a.width * a.height
  const coreTotal = total - Math.min(DEV_CORNER.width, a.width) * Math.min(DEV_CORNER.height, a.height)
  const hot = [...boxes.values()]
    .sort((x, y) => y.count - x.count)
    .slice(0, 3)
    .map((box) => `(${box.x},${box.y}) ${box.count}px`)
  return {
    sizeMismatch: false,
    changed,
    changedCore,
    changedCorner,
    total,
    ratio: changed / total,
    ratioCore: coreTotal > 0 ? changedCore / coreTotal : 0,
    hot,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 基线读写（写盘只有一个出口，且必须先过 assertWritable）
// ─────────────────────────────────────────────────────────────────────────────
function assertWritable(opts) {
  if (!opts.updateBaseline) {
    throw new Error('内部错误：只有 --update-baseline 模式允许写基线')
  }
  if (process.env.CI) {
    console.error('[拒绝] 检测到 CI 环境（process.env.CI=' + process.env.CI + '），**禁止**在 CI 里更新视觉基线。')
    console.error('[拒绝] 基线只能由人看过差异后在本机重录，并把变更随 commit 一起送审。')
    process.exit(2)
  }
  if (!opts.reviewed) {
    console.error('[拒绝] --update-baseline 必须同时给 --i-have-reviewed。')
    console.error('[拒绝] 这条参数的含义是「我看过这次的差异，它确实是修复后的正确状态」，不是「让测试通过」。')
    process.exit(2)
  }
}

async function readMeta(caseName) {
  const file = path.join(BASELINE_ROOT, caseName, 'meta.json')
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

const baselinePng = (caseName, viewport) => path.join(BASELINE_ROOT, caseName, `${viewport}.png`)

// ─────────────────────────────────────────────────────────────────────────────
// 截图前的稳定化
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 隐藏只在 dev server 下出现的调试外壳，否则像素比对会假红。
 *
 * 实测定到的两类噪声（结构断言不受它们影响，只有像素比对受影响）：
 *   1. **Expo dev 悬浮球**（左下角深色圆角方块 + ⚡）：不是每次都在 —— 首次挂载后若干秒才注入，
 *      于是「录基线那一次没有、比对那一次有」，diff 稳定落在 (8..49, 710..751) 这一小块，
 *      正好盖住「关于」分组。360 视口实测 0.627% 假红就是这个。
 *   2. **`#error-toast`**：Metro 的错误提示层，万一有也会盖住画面。
 *
 * 判据故意收窄到「position:fixed + 小尺寸 + 贴左下角」，并且**把隐藏了什么打印出来** ——
 * 万一以后有真的产品元素落进这个形状，日志里能立刻看见，不会静默地把缺陷藏掉。
 */
async function hideDevChrome(page) {
  return page.evaluate(() => {
    const hidden = []
    const toast = document.getElementById('error-toast')
    if (toast) {
      toast.style.setProperty('visibility', 'hidden', 'important')
      hidden.push({ id: 'error-toast' })
    }
    for (const el of document.querySelectorAll('body > *')) {
      const s = getComputedStyle(el)
      if (s.position !== 'fixed' || s.visibility === 'hidden' || s.display === 'none') continue
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.width > 120 || r.height > 120) continue
      const nearLeftBottom = r.left < 80 && r.bottom > window.innerHeight - 120
      if (!nearLeftBottom) continue
      el.style.setProperty('visibility', 'hidden', 'important')
      hidden.push({ cls: String(el.className).slice(0, 60), rect: [r.x, r.y, r.width, r.height].map(Math.round) })
    }
    return hidden
  })
}

/**
 * 关掉首启弹窗（「什么新」之类）。
 *
 * 它**异步**挂上来，而且关掉设置回到聊天页时会**再挂一次**：只等固定 2s 再点一次会偶尔点空，
 * 随后点「打开边栏」或「设置」就被 `w8.common.modalCancel` 的遮罩拦住 —— 实测两次假红都是它。
 * 所以改成「点一轮、等一轮、再看一轮」，最多三轮；没有可点的就直接返回。
 */
async function dismissFirstRunModals(page, ids) {
  for (let round = 0; round < 3; round++) {
    let hit = false
    for (const id of ids) {
      const el = page.locator(`[data-testid="${id}"]`)
      if (await el.count()) {
        await el.first().click({ timeout: 3000 }).catch(() => {})
        hit = true
      }
    }
    if (!hit) return
    await page.waitForTimeout(400)
  }
}

/**
 * 聊天页场景的「首启弹窗」清理（比上面那个更严格）。
 *
 * `w8.announcements.popup`（公告弹窗）是**异步**挂上来的：`waitForSelector` 等到输入框时它往往
 * 还没出现，「点一轮、没有就走」会直接返回，随后所有点击都被它的遮罩拦住 —— 实测 chat-home 的
 * 「切专家模式」就卡死在这里（30s 超时，日志里那句 `subtree intercepts pointer events` 就是它）。
 * 所以这里改成「等它出现 → 点掉 → 确认真的没了」，空转 4 轮就认为本来没有。
 */
async function settleFirstRun(page, ids) {
  const popup = () => page.locator('[data-testid="w8.announcements.popup"]')
  let emptyRounds = 0
  for (let round = 0; round < 12; round++) {
    if (await popup().count()) {
      emptyRounds = 0
      for (const id of ids) {
        const el = page.locator(`[data-testid="${id}"]`)
        if (await el.count()) await el.first().click({ timeout: 5000 }).catch(() => {})
      }
      await page.waitForTimeout(500)
      continue
    }
    await page.waitForTimeout(600)
    if (++emptyRounds >= 4) return
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 断言
// ─────────────────────────────────────────────────────────────────────────────
function buildChecks(measured, expect, viewport) {
  const checks = []
  const push = (name, expected, actual, ok) => checks.push({ name, expected, actual, ok })

  push('路由停在 /settings', expect.route, measured.pathname, measured.pathname === expect.route)

  push(
    '弹层顶边 y',
    expect.dialogTop,
    num(measured.dialog?.y),
    measured.dialog !== null && Math.abs(measured.dialog.y - expect.dialogTop) <= 0.5,
  )
  push(
    `弹层高度（${viewport} 视口）`,
    expect.dialogHeight,
    num(measured.dialog?.height),
    measured.dialog !== null && Math.abs(measured.dialog.height - expect.dialogHeight) <= 0.5,
  )
  push(
    `内容区左右内边距合计满足「内容内宽 = 视口宽 − ${expect.contentInlineInset}」`,
    viewport - expect.contentInlineInset,
    num(measured.contentInnerWidth),
    measured.contentInnerWidth !== null && Math.abs(measured.contentInnerWidth - (viewport - expect.contentInlineInset)) <= 0.5,
  )
  push(
    '遮罩层颜色',
    expect.scrimColor,
    measured.scrim ? measured.scrim.bg : '（找不到铺满视口的半透明层）',
    measured.scrim !== null && measured.scrim.bg === expect.scrimColor,
  )
  push(
    '遮罩可见（弹层上方最上层上色层 = 遮罩，不是 rgb(242,242,242) 灰底）',
    expect.scrimColor,
    measured.scrimTopPaint || '（无色）',
    measured.scrimTopPaint === expect.scrimColor,
  )
  const gaps = measured.groupGaps ?? []
  push(
    `分组间距 ×${gaps.length}`,
    expect.groupGap,
    gaps.length ? gaps.join(' / ') : '（没量到分组）',
    gaps.length >= 2 && gaps.every((g) => Math.abs(g - expect.groupGap) <= 0.5),
  )
  return checks
}

function buildInteractionChecks(interactions) {
  return interactions.map((it) => ({
    name: `交互：${it.name}`,
    expected: it.expected,
    actual: it.actual,
    ok: it.expected === it.actual,
  }))
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(USAGE)
    return 0
  }

  const caseNames = (opts.case ? opts.case.split(',') : Object.keys(CASES)).map((s) => s.trim()).filter(Boolean)
  for (const name of caseNames) {
    if (!CASES[name]) usage(`未知用例：${name}（已登记：${Object.keys(CASES).join(', ')}）`)
  }

  if (opts.list) {
    for (const name of caseNames) {
      const meta = await readMeta(name)
      console.log(`${name}  [${CASES[name].priority}]  ${CASES[name].title}`)
      for (const vw of CASES[name].viewports) {
        const png = baselinePng(name, vw)
        let exists = false
        try {
          await readFile(png)
          exists = true
        } catch {
          exists = false
        }
        console.log(`  ${vw}×${VIEWPORT_HEIGHT}  基线 ${exists ? rel(png) : '（缺，需 --update-baseline）'}`)
      }
      console.log(`  meta ${meta ? `commit=${meta.gitCommit} dpr=${meta.dpr} 生成于 ${meta.generatedAt}` : '（缺）'}`)
    }
    return 0
  }

  // 只有重录模式才过闸门；比对模式**根本不进这个函数**，所以永远不会写基线
  if (opts.updateBaseline) assertWritable(opts)

  // 环境自检：调试端没起就别跑半小时的假红
  try {
    const res = await fetch(opts.url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
  } catch (error) {
    console.error(`[环境] 被测地址不可用：${opts.url}（${error.message}）`)
    console.error('[环境] 先起 Web 调试端：bash scripts/debug/web-start.sh')
    return 2
  }

  const results = []
  const browser = await chromium.launch()
  try {
    for (const name of caseNames) {
      const def = CASES[name]
      const meta = await readMeta(name)
      if (!opts.updateBaseline && !meta) {
        console.error(`[基线] 缺少 tests/visual/baselines/${name}/meta.json —— 先跑 --update-baseline --i-have-reviewed`)
        return 2
      }
      const expect = { ...def.defaults, ...(meta?.expect ?? {}) }
      if (meta?.expect) {
        for (const key of Object.keys(def.defaults)) {
          const fromMeta = JSON.stringify(meta.expect[key])
          const fromCode = JSON.stringify(def.defaults[key])
          if (meta.expect[key] !== undefined && fromMeta !== fromCode) {
            console.warn(`[漂移] ${name}.${key}：meta.json=${fromMeta} ≠ 脚本默认 ${fromCode}（放宽期望必须随基线一起送审）`)
          }
        }
      }
      const viewports = (opts.viewport ? opts.viewport.split(',').map(Number) : def.viewports).filter((v) => {
        if (!def.viewports.includes(v)) {
          console.warn(`[跳过] ${name} 未声明视口 ${v}（已声明：${def.viewports.join(', ')}）`)
          return false
        }
        return true
      })

      for (const vw of viewports) {
        const context = await browser.newContext({
          viewport: { width: vw, height: VIEWPORT_HEIGHT },
          deviceScaleFactor: DPR,
          locale: 'zh-CN',
          colorScheme: 'light',
          reducedMotion: 'reduce', // 关掉 160ms 子页过渡，录/比对取的是同一帧
        })
        // 页面内读数助手：装到 window.__vrH 上，各用例的 measure() 共用同一套口径
        await context.addInitScript({ content: DOM_HELPERS })
        const page = await context.newPage()
        const pageErrors = []
        page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)))
        const url = `${opts.url.replace(/\/$/, '')}/`
        console.log(`\n[${opts.updateBaseline ? 'update' : 'compare'}] ${name} @ ${vw}×${VIEWPORT_HEIGHT}  ${url}`)
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 180000 })
        await def.open(page, opts.url)
        const hiddenDevChrome = await hideDevChrome(page)
        if (hiddenDevChrome.length) console.log(`  · 已隐藏 dev 外壳 ${hiddenDevChrome.length} 个：${JSON.stringify(hiddenDevChrome)}`)
        const measured = await def.measure(page)
        const shot = await page.screenshot()
        const interactions = def.interactions ? await def.interactions(page, opts.url) : []
        await context.close()

        // 结构断言：用例自带 `checks` 就用它（新用例），否则回落到 `buildChecks`（settings-dialog 专用）
        const structural = def.checks ? def.checks(measured, expect, vw) : buildChecks(measured, expect, vw)
        const checks = [...structural, ...buildInteractionChecks(interactions)]
        if (pageErrors.length) {
          console.warn(`[页面错误] ${pageErrors.length} 条：${pageErrors.slice(0, 3).join(' | ')}`)
        }

        if (opts.updateBaseline) {
          // 重录也要过结构断言：基线必须是「正确状态」。对不上就别把错误状态锁进基线。
          const failedChecks = checks.filter((c) => !c.ok)
          for (const c of checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}  期望 ${c.expected} / 实际 ${c.actual}`)
          if (failedChecks.length) {
            console.warn(`  ⚠ 当前状态与期望值有 ${failedChecks.length} 项不符 —— 基线会把**错误状态**锁进去，先修实现再重录`)
          }
          const pngPath = baselinePng(name, vw)
          const metaPath = path.join(BASELINE_ROOT, name, 'meta.json')
          const existed = await readFile(pngPath).then(() => true).catch(() => false)
          await mkdir(path.dirname(pngPath), { recursive: true })
          // 每个视口各写一次 meta：必须**重新读**当前文件，否则同一轮里后写的视口会把先写的弄丢
          const mergedMeta = (await readMeta(name)) ?? {}
          const nextMeta = {
            case: name,
            title: def.title,
            priority: def.priority,
            generatedAt: new Date().toISOString(),
            gitCommit: gitShort(),
            gitCommitFull: gitHead(),
            gitDirty: gitDirty(),
            command: 'node scripts/visual-regression.mjs --update-baseline --i-have-reviewed',
            appUrl: opts.url,
            dpr: DPR,
            viewportHeight: VIEWPORT_HEIGHT,
            pixelChannelTolerance: PIXEL_CHANNEL_TOLERANCE,
            pixelDiffLimit: PIXEL_DIFF_LIMIT,
            expect,
            measured: { ...(mergedMeta.measured ?? {}), [String(vw)]: measured },
          }
          await writeFile(pngPath, shot)
          await writeFile(metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`)
          if (existed) {
            console.log(`[update] 覆盖旧基线：${rel(pngPath)}`)
            console.log(`[update]   旧基线的最后修改：${gitLastCommitFor(rel(pngPath))}`)
          } else {
            console.log(`[update] 新建基线：${rel(pngPath)}`)
          }
          console.log(`[update] 元数据：${rel(metaPath)}  commit=${nextMeta.gitCommit} dpr=${DPR}${nextMeta.gitDirty ? '  ⚠ 工作树不干净（基线取自未提交状态）' : ''}`)
          results.push({ case: name, viewport: vw, mode: 'update', checks, measured, pngPath, ok: failedChecks.length === 0 })
          continue
        }

        // ── 比对模式：只读，不写任何基线 ───────────────────────────────────
        const pngPath = baselinePng(name, vw)
        let expectedBuf
        try {
          expectedBuf = await readFile(pngPath)
        } catch {
          console.error(`[比对] 缺基线图片 ${rel(pngPath)} —— 先跑 --update-baseline --i-have-reviewed`)
          return 2
        }
        const pixel = diffPng(expectedBuf, shot)
        const limit = meta?.pixelDiffLimit ?? PIXEL_DIFF_LIMIT
        const pixelOk = !pixel.sizeMismatch && pixel.ratioCore <= limit
        if (!pixel.sizeMismatch && pixel.changedCorner > 0 && pixel.ratioCore <= limit) {
          console.warn(`  · 左下角 dev 外壳区有 ${pixel.changedCorner}px 差异，已按 DEV_CORNER 排除（不是产品退化）`)
        }
        const roundTrips = [
          ...checks,
          {
            name: '像素比对（核心区 Δ>8 的像素占比；左下角 dev 外壳区不计）',
            expected: `≤ ${(limit * 100).toFixed(2)}%`,
            actual: pixel.sizeMismatch
              ? `尺寸不一致 ${pixel.actualSize} ≠ ${pixel.expectedSize}`
              : `核心区 ${(pixel.ratioCore * 100).toFixed(3)}% / 全图 ${(pixel.ratio * 100).toFixed(3)}%${pixel.hot.length ? `  热点 ${pixel.hot.join(' ')}` : ''}`,
            ok: pixelOk,
          },
        ]
        for (const c of roundTrips) {
          console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}  期望 ${c.expected} / 实际 ${c.actual}`)
        }
        const ok = roundTrips.every((c) => c.ok)
        if (!ok) {
          const actualPath = path.join(ARTIFACT_ROOT, `${name}-${vw}-actual.png`)
          await mkdir(ARTIFACT_ROOT, { recursive: true })
          await writeFile(actualPath, shot)
          console.log(`  ↳ 实际截图已存 ${rel(actualPath)}（诊断用，不是基线）与基线 ${rel(pngPath)} 对照`)
        }
        results.push({ case: name, viewport: vw, mode: 'compare', checks: roundTrips, measured, pixel, ok })
        if (!ok) console.log(`[FAIL] ${name} @ ${vw}：${roundTrips.filter((c) => !c.ok).length} 项不符`)
        else console.log(`[PASS] ${name} @ ${vw}`)
      }
    }
  } finally {
    await browser.close()
  }

  if (opts.json) {
    const file = path.resolve(ROOT, opts.json)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify({ mode: opts.updateBaseline ? 'update' : 'compare', gitCommit: gitShort(), results }, null, 2)}\n`)
    console.log(`\n[json] ${rel(file)}`)
  }

  if (opts.updateBaseline) {
    console.log('\n[update] 基线已重录。提交前请确认：')
    console.log('[update]   1. commit message 必须含 `update visual baseline`（否则 scripts/check-visual-baseline-approval.mjs 会红）')
    console.log('[update]   2. 基线变更与生产代码变更分开评审：给 reviewer 附上旧图 / 新图与上面这份数值对照')
    const drifted = results.filter((r) => !r.ok)
    if (drifted.length) {
      console.error(`\n[警告] ${drifted.length} 个用例/视口的实测值与期望不符，基线可能锁进了错误状态：${drifted.map((r) => `${r.case}@${r.viewport}`).join(', ')}`)
      return 1
    }
    return 0
  }

  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    console.error(`\n[FAIL] ${failed.length} 个用例/视口不符：${failed.map((r) => `${r.case}@${r.viewport}`).join(', ')}`)
    return 1
  }
  console.log(`\n[PASS] ${results.length} 个用例/视口全部通过（结构断言 + 像素比对）`)
  return 0
}

process.exitCode = await main().catch((error) => {
  console.error(`[异常] ${error?.stack ?? error}`)
  return 1
})
