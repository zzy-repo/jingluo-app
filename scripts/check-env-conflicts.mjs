#!/usr/bin/env node
/**
 * check-env-conflicts.mjs —— 环境冲突**静态检测**（无副作用：不装包、不写文件、不改配置）。
 *
 * 为什么需要它：同一台机器上多个 git worktree（D:/repos/jingluo、D:/jingluo-ui、
 * D:/repos/jingluo-build …）各自 `pnpm install` 时共享几处**可变**资源。实测过的真实事故：
 *
 *   D:/repos/jingluo/node_modules/clsx -> D:\pn\vstore\clsx@2.1.1\node_modules\clsx
 *   D:/jingluo-ui 的 virtualStoreDir = D:/pn      ← 把 D:/pn 当成自己的 store 根
 *
 *   → jingluo 的 store（D:/pn/vstore）**嵌套在** jingluo-ui 的 store 根目录里：
 *     UI 一侧一 install 就清理自己的 store 根，vstore/ 被连带删掉，我方链接全断。
 *
 * 本脚本把这类「配置层面就能判死」的问题在**装包之前**报出来，逐条给规则号：
 *
 *   ENV-STORE-NESTED              A 的 virtualStoreDir 是 B 的祖先（按路径段比较）  fail
 *   ENV-WORKTREE-STORE-COLLISION  两个 worktree 的 virtualStoreDir 指向同一路径     fail
 *   ENV-STORE-INSIDE-OTHER-REPO   store 落在另一个 worktree 的目录树内             fail
 *   ENV-STORE-ABS-PATH            virtualStoreDir 写成绝对路径 / 解析到 worktree 外  fail
 *   ENV-BROKEN-LINK               node_modules 下符号链接的目标不存在              fail
 *   ENV-CONFIG-DOUBLE             .npmrc 与 pnpm-workspace.yaml 取值不一致         warn
 *   ENV-SHARED-MUTABLE-TMP        $TMP/jingluo-build 未按 worktree 分子目录         warn
 *   ENV-SHARED-METRO-CACHE        Metro 默认缓存目录无 per-worktree 隔离            warn
 *   ENV-DEAD-STORE                像 store 但没有任何 pnpm-workspace.yaml 引用它     warn
 *
 * ENV-STORE-ABS-PATH 的回归防护语义：`pnpm-workspace.yaml` 由 git 跟踪，所有 worktree
 * 共享同一份内容，写死绝对路径 = **一次提交改掉全部 worktree**。判据是「绝对路径
 * （含 Windows 盘符 / UNC，在 Linux 上也认）或相对但解析到自己 worktree 之外」。
 * 分级：**当前 worktree**（本脚本运行的 root）命中 → fail（这是本仓库能修、也必须修的范围）；
 * 同机**其它** worktree 命中 → warn（那是它们自己的工作区，本仓库改不了它们；它们的
 * 共享/嵌套隐患另有 ENV-STORE-NESTED / -COLLISION / -INSIDE-OTHER-REPO 三条 fail 兜）。
 *
 * ## 平台差异（CI 是 ubuntu-latest，必须写清楚，否则会误报把 CI 卡死）
 *
 * 只检查 Windows 上才成立的共享资源形态的两条规则，在非 win32 平台**自动 skip**
 * （status=skip，不计入 fail/warn，不影响退出码）：
 *
 *   ENV-SHARED-MUTABLE-TMP   $TMP 下的构建 handoff 目录（Windows 多 worktree 并用才有的形态）
 *   ENV-SHARED-METRO-CACHE   多 worktree 共用 $TMP/metro-cache（同上）
 *
 * 其余规则（STORE-ABS-PATH / STORE-NESTED / WORKTREE-STORE-COLLISION /
 * STORE-INSIDE-OTHER-REPO / BROKEN-LINK / CONFIG-DOUBLE / DEAD-STORE）在 Linux 上照常执行，
 * 且不依赖盘符扫描（`D:` 形态的绝对路径在任何平台都按绝对路径识别）。
 *
 * 另外**主动放行**全局 CAS（`<盘>:\.pnpm-store\v*` 或 `~/.pnpm-store`）：pnpm 对它加了
 * 文件锁，多 worktree 共享是安全的。把安全共享当告警会让真告警被淹掉。
 *
 * 用法：
 *   node scripts/check-env-conflicts.mjs                # 人读表格
 *   node scripts/check-env-conflicts.mjs --json         # 只有 JSON（stdout 干净，供 spawn 解析）
 *   node scripts/check-env-conflicts.mjs --report       # 只改退出码：有 fail 也退 0
 *   node scripts/check-env-conflicts.mjs --root <path>  # 指定 workspace 根（默认=本脚本所在仓库）
 *
 * 退出码：有 fail → 1；只有 warn → 0；有 fail 但带 --report → 0。
 *
 * 硬约束：**不执行 pnpm install**、不删除任何目录、不写任何文件。唯一的外部命令是
 * `git worktree list`（发现 worktree）与 `du -sh`（只给 ENV-DEAD-STORE 报体积，失败即忽略）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SELF), '..');

/** 符号链接扫描上限（条），超过就停并在详情里标明「已截断」 */
const LINK_SCAN_BUDGET = 2000;
/** 符号链接扫描的最大深度（node_modules/<pkg> 与 node_modules/@scope/<pkg>） */
const LINK_SCAN_DEPTH = 3;
/** 扫描时跳过的目录名：.pnpm 内部是 store 的镜像，走进去既慢又全是 store 内部链接 */
const LINK_SCAN_SKIP = new Set(['.pnpm', '.cache', '.tmp', '.vite', '.turbo']);

const RULES = {
  'ENV-STORE-ABS-PATH': 'fail',
  'ENV-STORE-NESTED': 'fail',
  'ENV-WORKTREE-STORE-COLLISION': 'fail',
  'ENV-STORE-INSIDE-OTHER-REPO': 'fail',
  'ENV-BROKEN-LINK': 'fail',
  'ENV-CONFIG-DOUBLE': 'warn',
  'ENV-SHARED-MUTABLE-TMP': 'warn',
  'ENV-SHARED-METRO-CACHE': 'warn',
  'ENV-DEAD-STORE': 'warn',
};

/**
 * 只在某些平台成立的规则。不在此表里的规则**所有平台都跑**。
 * 见文件头「平台差异」：非 win32 上命中此表的规则输出 status=skip（不阻断）。
 */
const RULE_PLATFORMS = {
  'ENV-SHARED-MUTABLE-TMP': ['win32'],
  'ENV-SHARED-METRO-CACHE': ['win32'],
};

/**
 * 每条规则的可执行修复命令。fail 时会逐条打印（约定：自动阻断必须附带「照着做就行」的命令，
 * 不能只报错）。新增 fail 级规则时**必须**在这里补一条，否则 printReport 会标「缺修复命令」。
 */
const REPAIR = {
  'ENV-STORE-ABS-PATH': [
    'node scripts/worktree-init.mjs            # dry-run：先看它要把 virtualStoreDir 改成什么',
    'node scripts/worktree-init.mjs --apply    # 落盘：virtualStoreDir → .pnpm-store（仓库内相对路径）',
    '# 或手工：把 pnpm-workspace.yaml 里那一行改成  virtualStoreDir: .pnpm-store',
    'rm -rf node_modules .pnpm-store && pnpm install   # 让新 store 一次性重建（先停 dev server，并确认同机其它 worktree 没在 install）',
  ],
  'ENV-STORE-NESTED': [
    'node scripts/worktree-init.mjs --path <内侧 worktree> --apply   # 把内侧 store 改成仓库内相对路径',
    '# 改了配置一侧必须重装：cd <该 worktree> && rm -rf node_modules .pnpm-store && pnpm install',
    '# 外侧那个「store 根」目录（如 D:/pn）的清理必须人工确认后单独做，本仓库脚本不删任何目录',
  ],
  'ENV-WORKTREE-STORE-COLLISION': [
    'node scripts/worktree-init.mjs --path <其中一个 worktree> --apply   # 其中一个改成相对路径，两者即分离',
    'cd <该 worktree> && rm -rf node_modules .pnpm-store && pnpm install',
  ],
  'ENV-STORE-INSIDE-OTHER-REPO': [
    'node scripts/worktree-init.mjs --path <store 落在别人目录里的那个 worktree> --apply',
    'cd <该 worktree> && rm -rf node_modules .pnpm-store && pnpm install',
  ],
  'ENV-BROKEN-LINK': [
    'cd <报错的那个 worktree> && rm -rf node_modules && pnpm install   # 让 store 与链接一次性重建',
    'node scripts/check-env-conflicts.mjs   # 重装后再跑一次，确认 ENV-BROKEN-LINK 已转 ok',
  ],
  'ENV-CONFIG-DOUBLE': [
    '# .npmrc 的 pnpm 专有键在 pnpm 12 上根本不生效（只读 pnpm-workspace.yaml），删掉它们：',
    'node scripts/worktree-init.mjs --path <该 worktree> --apply   # 会顺带清掉 .npmrc 里的 pnpm 键',
  ],
  'ENV-SHARED-MUTABLE-TMP': [
    'node scripts/build/env-init.mjs   # 构建侧会把 handoff JSON 写进 per-worktree 子目录（BUILD_CHANNEL_TMP）',
  ],
  'ENV-SHARED-METRO-CACHE': [
    '# 给 metro.config.js 加 per-worktree 缓存目录：cacheStores: [new FileStore({ root: path.join(__dirname, ".metro-cache") })]',
  ],
  'ENV-DEAD-STORE': [
    '# 确认该目录确实没人用（grep 各 worktree 的 pnpm-workspace.yaml virtualStoreDir）后再人工删除；本脚本不删目录',
  ],
};

/* ────────────────────────────── 小工具 ────────────────────────────── */

/** Windows 路径统一成正斜杠（pnpm 配置里本来就写正斜杠），并去掉尾部斜杠 */
function toPosix(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return s === '' ? '/' : s;
}

/** 比较用的键：正斜杠 + 小写（Windows 文件系统大小写不敏感） */
function pathKey(p) {
  return toPosix(p).toLowerCase();
}

/**
 * 是否是绝对路径 —— **跨平台**判断。
 *
 * 为什么不直接用 `path.isAbsolute`：在 Linux runner（CI）上 `path.isAbsolute('D:/pn')`
 * 返回 false，于是「有人把 Windows 绝对路径提交进 pnpm-workspace.yaml」这件事在 CI 上
 * 会静默放行。这里显式认三种形态：POSIX 绝对（`/x`）、Windows 盘符（`D:`、`D:/x`、
 * `D:\x`）、UNC（`\\srv\share`、`//srv/share`）。
 */
function isAbsoluteAnyStyle(p) {
  const s = String(p || '').trim();
  if (!s) return false;
  if (path.isAbsolute(s)) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (/^[A-Za-z]:$/.test(s)) return true;
  if (/^\\\\/.test(s) || /^\/\//.test(s)) return true;
  return false;
}

/** 该规则在本平台是否自动 skip（见文件头「平台差异」） */
function ruleSkipsHere(rule) {
  const allowed = RULE_PLATFORMS[rule];
  return Boolean(allowed) && !allowed.includes(process.platform);
}

function skipMessage(rule) {
  const allowed = (RULE_PLATFORMS[rule] || []).join(' / ');
  return `本平台（${process.platform}）自动 skip：该规则只描述 ${allowed} 上的共享资源形态，非该平台不适用也不会误报；其余 ${Object.keys(RULES).length - Object.keys(RULE_PLATFORMS).length} 条规则照常执行`;
}

/**
 * 路径段级祖先判断。**不能用字符串前缀**：
 *   D:/pn  是 D:/pn/vstore 的祖先；
 *   D:/pnn 不是 D:/pn 的祖先（字符串前缀会给 false positive）。
 */
function isAncestorDir(ancestor, descendant) {
  const a = pathKey(ancestor);
  const d = pathKey(descendant);
  if (!a || !d) return false;
  if (a === d) return false;
  return d.startsWith(a === '/' ? '/' : `${a}/`);
}

/** a 在 b 的目录树内（含相等） */
function isInsideOrEqual(inner, outer) {
  const i = pathKey(inner);
  const o = pathKey(outer);
  if (!i || !o) return false;
  return i === o || i.startsWith(o === '/' ? '/' : `${o}/`);
}

/** 全局 CAS：<盘>:\.pnpm-store\v* 或 ~/.pnpm-store —— pnpm 有文件锁，**允许共享** */
function globalCasReason(p) {
  const key = pathKey(p);
  if (/^[a-z]:\/\.pnpm-store(\/|$)/.test(key)) return `盘根 CAS（${path.win32.normalize(toPosix(p))}）`;
  const home = pathKey(os.homedir());
  if (home && isInsideOrEqual(key, `${home}/.pnpm-store`)) return `用户级 CAS（~/.pnpm-store）`;
  return null;
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** `du -sh` 体积（拿不到就 null，不抛错；只用于 warn 的补充信息） */
function diskUsage(target) {
  try {
    const out = spawnSync('du', ['-sh', target], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    if (out.status === 0) {
      const v = String(out.stdout || '').trim().split(/\s+/)[0];
      if (v) return v;
    }
  } catch {
    /* 忽略 */
  }
  return null;
}

/** 清掉标量尾部的注释与包裹引号（只处理单行标量，pnpm 的这几个键都是单行） */
function cleanScalar(raw) {
  let s = String(raw ?? '');
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      s = s.slice(0, i);
      break;
    }
  }
  s = s.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  return s || null;
}

/** 逐行取 YAML 顶层的 `key: value`（不引 js-yaml：这里只认 3 个标量键） */
function yamlScalar(text, key) {
  if (!text) return null;
  const re = new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`);
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue; // 整行注释
    const m = line.match(re);
    if (m) return cleanScalar(m[1]);
  }
  return null;
}

/** 逐行取 `.npmrc` 的 `key=value`（只对这三种 key 有意义） */
function iniScalar(text, key) {
  if (!text) return null;
  const re = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`);
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*[;#]/.test(line)) continue;
    const m = line.match(re);
    if (m) return cleanScalar(m[1]);
  }
  return null;
}

/** 中英混排的显示宽度（CJK 记 2），仅用于把表格对齐 */
function dispWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    const c = ch.codePointAt(0);
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      c === 0x2329 ||
      c === 0x232a ||
      (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x20000 && c <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

function padRight(text, width) {
  const s = String(text ?? '');
  return s + ' '.repeat(Math.max(0, width - dispWidth(s)));
}

/* ────────────────────────────── worktree 发现与配置读取 ────────────────────────────── */

/** 解析 `git worktree list --porcelain`（失败则把 root 当唯一 worktree） */
function discoverWorktrees(root) {
  let raw = null;
  try {
    raw = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
  } catch {
    raw = null;
  }
  if (!raw) {
    return [{ dir: toPosix(root), branch: '(unknown)', head: null, fromGit: false }];
  }
  const list = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { dir: toPosix(line.slice('worktree '.length).trim()), branch: null, head: null, fromGit: true };
      list.push(cur);
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line.startsWith('detached')) {
      cur.branch = '(detached)';
    }
  }
  return list.filter((item) => item.dir);
}

/**
 * 读一个 worktree 的两份配置。
 * pnpm 12 实测：`.npmrc` 的 pnpm 专有键**不被读取**，唯一权威是 pnpm-workspace.yaml；
 * `.npmrc` 里留同名短横线键只是退路 —— 两边不一致时会误导人（→ ENV-CONFIG-DOUBLE）。
 */
function readWorktreeConfig(dir) {
  const yamlPath = path.join(dir, 'pnpm-workspace.yaml');
  const npmrcPath = path.join(dir, '.npmrc');
  const yamlText = readIfExists(yamlPath);
  const npmrcText = readIfExists(npmrcPath);
  return {
    yamlPath: yamlText === null ? null : yamlPath,
    npmrcPath: npmrcText === null ? null : npmrcPath,
    yaml: {
      virtualStoreDir: yamlScalar(yamlText, 'virtualStoreDir'),
      nodeLinker: yamlScalar(yamlText, 'nodeLinker'),
      virtualStoreDirMaxLength: yamlScalar(yamlText, 'virtualStoreDirMaxLength'),
    },
    npmrc: {
      virtualStoreDir: iniScalar(npmrcText, 'virtual-store-dir'),
      nodeLinker: iniScalar(npmrcText, 'node-linker'),
      virtualStoreDirMaxLength: iniScalar(npmrcText, 'virtual-store-dir-max-length'),
    },
  };
}

/** store 的绝对路径：配置值（相对则相对该 worktree 解析）；未配置则 pnpm 默认 node_modules/.pnpm */
function resolveStorePath(dir, configured) {
  if (configured) {
    const abs = path.isAbsolute(configured) ? configured : path.resolve(dir, configured);
    return toPosix(abs);
  }
  return toPosix(path.join(dir, 'node_modules', '.pnpm'));
}

/* ────────────────────────────── 规则：符号链接 ────────────────────────────── */

/**
 * 扫 node_modules 下的符号链接，返回目标不存在的那些。
 * 预算 2000 条、深度 3、跳过 .pnpm 内部（那是 store 的镜像，链接由 store 自己维护）。
 */
function scanBrokenLinks(wtDir) {
  const rootDir = path.join(wtDir, 'node_modules');
  const result = { scanned: 0, links: 0, broken: [], truncated: false, skipped: false };
  if (!isDir(rootDir)) {
    result.skipped = true;
    return result;
  }
  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (result.scanned >= LINK_SCAN_BUDGET) {
        result.truncated = true;
        return result;
      }
      const full = path.join(dir, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      result.scanned += 1;
      if (stat.isSymbolicLink()) {
        result.links += 1;
        let target = null;
        try {
          target = fs.readlinkSync(full);
        } catch {
          target = null;
        }
        const abs = target === null ? null : path.resolve(dir, target);
        const exists = abs === null ? false : fs.existsSync(abs);
        if (!exists) {
          result.broken.push({
            link: toPosix(full),
            target: target === null ? '<unreadable>' : toPosix(abs),
            rel: path.relative(wtDir, full).replace(/\\/g, '/'),
          });
        }
        // 符号链接不往下走（避免穿过 store）
        continue;
      }
      if (entry.isDirectory() && depth + 1 < LINK_SCAN_DEPTH) {
        if (LINK_SCAN_SKIP.has(entry.name)) continue;
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return result;
}

/* ────────────────────────────── 规则：共享的可变目录 ────────────────────────────── */

/** $TMP/jingluo-build：构建脚本的数据通道（env.json / sign.json / run.json） */
function checkBuildChannelTmp() {
  const dir = path.join(os.tmpdir(), 'jingluo-build');
  if (!isDir(dir)) {
    return { applies: false, dir: toPosix(dir), message: '不存在（没有并发构建在跑）' };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const topLevelHandoffs = entries
    .filter((e) => e.isFile() && /^(env|compile|sign|package|run)\.json$/i.test(e.name))
    .map((e) => e.name);
  const subdirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  // 隔离形态：handoff JSON 全在子目录里（子目录名按 worktree / worktree 哈希命名）
  const isolated = topLevelHandoffs.length === 0 && subdirs.length > 0;
  return {
    applies: true,
    dir: toPosix(dir),
    isolated,
    topLevelHandoffs,
    subdirs,
    size: diskUsage(dir),
    message: isolated
      ? `已按 worktree 分子目录（子目录 ${subdirs.length} 个，顶层无 handoff JSON）`
      : `顶层直接躺着 ${topLevelHandoffs.join(' / ')}：多任务写同一份 → 数据竞争（last-writer-wins）`,
  };
}

/** Metro 默认缓存目录：跨 worktree 共享 $TMP/metro-cache */
function checkMetroCache(worktrees) {
  const dir = path.join(os.tmpdir(), 'metro-cache');
  if (!isDir(dir)) {
    return { applies: false, dir: toPosix(dir), message: '不存在（没有 Metro 在跑）' };
  }
  // 是否有某个 worktree 的 metro 配置声明了 per-worktree 缓存位置
  const isolating = [];
  for (const wt of worktrees) {
    const candidates = [
      path.join(wt.dir, 'metro.config.js'),
      path.join(wt.dir, 'metro.config.cjs'),
      path.join(wt.dir, 'metro.config.mjs'),
      path.join(wt.dir, 'apps', 'mobile', 'metro.config.js'),
    ];
    for (const file of candidates) {
      const text = readIfExists(file);
      if (!text) continue;
      const declares =
        /cacheStores\s*:/.test(text) || /cacheDirectory\s*:/.test(text) || /cacheRoot\s*:/.test(text);
      if (declares) isolating.push(toPosix(file));
    }
  }
  const isolated = isolating.length > 0;
  return {
    applies: true,
    dir: toPosix(dir),
    isolated,
    isolatingConfigs: isolating,
    size: diskUsage(dir),
    message: isolated
      ? `存在声明缓存位置的 metro 配置：${isolating.join(', ')}`
      : '所有 metro 配置都沿用默认值（$TMP/metro-cache），多个 worktree 的 dev server 共用同一份缓存键空间',
  };
}

/** 全局 CAS 与「像 store 但没人引用」的目录 */
function discoverStoreLikeDirs(worktrees) {
  const declared = new Map(); // key -> {path, owners:[]}
  for (const wt of worktrees) {
    if (!wt.store) continue;
    const key = pathKey(wt.store);
    if (!declared.has(key)) declared.set(key, { path: wt.store, owners: [] });
    declared.get(key).owners.push(path.basename(wt.dir) || wt.dir);
  }

  // 候选：已声明 store 的父目录里的兄弟目录（初筛），加上用户级 CAS 与其父目录
  const candidateDirs = new Set();
  for (const { path: storePath } of declared.values()) {
    const parent = path.dirname(storePath);
    if (parent && parent !== storePath) candidateDirs.add(parent);
    candidateDirs.add(storePath);
  }
  candidateDirs.add(toPosix(path.join(os.homedir(), '.pnpm-store')));
  // 盘符扫描只在 Windows 上有意义：Linux 上 path.parse('/x').root === '/'，
  // 把整个根文件系统当候选目录去 readdir 既慢又没意义（CI 是 ubuntu-latest）。
  if (process.platform === 'win32') {
    for (const wt of worktrees) {
      const drive = path.parse(wt.dir).root;
      if (drive) candidateDirs.add(toPosix(drive));
    }
  }

  /** store 布局：目录里至少有 5 个 `name@version` 或 `@scope+name@version` 子目录，且各自有 node_modules */
  function looksLikeStore(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    const versioned = entries
      .filter((e) => e.isDirectory() && /^(@[^+/]+\+)?[a-z0-9._-]+@\d/i.test(e.name))
      .slice(0, 60);
    if (versioned.length < 5) return null;
    let withModules = 0;
    for (const entry of versioned) {
      if (isDir(path.join(dir, entry.name, 'node_modules'))) withModules += 1;
    }
    if (withModules < 5) return null;
    return { entries: entries.length, versioned: versioned.length, withModules };
  }

  const storeLike = [];
  const seen = new Set();
  for (const dir of candidateDirs) {
    if (!isDir(dir)) continue;
    const key = pathKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    const shape = looksLikeStore(dir);
    if (!shape) continue;
    // 扫一层子目录：<parent>/<child> 也可能是 store（例如 D:/pn/vstore）
    storeLike.push({ path: dir, ...shape });
    let children = [];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      children = [];
    }
    for (const child of children.slice(0, 60)) {
      const childPath = toPosix(path.join(dir, child.name));
      const childKey = pathKey(childPath);
      if (seen.has(childKey)) continue;
      const childShape = looksLikeStore(childPath);
      if (!childShape) continue;
      seen.add(childKey);
      storeLike.push({ path: childPath, ...childShape });
    }
  }
  return { declared, storeLike };
}

/* ────────────────────────────── 主流程 ────────────────────────────── */

function parseArgs(argv) {
  const opts = { json: false, report: false, help: false, root: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--report') opts.report = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--root') {
      opts.root = argv[i + 1] && !argv[i + 1].startsWith('--') ? (i += 1, argv[i]) : null;
    } else if (arg.startsWith('--root=')) opts.root = arg.slice('--root='.length);
  }
  return opts;
}

function collect(opts) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const worktrees = discoverWorktrees(root).map((wt) => {
    const config = readWorktreeConfig(wt.dir);
    return {
      ...wt,
      config,
      store: resolveStorePath(wt.dir, config.yaml.virtualStoreDir),
      hasNodeModules: isDir(path.join(wt.dir, 'node_modules')),
      protected: false,
    };
  });

  const results = [];
  const add = (rule, level, status, subject, message, details = {}) => {
    results.push({ rule, level, status, subject: toPosix(subject || ''), message, ...details });
  };

  const storeOwners = worktrees.filter((wt) => wt.store);

  // ── 全局 CAS 放行清单（先算出来，后面所有规则都要跳过它们）───────────────
  const sharedSafe = [];
  for (const wt of worktrees) {
    const reason = globalCasReason(wt.store);
    if (reason) {
      sharedSafe.push({ path: wt.store, owner: path.basename(wt.dir), reason });
      wt.sharedSafe = true;
    }
  }

  // ── 1a/1b. store 互相嵌套（祖先）与撞车（完全相同）───────────────────────
  // 长期约束：「新建研发工作区时自动分配独立且互不嵌套的可变资源目录」。
  // 所以「完全相同」不是嵌套，而是一条独立的 fail 规则（ENV-WORKTREE-STORE-COLLISION）：
  // 两个 worktree 用同一个 store 时，任一侧 install 都会清理/重建对方的链接。
  let nestedHits = 0;
  let collisionHits = 0;
  for (let i = 0; i < storeOwners.length; i += 1) {
    for (let j = i + 1; j < storeOwners.length; j += 1) {
      const a = storeOwners[i];
      const b = storeOwners[j];
      const aCas = globalCasReason(a.store);
      const bCas = globalCasReason(b.store);
      // 双方都指向全局 CAS（例如都设 D:\.pnpm-store\v11）→ 有文件锁，允许共享
      if (aCas && bCas) continue;

      if (pathKey(a.store) === pathKey(b.store)) {
        if (aCas || bCas) continue;
        collisionHits += 1;
        add(
          'ENV-WORKTREE-STORE-COLLISION',
          'fail',
          'fail',
          `${a.dir} = ${b.dir}`,
          `两个 worktree 的 virtualStoreDir 完全相同（${a.store}）：任一侧 install 都会重建/清理对方的链接`,
          { store: a.store, a: a.dir, b: b.dir },
        );
        continue;
      }

      const aAncB = isAncestorDir(a.store, b.store);
      const bAncA = isAncestorDir(b.store, a.store);
      if (!aAncB && !bAncA) continue;
      nestedHits += 1;
      const [outer, inner] = aAncB ? [a, b] : [b, a];
      add(
        'ENV-STORE-NESTED',
        'fail',
        'fail',
        `${outer.dir} ⊃ ${inner.dir}`,
        `${path.basename(outer.dir)} 的 virtualStoreDir（${outer.store}）是 ${path.basename(inner.dir)} 的 ${inner.store} 的祖先：外侧一 install 就清理内侧 store（实例：jingluo-ui 的 D:/pn 清掉 D:/pn/vstore）`,
        { outerStore: outer.store, innerStore: inner.store, outer: outer.dir, inner: inner.dir },
      );
    }
  }
  if (nestedHits === 0) {
    add('ENV-STORE-NESTED', 'fail', 'ok', 'all-worktrees', `已检查 ${storeOwners.length} 个 store，没有互相嵌套（按路径段比较）`);
  }
  if (collisionHits === 0) {
    add(
      'ENV-WORKTREE-STORE-COLLISION',
      'fail',
      'ok',
      'all-worktrees',
      `${storeOwners.length} 个 worktree 的 virtualStoreDir 两两不同`,
    );
  }

  // ── 2. ENV-STORE-INSIDE-OTHER-REPO：store 落在别的 worktree 目录树内 ─────
  let insideHits = 0;
  for (const owner of storeOwners) {
    if (globalCasReason(owner.store)) continue;
    for (const other of worktrees) {
      if (pathKey(other.dir) === pathKey(owner.dir)) continue;
      if (!isInsideOrEqual(owner.store, other.dir)) continue;
      insideHits += 1;
      add(
        'ENV-STORE-INSIDE-OTHER-REPO',
        'fail',
        'fail',
        owner.dir,
        `store（${owner.store}）落在另一个 worktree ${other.dir} 的目录树内：对方 clean / 重装 / rm -rf 会连带删除`,
        { store: owner.store, otherRepo: other.dir },
      );
    }
  }
  if (insideHits === 0) add('ENV-STORE-INSIDE-OTHER-REPO', 'fail', 'ok', 'all-worktrees', '没有 store 落在他人目录树内');

  // ── 2b. ENV-STORE-ABS-PATH：virtualStoreDir 必须是「本 worktree 内的相对路径」────
  // 这是 a95d8dd（虚拟 store 改用仓库内相对路径）的**回归防护**：防止有人改回绝对路径、
  // 或把 store 指到别人的目录里。判据与分级见文件头「ENV-STORE-ABS-PATH 的回归防护语义」。
  let absSelfHits = 0;
  let absForeignHits = 0;
  for (const wt of worktrees) {
    const configured = wt.config.yaml.virtualStoreDir;
    if (!configured) continue; // 未配置 = pnpm 默认 node_modules/.pnpm（相对，天然 per-worktree）
    const absolute = isAbsoluteAnyStyle(configured);
    const escapes = !absolute && !isInsideOrEqual(wt.store, wt.dir);
    if (!absolute && !escapes) continue;

    const isSelf = pathKey(wt.dir) === pathKey(root);
    const head = absolute
      ? `pnpm-workspace.yaml 的 virtualStoreDir = "${configured}" 是【绝对路径】`
      : `pnpm-workspace.yaml 的 virtualStoreDir = "${configured}" 解析到自己 worktree 之外（${wt.store}）`;
    const consequence =
      '：该文件由 git 跟踪、所有 worktree 共享同一份内容，绝对路径会被所有 worktree 共享 —— ' +
      '改一处污染全部（实例：把 jingluo-env 的 D:/pn-stores/wt-env 值提交进 main 后，主树的 store 也被改成了别人的路径，' +
      '与自己实物的 store 对不上）。应使用 .pnpm-store 这类仓库内相对路径，让每个 worktree 在自己的工作区根下解析出独立目录。';

    if (isSelf) {
      absSelfHits += 1;
      add('ENV-STORE-ABS-PATH', 'fail', 'fail', wt.dir, head + consequence, {
        worktree: wt.dir,
        configured,
        resolvedStore: wt.store,
        absolute,
        fix: REPAIR['ENV-STORE-ABS-PATH'],
      });
    } else {
      // 其它 worktree 的取值本仓库改不了（那是别人的工作区），只告警不阻断。
      absForeignHits += 1;
      add(
        'ENV-STORE-ABS-PATH',
        'fail',
        'warn',
        wt.dir,
        `（非当前 worktree，仅告警，本仓库不能改它）${head}`,
        { worktree: wt.dir, configured, resolvedStore: wt.store, absolute, foreign: true },
      );
    }
  }
  if (absSelfHits === 0) {
    add(
      'ENV-STORE-ABS-PATH',
      'fail',
      'ok',
      root,
      `当前 worktree 的 virtualStoreDir 是仓库内相对路径${absForeignHits ? `（同机另有 ${absForeignHits} 个 worktree 仍用绝对路径，已按 warn 列出）` : ''}`,
    );
  }

  // ── 3. ENV-BROKEN-LINK：node_modules 下链接目标不存在 ───────────────────
  const linkScan = [];
  for (const wt of worktrees) {
    if (!wt.hasNodeModules) {
      linkScan.push({ worktree: wt.dir, skipped: true });
      continue;
    }
    const scan = scanBrokenLinks(wt.dir);
    linkScan.push({ worktree: wt.dir, ...scan });
    if (scan.skipped) continue;
    const truncatedNote = scan.truncated ? `（扫描已达上限 ${LINK_SCAN_BUDGET} 条，结果可能不完整）` : '';
    if (scan.broken.length === 0) {
      add(
        'ENV-BROKEN-LINK',
        'fail',
        'ok',
        wt.dir,
        `${scan.links} 条链接、${scan.scanned} 个条目，目标全部存在${truncatedNote}`,
        { scanned: scan.scanned, links: scan.links, truncated: scan.truncated },
      );
    } else {
      for (const item of scan.broken.slice(0, 10)) {
        add('ENV-BROKEN-LINK', 'fail', 'fail', item.rel, `链接目标不存在：${item.target}`, {
          worktree: wt.dir,
          link: item.link,
          target: item.target,
          total: scan.broken.length,
        });
      }
      if (scan.broken.length > 10) {
        add('ENV-BROKEN-LINK', 'fail', 'fail', wt.dir, `另有 ${scan.broken.length - 10} 条断链（略）`, {
          worktree: wt.dir,
          total: scan.broken.length,
        });
      }
    }
  }

  // ── 4. ENV-CONFIG-DOUBLE：.npmrc 与 pnpm-workspace.yaml 不一致 ──────────
  const KEY_LABEL = {
    virtualStoreDir: 'virtualStoreDir / virtual-store-dir',
    nodeLinker: 'nodeLinker / node-linker',
    virtualStoreDirMaxLength: 'virtualStoreDirMaxLength / virtual-store-dir-max-length',
  };
  let doubleHits = 0;
  for (const wt of worktrees) {
    const { yaml, npmrc, yamlPath, npmrcPath } = wt.config;
    if (!yamlPath || !npmrcPath) continue;
    for (const key of Object.keys(KEY_LABEL)) {
      const y = yaml[key];
      const n = npmrc[key];
      if (y === null || n === null) continue;
      const yNorm = key === 'virtualStoreDir' ? pathKey(resolveStorePath(wt.dir, y)) : String(y).trim().toLowerCase();
      const nNorm = key === 'virtualStoreDir' ? pathKey(resolveStorePath(wt.dir, n)) : String(n).trim().toLowerCase();
      if (yNorm === nNorm) continue;
      doubleHits += 1;
      add(
        'ENV-CONFIG-DOUBLE',
        'warn',
        'warn',
        wt.dir,
        `${KEY_LABEL[key]} 两处取值不一致：pnpm-workspace.yaml=${y} vs .npmrc=${n}（pnpm 12 只读 yaml，.npmrc 是误导性死值）`,
        { worktree: wt.dir, key, workspaceYaml: y, npmrc: n, yamlPath: toPosix(yamlPath), npmrcPath: toPosix(npmrcPath) },
      );
    }
  }
  if (doubleHits === 0) add('ENV-CONFIG-DOUBLE', 'warn', 'ok', 'all-worktrees', '.npmrc 与 pnpm-workspace.yaml 的 pnpm 键取值一致（或有缺失，无法比较）');

  // ── 5. ENV-SHARED-MUTABLE-TMP：$TMP/jingluo-build 未隔离 ────────────────
  if (ruleSkipsHere('ENV-SHARED-MUTABLE-TMP')) {
    add('ENV-SHARED-MUTABLE-TMP', 'warn', 'skip', toPosix(os.tmpdir()), skipMessage('ENV-SHARED-MUTABLE-TMP'));
  } else {
    const tmp = checkBuildChannelTmp();
    if (!tmp.applies) add('ENV-SHARED-MUTABLE-TMP', 'warn', 'ok', tmp.dir, tmp.message);
    else if (tmp.isolated) add('ENV-SHARED-MUTABLE-TMP', 'warn', 'ok', tmp.dir, tmp.message, tmp);
    else add('ENV-SHARED-MUTABLE-TMP', 'warn', 'warn', tmp.dir, tmp.message, tmp);
  }

  // ── 6. ENV-SHARED-METRO-CACHE：Metro 默认缓存无 per-worktree 隔离 ───────
  if (ruleSkipsHere('ENV-SHARED-METRO-CACHE')) {
    add('ENV-SHARED-METRO-CACHE', 'warn', 'skip', toPosix(os.tmpdir()), skipMessage('ENV-SHARED-METRO-CACHE'));
  } else {
    const metro = checkMetroCache(worktrees);
    if (!metro.applies) add('ENV-SHARED-METRO-CACHE', 'warn', 'ok', metro.dir, metro.message);
    else if (metro.isolated) add('ENV-SHARED-METRO-CACHE', 'warn', 'ok', metro.dir, metro.message, metro);
    else
      add(
        'ENV-SHARED-METRO-CACHE',
        'warn',
        'warn',
        metro.dir,
        `${metro.message}${metro.size ? `（当前体积 ${metro.size}）` : ''}`,
        metro,
      );
  }

  // ── 7. ENV-DEAD-STORE：像 store 却没被任何配置引用 ──────────────────────
  const { declared, storeLike } = discoverStoreLikeDirs(worktrees);
  let deadHits = 0;
  for (const candidate of storeLike) {
    const cas = globalCasReason(candidate.path);
    if (cas) {
      if (!sharedSafe.some((item) => pathKey(item.path) === pathKey(candidate.path))) {
        sharedSafe.push({ path: candidate.path, owner: '（未被引用）', reason: cas });
      }
      continue;
    }
    if (declared.has(pathKey(candidate.path))) continue;
    // 是某个已声明 store 的祖先 → 那是「外层目录」，另有 ENV-STORE-NESTED 管
    if ([...declared.keys()].some((key) => isAncestorDir(candidate.path, key))) continue;
    deadHits += 1;
    add(
      'ENV-DEAD-STORE',
      'warn',
      'warn',
      candidate.path,
      `像 pnpm store（${candidate.versioned} 个 name@version 目录、${candidate.withModules} 个带 node_modules），但没有任何 pnpm-workspace.yaml 的 virtualStoreDir 指向它${diskUsage(candidate.path) ? `；体积 ${diskUsage(candidate.path)}` : ''}`,
      { ...candidate, size: diskUsage(candidate.path) },
    );
  }
  if (deadHits === 0) {
    add(
      'ENV-DEAD-STORE',
      'warn',
      'ok',
      'all-worktrees',
      `已检查 ${storeLike.length} 个 store 形态目录，全部被引用或属于全局 CAS`,
    );
  }

  const fails = results.filter((item) => item.status === 'fail');
  const warns = results.filter((item) => item.status === 'warn');
  const skips = results.filter((item) => item.status === 'skip');
  const status = fails.length > 0 ? 'fail' : warns.length > 0 ? 'warn' : 'clean';

  return {
    ok: fails.length === 0,
    status,
    root: toPosix(root),
    platform: process.platform,
    skippedRules: [...new Set(skips.map((item) => item.rule))],
    storePolicy: {
      virtualStoreDir: worktrees.find((wt) => pathKey(wt.dir) === pathKey(root))?.config.yaml.virtualStoreDir ?? null,
      absoluteSelf: results.filter((item) => item.rule === 'ENV-STORE-ABS-PATH' && item.status === 'fail').length,
      absoluteForeign: results.filter((item) => item.rule === 'ENV-STORE-ABS-PATH' && item.foreign).length,
    },
    generatedAt: new Date().toISOString(),
    tmpDir: toPosix(os.tmpdir()),
    worktrees: worktrees.map((wt) => ({
      dir: wt.dir,
      branch: wt.branch,
      head: wt.head,
      hasNodeModules: wt.hasNodeModules,
      virtualStoreDir: wt.config.yaml.virtualStoreDir,
      nodeLinker: wt.config.yaml.nodeLinker,
      virtualStoreDirMaxLength: wt.config.yaml.virtualStoreDirMaxLength,
      store: wt.store,
      npmrcVirtualStoreDir: wt.config.npmrc.virtualStoreDir,
      yamlPath: wt.config.yamlPath ? toPosix(wt.config.yamlPath) : null,
    })),
    sharedSafe,
    // store 形态目录的全量清单（含被引用 / 全局 CAS / 孤儿），供排查「为什么没报 DEAD-STORE」
    storeLike: storeLike.map((item) => ({
      path: item.path,
      referenced: declared.has(pathKey(item.path)),
      globalCas: Boolean(globalCasReason(item.path)),
      ancestorOfDeclared: [...declared.keys()].some((key) => isAncestorDir(item.path, key)),
      versioned: item.versioned,
      withModules: item.withModules,
    })),
    linkScan,
    results,
    fails: fails.map((item) => ({ rule: item.rule, subject: item.subject, message: item.message })),
    warns: warns.map((item) => ({ rule: item.rule, subject: item.subject, message: item.message })),
    counts: {
      fail: fails.length,
      warn: warns.length,
      skip: skips.length,
      ok: results.filter((r) => r.status === 'ok').length,
    },
  };
}

function printReport(report) {
  const lines = [];
  lines.push('== check-env-conflicts：环境冲突静态检测（只读，不装包）==');
  lines.push(`  workspace 根：${report.root}`);
  lines.push(`  平台：${report.platform}`);
  lines.push(`  $TMP：${report.tmpDir}`);
  if (report.skippedRules.length) {
    lines.push(`  本平台自动 skip 的规则：${report.skippedRules.join(' / ')}（Windows 专属，不在非 win32 上误报）`);
  }
  lines.push('');
  lines.push('  发现的 worktree：');
  for (const wt of report.worktrees) {
    const store = wt.store;
    const cas = report.sharedSafe.some((item) => pathKey(item.path) === pathKey(store));
    lines.push(
      `    ${padRight(wt.dir, 28)} ${padRight(wt.branch || '-', 28)} store=${store}${cas ? '  [全局CAS·共享安全]' : ''}` +
        `${wt.hasNodeModules ? '' : '  (无 node_modules)'}`,
    );
  }
  if (report.sharedSafe.length) {
    lines.push('');
    lines.push('  允许共享（文件锁保护，不告警）：');
    for (const item of report.sharedSafe) lines.push(`    ✓ ${item.path}  —— ${item.reason}`);
  }
  lines.push('');
  const header = ['级别', '规则', '对象', '详情'];
  const rows = report.results.map((item) => [
    item.status === 'fail' ? 'FAIL' : item.status === 'warn' ? 'WARN' : item.status === 'skip' ? 'SKIP' : 'ok',
    item.rule,
    item.subject,
    item.message,
  ]);
  const widths = header.map((h, i) => Math.max(dispWidth(h), ...rows.map((row) => dispWidth(row[i]))) + 2);
  lines.push('  ' + header.map((h, i) => padRight(h, widths[i])).join(''));
  lines.push('  ' + widths.map((w) => '-'.repeat(w - 1) + ' ').join(''));
  for (const row of rows) lines.push('  ' + row.map((cell, i) => padRight(cell, widths[i])).join(''));
  lines.push('');
  lines.push(
    `  结论：${report.status.toUpperCase()}  fail=${report.counts.fail} warn=${report.counts.warn} skip=${report.counts.skip ?? 0} ok=${report.counts.ok}`,
  );
  if (report.status === 'fail') {
    lines.push('  ↓ 必须先解决这些 fail（它们会让 node_modules 链接在别人 install 时静默失效）：');
    for (const item of report.fails) lines.push(`    ✗ [${item.rule}] ${item.message}`);
    // 自动阻断必须带可执行修复命令：每条 fail 规则只打印一次，避免刷屏。
    const repaired = new Set();
    for (const item of report.fails) {
      if (repaired.has(item.rule)) continue;
      repaired.add(item.rule);
      const cmds = REPAIR[item.rule];
      lines.push(`  ↳ [${item.rule}] 修复命令（照着执行即可）：`);
      if (!cmds) lines.push('      （缺修复命令：新增 fail 级规则时必须在 REPAIR 里补一条）');
      else for (const cmd of cmds) lines.push(`      ${cmd}`);
    }
  }
  if (report.status === 'warn') {
    lines.push('  ↓ 这些是 warn（不阻断，但会让人误判）：');
    for (const item of report.warns) lines.push(`    ! [${item.rule}] ${item.message}`);
  }
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        'check-env-conflicts.mjs —— 环境冲突静态检测（只读）',
        '  node scripts/check-env-conflicts.mjs [--json] [--report] [--root <path>]',
        '  --json    只输出 JSON（供 env-init 等脚本 spawn 解析）',
        '  --report  只改退出码：有 fail 也退 0（用于「先记录不阻断」的阶段）',
        '  --root    指定 workspace 根（默认是本脚本所在的仓库根）',
        '',
        `  规则：${Object.keys(RULES).join(' / ')}`,
        `  本平台（${process.platform}）自动 skip：${Object.keys(RULE_PLATFORMS).filter((rule) => ruleSkipsHere(rule)).join(' / ') || '（无）'}`,
        '  接线：package.json 的 preinstall（pnpm install 前自动跑，fail 即阻断安装）、',
        '        scripts/worktree-init.mjs --apply（写盘后复查，未通过则非 0 退出）、',
        '        .github/workflows/ci.yml 的 checks job（每次 PR 都跑）。',
      ].join('\n') + '\n',
    );
    return 0;
  }

  const report = collect(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${printReport(report)}\n`);
  }

  if (report.status === 'fail' && !opts.report) return 1;
  return 0;
}

process.exitCode = main();
