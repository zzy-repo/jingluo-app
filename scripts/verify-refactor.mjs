#!/usr/bin/env node
/**
 * verify-refactor.mjs —— 17 卷 §11.2 `pnpm verify:refactor` 的唯一验证入口（W6-E）。
 *
 * 规范依据
 *   - 17-ci-release-gates.md §11.2「新增命令契约」：`pnpm verify:refactor` = 汇总当前 commit 全门禁证据，
 *     生成机器可读验收报告；必需证据缺失 exit 2，失败 exit 1，全通过 exit 0。
 *   - 17-ci-release-gates.md §11.3「最终验收判定（硬门槛）」：12 个 Gate 的顺序就是下面 GATES 的顺序
 *     （G-ARCH / G-BUILD / G-FUNC / G-DATA / G-BACKUP / G-RECOVERY / G-SEC / G-UX / G-PERF / G-COMPAT /
 *     G-EVOLUTION / G-RELEASE），另外单列 G-DR（原云端灾难恢复门禁）。
 *   - 17 §11.3 状态枚举：DEFERRED_SCOPE 只用于「本期明确延期的云端 B15/B18 与原 G-DR，仅记录、不计 PASS」，
 *     **不得扩用于其他用例** —— 本文件把这条写成代码：DEFERRED_ALLOWED 之外的 id 若声明 DEFERRED_SCOPE，
 *     脚本直接以自己的错误退出（exit 2），不允许人工绕过。
 *   - 18-deliverables-review.md §12.1 交付物清单 → `--only deliverables` 分组，校验清单里属于本 WP 的
 *     15 份文件存在、JSON 可解析、且带「生成时间 / 数据来源 / 证据等级」三件套。
 *
 * 硬规则（写在代码里，不是写在注释里）
 *   1. `SKIP(env)` 永远不算 PASS：它和 `NOT_RUN`/`BLOCKED` 一样让整体退出码变成 2（必需证据缺失）。
 *      用例自己用退出码 77 表示 SKIP(env)（tests/run-layer.mjs 的 SKIP_CODE），本脚本照抄这个口径。
 *      SKIP(env) 有三个来源，全部只写「缺什么」，不写 PASS：
 *        a) 用例自己退出 77；b) step.precheck（缺 adb / 缺 e2e 环境）；
 *        c) step.probe 探测不到输入文件（例如一个 APK 产物都没有 → 没有东西可检）。
 *   2. 任何 `FAIL` → 整体退出码 1。
 *   3. 没跑的东西绝不写成 PASS：命令不存在、脚本缺失、环境缺件一律落 `NOT_RUN` / `SKIP(env)`。
 *   4. `DEFERRED_SCOPE` 只允许出现在 B15 / B18 / G-DR；别处出现即脚本自身报错。
 *
 * 用法
 *   node scripts/verify-refactor.mjs                     # 按 12 门禁顺序跑全量
 *   node scripts/verify-refactor.mjs --only contracts    # 只跑某个分组
 *   node scripts/verify-refactor.mjs --only deliverables # 只校验 18 §12.1 交付物
 *   node scripts/verify-refactor.mjs --list              # 只打印分组/步骤表，不执行
 *
 * 分组（前六个是任务书要求的；其余是为了让每个门禁都能被单独选中而补的扩展组）
 *   contracts | migration | backup | recovery | compatibility | deliverables
 *   build | security | ux | perf | evolution | release | all
 *
 * 与 package.json 的关系（W7-8 起）
 *   §11.2 点名的命令名已写进 `package.json` → `scripts`：`verify:refactor` / `test:contracts` /
 *   `test:migration` / `test:backup` / `test:recovery` / `test:compatibility` / `test:perf`。每一条都指向
 *   仓库里**真实存在**的文件，或 `node tests/run-layer.mjs <层> --only <前缀>`（逐个前缀都实跑过、匹配数 ≥1）；
 *   没有一条是空壳命令。§11.2 里本仓库**还没有真实实现**的（`test:disaster-recovery` /
 *   `test:mobile:unit` / `test:mobile:e2e:*` / `build:mobile:*`）一律不写 —— 造一个跑不出证据的命令
 *   比缺命令更糟。
 *   门禁步骤本身仍只用 `node <path>` 直接调用（不经过 pnpm/npm）：这个脚本要在没有 pnpm 的环境里
 *   也能给出结论，pnpm script 只是同一批文件的人体工学别名。
 *
 * 退出码：0 全通过；1 有 FAIL；2 必需证据缺失（NOT_RUN/SKIP(env)/BLOCKED）或脚本自身错误。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NODE = process.execPath
const LOG_DIR = path.join(os.tmpdir(), `jingluo-verify-refactor-${process.pid}-${Date.now()}`)
/**
 * 18 §12.1 交付台账目录。默认按「本 worktree → 主仓库 → 05-工作仓库 → jingluo-rebuild」的固定层级解析；
 * 换机器/换目录布局时用 REFACTOR_DELIVERABLES_DIR 覆盖。台账区不进 git，所以路径只能这样给默认值。
 */
const DELIVERABLES_DIR =
  process.env.REFACTOR_DELIVERABLES_DIR ?? path.resolve(ROOT, '../../../02-交付台账/refactor-deliverables')

// ───────────────────────────────────────────────────────── 状态枚举（17 §11.3）
const S = {
  PASS: 'PASS',
  FAIL: 'FAIL',
  SKIP_ENV: 'SKIP(env)',
  NOT_RUN: 'NOT_RUN',
  BLOCKED: 'BLOCKED',
  DEFERRED: 'DEFERRED_SCOPE',
}

/** 17 §11.3：DEFERRED_SCOPE 仅允许这三个 id（B15 云备份 / B18 异地 / G-DR 灾难恢复）。 */
const DEFERRED_ALLOWED = new Set(['B15', 'B18', 'G-DR'])

/** 用例层的「环境缺件，不算失败」退出码（tests/run-layer.mjs: SKIP_CODE）。 */
const SKIP_CODE = 77

const GROUPS = [
  'contracts',
  'migration',
  'backup',
  'recovery',
  'compatibility',
  'deliverables',
  'build',
  'security',
  'ux',
  'perf',
  'evolution',
  'release',
]

// ───────────────────────────────────────────────────────── 门禁与步骤表
// 每一项都是「真实存在的文件 + 真实参数」；status 字段只在三种情况下预置：
//   NOT_RUN（本仓库还没有对应命令，如实记未跑）、SKIP_ENV（前置环境由外部决定，见 precheck）、
//   DEFERRED（B15/B18/G-DR）。
// 其余步骤不预置 status —— 必须真跑出来的退出码说了算。

/** `node tests/run-layer.mjs unit --only <substring>`：按文件名子串选中同一主题的既有用例。 */
const unit = (gate, groups, pattern, spec, timeoutMs = 900000) => ({
  gate,
  groups,
  id: `unit --only ${pattern}`,
  spec,
  args: ['tests/run-layer.mjs', 'unit', '--only', pattern],
  timeoutMs,
})

/** `node scripts/<x>.mjs` */
const chk = (gate, groups, script, spec, extraArgs = [], timeoutMs = 300000) => ({
  gate,
  groups,
  id: `node ${script}${extraArgs.length ? ' ' + extraArgs.join(' ') : ''}`,
  spec,
  args: [script, ...extraArgs],
  timeoutMs,
})

/**
 * G-SEC / G-BUILD：发布包不得 debuggable。
 * 判据脚本的用法是 `node scripts/check-apk-debuggable.mjs <apk> [更多.apk…]`，**必须给 APK 路径**；
 * 不给参数 = 用法错误 exit 2 = 结构上永不 PASS（修前就是这样：G-SEC 恒 NOT_RUN）。
 * 所以这一步先探测 Gradle 默认产物目录，把找到的 .apk 全部传进去；
 * 一个都没有 = **没有产物可检** = SKIP(env)（未取得证据、不计 PASS），而**不是** NOT_RUN
 * （NOT_RUN 的语义是「入口不存在 / 工具坏了」，会把「本机没出包」和「关卡坏了」混成一件事）。
 *
 * 注：这两个函数必须定义在 STEPS 之前 —— STEPS 是模块顶层的数组字面量，里面直接引用 probeApk。
 */
const APK_DIR = 'android/app/build/outputs/apk'
const findApkArtifacts = () => {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.apk')) {
        found.push(path.relative(ROOT, full).split(path.sep).join('/'))
      }
    }
  }
  walk(path.join(ROOT, APK_DIR))
  return found.sort()
}

/** probe：返回 { args } 交给脚本，或 { skip } 落 SKIP(env)。 */
const probeApk = () => {
  const apks = findApkArtifacts()
  if (apks.length === 0) {
    return {
      skip: `没有 APK 产物可检：${APK_DIR}/**/*.apk 一个都没有（本机未出包，check-apk-debuggable 无输入可判）；按 17 G-SEC 的 fail-closed 口径这里不给 PASS`,
    }
  }
  return { args: apks }
}

/**
 * G-PERF：17 §11.2 `test:perf` 的实现是 `scripts/perf-bench.mjs`（W7-6 交付，分支 wp/w7-6@98262745，
 * 本 WP 只做接入、不实现）。兼容分支（两边的仓库状态都要能跑）：
 *   文件在 → `node scripts/perf-bench.mjs --json` 真跑，退出码按脚本自身语义走
 *            （0 通过 / 1 断言失败 / 2 判不出）；**非 0 绝不记 PASS**。
 *   文件不在（例如本 worktree 还没合入 wp/w7-6） → 保持 NOT_RUN，并写清是「入口未合入」而不是「本仓库没有」。
 * 存在性在**运行时**判一次，既不是「永远 NOT_RUN」，也不是「假装跑过」。
 */
const PERF_BENCH = 'scripts/perf-bench.mjs'
const perfBenchReady = fs.existsSync(path.join(ROOT, PERF_BENCH))

const STEPS = [
  // ── G-ARCH：17 §11.3「新架构违规 0、循环 0」 ──
  chk('G-ARCH', ['contracts'], 'scripts/check-architecture.mjs', '03-architecture §2.2 / 17 G-ARCH'),
  // W9-04 接入：03 §2.2 D01/D04/D07/D08 的模块边界（跨 feature 只走公开入口、依赖声明、环、
  // D08 文档契约五段落）。此前它只在 WORK-BRIEF 的手工清单里 —— 没接进门禁就等于「跑不跑都不影响结论」。
  chk('G-ARCH', ['contracts'], 'scripts/check-module-boundaries.mjs', '03 §2.2 D01/D04/D07/D08 模块边界与文档契约 / 17 G-ARCH'),
  chk('G-ARCH', ['contracts'], 'scripts/check-duplicate-impl.mjs', '17 G-ARCH（重复实现 = 架构违规）'),
  chk('G-ARCH', ['contracts'], 'scripts/check-test-layout.mjs', '17 G-ARCH（用例落位不得绕过层级）'),
  chk('G-ARCH', ['contracts'], 'scripts/check-test-duplication.mjs', '17 G-ARCH（用例重复实现）'),

  // ── G-BUILD：可安装、可启动、来源可追踪、生产无测试接缝 ──
  chk('G-BUILD', ['build'], 'node_modules/typescript/bin/tsc', '17 G-BUILD（类型必须编译通过）', ['-p', 'tsconfig.json'], 600000),
  chk('G-BUILD', ['build'], 'node_modules/oxlint/bin/oxlint', '17 G-BUILD（lint 基线）', ['src', 'rspack.config.ts'], 300000),
  chk('G-BUILD', ['build'], 'scripts/build.mjs', '17 G-BUILD（真实生产构建，dist/ + build-info.json）', [], 600000),
  chk('G-BUILD', ['build'], 'scripts/check-bundle-syntax.mjs', '17 G-BUILD / E-1 产物语法下限'),
  chk('G-BUILD', ['build'], 'scripts/check-identity.mjs', '17 G-BUILD（应用身份/版本一致性）'),
  chk('G-BUILD', ['build'], 'scripts/check-i18n.mjs', '17 G-BUILD（i18n 编译期门禁）'),
  chk('G-BUILD', ['build'], 'scripts/check-icon-edges.mjs', '17 G-BUILD（应用图标白边）'),
  chk('G-BUILD', ['build'], 'scripts/check-guard-es5.mjs', '17 G-BUILD（守卫脚本 ES5 可达）'),
  chk('G-BUILD', ['build'], 'scripts/check-limits.mjs', '17 G-BUILD（运行期限额常量一致）'),

  // ── G-FUNC：11 域映射 + 旧基线无新增失败 ──
  {
    gate: 'G-FUNC',
    groups: ['contracts'],
    id: 'node tests/run-layer.mjs unit',
    spec: '17 G-FUNC / §11.2 test:contracts（unit 层全量 = 合同与用例基线）',
    args: ['tests/run-layer.mjs', 'unit'],
    timeoutMs: 1200000,
  },
  {
    gate: 'G-FUNC',
    groups: ['contracts'],
    id: 'node tests/run-layer.mjs regression',
    spec: '17 G-FUNC（旧基线无新增失败）',
    args: ['tests/run-layer.mjs', 'regression'],
    timeoutMs: 900000,
  },

  // ── G-DATA：迁移对账 / journal / 原地升级 ──
  unit('G-DATA', ['migration'], 'w5-boot-migration', '08 §5.2 启动状态区分（F15 四态）'),
  unit('G-DATA', ['migration'], 'p3b-f15-launch', '08 §5.2 / 10 §5.8 启动闸门判定表'),
  unit('G-DATA', ['migration'], 'p3b-journal', '08 §5.2 journal 五步顺序'),
  unit('G-DATA', ['migration'], 'p3b-upgrade-drill', '08 §5.2 原地升级演练'),
  unit('G-DATA', ['migration'], 'config-migration', '08 §5.2 配置迁移不变量'),
  unit('G-DATA', ['migration'], 't4-archive-chain', '08 §5.4 归档链路数据保持'),
  unit('G-DATA', ['migration'], 'archive-fixture-roundtrip', '08 §5.4 合成样本往返对账'),

  // ── G-BACKUP：DS01–DS10 本地适用不变量、快照/恢复清单、保留与密钥策略 ──
  unit('G-BACKUP', ['backup'], 'dp1-snapshot', '09 §5.3 / §5.5 快照 manifest 与对账'),
  unit('G-BACKUP', ['backup'], 'dp2-', '09 §5.3 守卫后端 / IDB 适配 / 接线'),
  unit('G-BACKUP', ['backup'], 'dp6-', '09 §5.3 B07 守卫必须存在 / 保留淘汰'),
  unit('G-BACKUP', ['backup'], 'p3g-', '09 §5.5 加密归档（PBKDF2 + AES-256-GCM 二级信封）'),
  unit('G-BACKUP', ['backup'], 'p3h-', '09 §5.5 归档导入矩阵 / 旧形态兼容'),
  unit('G-BACKUP', ['backup'], 'import-', '09 §5.5 破坏性导入的前置拒绝与限额'),
  unit('G-BACKUP', ['backup'], 'domain05-', '09 §5.5 域 5 归档用例（导出/导入）'),
  {
    gate: 'G-BACKUP',
    groups: ['backup'],
    id: 'B15',
    caseId: 'B15',
    spec: '09 §5.6 云备份：17 §11.3 明确延期（DEFERRED_SCOPE），不计 PASS',
    deferred: true,
    deferredReason:
      '本期不做云端备份：任意自动异地/云存储被 06/07 卷与 ADR-011 禁止（"不得新增自动异地存储"）；未来接入点见 deferred-scope.md',
  },
  {
    gate: 'G-BACKUP',
    groups: ['backup'],
    id: 'B18',
    caseId: 'B18',
    spec: '09 §5.6 异地副本：17 §11.3 明确延期（DEFERRED_SCOPE），不计 PASS',
    deferred: true,
    deferredReason: '本期不做异地副本：同上，禁止未经批准的新增异地存储；未来接入点见 deferred-scope.md',
  },

  // ── G-RECOVERY：本地损坏恢复、操作前固定快照、主动归档恢复 ──
  unit('G-RECOVERY', ['recovery'], 'p3f-', '10 §5.8 恢复链路：预览→守卫→manifest 读回→暂存→原子提交 / 安全模式'),
  unit('G-RECOVERY', ['recovery'], 'first-run-backup-restore-table', '10 §5.8 恢复链路端到端（含失败关闭）'),
  unit('G-RECOVERY', ['recovery'], 'w5-snapshot-crypto', '10 §5.9 快照加密信封与密钥轮换'),
  {
    gate: 'G-DR',
    groups: ['recovery'],
    id: 'G-DR',
    caseId: 'G-DR',
    spec: '10 §5.7 灾难恢复（跨平台主动归档 + RPO/RTO）：17 §11.3「原 G-DR 云端门禁独立记录 DEFERRED_SCOPE，不计本期放行」',
    deferred: true,
    deferredReason:
      '云端/异地灾难恢复属延期范围；本地损坏与手动归档恢复由 G-RECOVERY 的实测用例覆盖，不用它冒充 G-DR',
  },

  // ── G-SEC：脱敏、凭证隔离、恶意输入、发行政策 ──
  chk('G-SEC', ['security'], 'scripts/check-redact.mjs', '10 §5.11 / 17 G-SEC（脱敏静态门禁）'),
  chk('G-SEC', ['security'], 'scripts/check-log-coverage.mjs', '17 G-SEC（诊断覆盖，不得漏记也不得记敏感值）'),
  chk('G-SEC', ['security'], 'scripts/check-hardcoded-ip.mjs', '17 G-SEC（硬编码地址）'),
  chk('G-SEC', ['security'], 'scripts/check-hardcoded-ports.mjs', '17 G-SEC（硬编码端口）'),
  chk('G-SEC', ['security'], 'scripts/check-keystore-config.mjs', '17 G-SEC（签名材料不落仓库）'),
  // 修前这条写成 chk('G-SEC', …, 'scripts/check-apk-debuggable.mjs', …)：不带 APK 路径 = 用法错误
  // exit 2 = 恒 NOT_RUN，结构上永不 PASS。现在改成「先 probe 产物，再把 .apk 全传给脚本」：
  // 有产物 → 真判（clean=0 PASS / debuggable=1 FAIL / 判不出=2 NOT_RUN）；
  // 无产物 → SKIP(env)「没有产物可检」，仍不计 PASS。
  {
    gate: 'G-SEC',
    groups: ['security'],
    id: 'node scripts/check-apk-debuggable.mjs <探测到的 .apk>',
    spec: `17 G-SEC / G-BUILD（发布包不得 debuggable；无 ${APK_DIR}/**/*.apk 时 SKIP(env)，不是 PASS）`,
    script: 'scripts/check-apk-debuggable.mjs',
    probe: probeApk,
    timeoutMs: 300000,
  },
  unit('G-SEC', ['security'], 'p3d-secure-store-contract', '10 §5.11 凭据隔离（SecureStore 合同）'),
  unit('G-SEC', ['security'], 'p3e-', '10 §5.11 脱敏合同 / sink 环形缓冲'),
  unit('G-SEC', ['security'], 'p3e2-', '10 §5.11 脱敏泄漏负向用例'),

  // ── G-UX：双端真机关键流程；无真机即 SKIP(env)，不得算 PASS ──
  {
    gate: 'G-UX',
    groups: ['ux'],
    id: 'node tests/run-layer.mjs e2e',
    spec: '17 G-UX（关键动作可达）/ 17 §11.2 test:mobile:unit+e2e 的本地可执行部分（tests/e2e）：缺 E2E_API_KEY 或 :5181 无服务 → SKIP(env)',
    args: ['tests/run-layer.mjs', 'e2e'],
    timeoutMs: 900000,
    // 修前没有 precheck：没起服务就 ERR_CONNECTION_REFUSED、缺 E2E_API_KEY 也被算成 FAIL。
    // 现在先判前置环境；放行之后断言红仍然照实记 FAIL（不许把真红吞成 SKIP(env)）。
    precheck: 'e2e-env',
  },
  {
    gate: 'G-UX',
    groups: ['ux'],
    id: 'node tests/run-layer.mjs device',
    spec: '17 G-UX（双端真机；本 Worktree 无连接设备 → SKIP(env)）',
    args: ['tests/run-layer.mjs', 'device'],
    timeoutMs: 900000,
    precheck: 'android-device',
  },

  // ── G-PERF：L0 数据面基准（scripts/perf-bench.mjs，W7-6）+ 真机性能证据（仍缺，如实 NOT_RUN）──
  // 为什么拆两步：这是两件不同的证据。
  //   ① L0 基准：文件在就真跑（--json），退出码按脚本语义映射；不在就 NOT_RUN「入口未合入」。
  //   ② 真机 UI 帧率 / IO / 低端机 PBKDF2：W7-6 明确没有用 L0 数字顶替真机项，本仓库也没有真机
  //      实测样本 —— 这条**永远** NOT_RUN。G-PERF 的门禁状态因此不会因为「L0 跑绿」变成 PASS
  //      （NOT_RUN 在 GATE_STATUS_PRIORITY 里高于 PASS）。
  perfBenchReady
    ? {
        gate: 'G-PERF',
        groups: ['perf'],
        id: `node ${PERF_BENCH} --json`,
        spec: '16 §10 / 17 §11.2 test:perf：L0 数据面基准（固定 benchmark fixture → JSON 对比报告）',
        args: [PERF_BENCH, '--json'],
        timeoutMs: 900000,
      }
    : {
        gate: 'G-PERF',
        groups: ['perf'],
        id: `node ${PERF_BENCH} --json（17 §11.2 test:perf）`,
        spec: '16 §10 / 17 §11.2 test:perf：L0 数据面基准（固定 benchmark fixture → JSON 对比报告）',
        notRunReason: `${PERF_BENCH} 不存在：W7-6 的实现（wp/w7-6@98262745）尚未合入本 worktree / integration-p3 基线，L0 基准本次没有执行（package.json 已按 §11.2 声明 test:perf，本 worktree 直接跑它会模块找不到）；这不是「本仓库没有实现」`,
      },
  {
    gate: 'G-PERF',
    groups: ['perf'],
    id: '真机性能证据（16 §10：UI 帧率 / IO / 低端机 PBKDF2）',
    spec: '16 §10 / 17 G-PERF：真实 release 设备原始指标与 P50/P95',
    notRunReason: `${
      perfBenchReady
        ? 'L0 数据面基准已实现并执行'
        : `${PERF_BENCH} 尚未在本 worktree 落地（W7-6 分支未合入），L0 数据面基准未执行`
    }；真机 UI 帧率 / IO / 低端机 PBKDF2 仍 NOT_RUN —— W7-6 没有把任何真机项用 L0 数字顶替，本仓库也没有真机实测样本，性能证据等级见 performance.json`,
  },

  // ── G-COMPAT：C01–C16、历史 fixture、最低/主流系统矩阵 ──
  chk('G-COMPAT', ['compatibility'], 'scripts/check-compat-baseline.mjs', '04-stack-compatibility / 17 G-COMPAT（兼容下限单一来源）'),
  chk('G-COMPAT', ['compatibility'], 'scripts/compat/check-matrix-config.mjs', '17 G-COMPAT（截图/AVD 档位覆盖）'),
  chk('G-COMPAT', ['compatibility'], 'scripts/compat/matrix-scan.mjs', '17 G-COMPAT（四档 WebView 静态分层判定）'),
  chk('G-COMPAT', ['compatibility'], 'scripts/check-manifest-fixtures.mjs', '17 G-COMPAT（清单 fixture）'),
  unit('G-COMPAT', ['compatibility'], 'compat', '15 §4.1 C01–C16 兼容用例'),
  unit('G-COMPAT', ['compatibility'], 'p3g-format-compat', '15 §4.1 归档格式兼容'),
  unit('G-COMPAT', ['compatibility'], 'legacy-webview-compat', '15 §4.1 旧 WebView 基线'),

  // ── G-EVOLUTION：E01–E12、能力矩阵、无未经批准的未来功能 ──
  chk('G-EVOLUTION', ['evolution'], 'scripts/check-capabilities.mjs', '06/07 卷 / 17 G-EVOLUTION（能力盘点，warn 级）'),
  unit('G-EVOLUTION', ['evolution'], 'capabilities', '17 G-EVOLUTION（能力盘点用例与文档同步）'),
  unit('G-EVOLUTION', ['evolution'], 'p3a-', '17 G-EVOLUTION（端口合同：Repository/SecureStore/File 分层不越界）'),

  // ── G-RELEASE：发布 runbook、回滚方案、签字（签字为本脚本之外的人工项） ──
  chk('G-RELEASE', ['release'], 'scripts/release-check.mjs', '17 G-RELEASE（版本号一致性 + 产物存在）'),
  chk('G-RELEASE', ['release'], 'scripts/check-repo-hygiene.mjs', '17 G-RELEASE（仓库卫生：无临时/敏感文件入库）'),
  chk('G-RELEASE', ['release'], 'scripts/check-doc-refs.mjs', '17 G-RELEASE（文档引用可解析）'),
  {
    gate: 'G-RELEASE',
    groups: ['release', 'deliverables'],
    id: 'deliverables:18 §12.1',
    spec: '18 §12.1 交付物清单（本 WP 负责的 15 份）：存在 + JSON.parse + 三件套表头',
    internal: 'deliverables',
  },
]

/** 17 §11.3 的 12 个硬门禁顺序（G-DR 单列在后，不属于 12 门禁之一）。 */
const GATE_ORDER = [
  'G-ARCH',
  'G-BUILD',
  'G-FUNC',
  'G-DATA',
  'G-BACKUP',
  'G-RECOVERY',
  'G-SEC',
  'G-UX',
  'G-PERF',
  'G-COMPAT',
  'G-EVOLUTION',
  'G-RELEASE',
  'G-DR',
]

/** 18 §12.1 里属于本 WP 的交付物（acceptance-report.md 归 W6-I 终审，不在此列）。 */
const DELIVERABLES_MD = [
  'architecture.md',
  'backup-policy.md',
  'deferred-scope.md',
  'recovery-runbook.md',
  'rollback-runbook.md',
]
const DELIVERABLES_JSON = [
  'migration-reconciliation.json',
  'backup-manifest-samples.json',
  'backup-reconciliation.json',
  'disaster-recovery-report.json',
  'compatibility-matrix.json',
  'compatibility-report.json',
  'evolution-report.json',
  'test-results.json',
  'performance.json',
  'build-manifest.json',
]

// ───────────────────────────────────────────────────────── 自检：DEFERRED_SCOPE 不得外溢
/**
 * 17 §11.3：`DEFERRED_SCOPE` 只允许 B15/B18/G-DR 三项。
 * 这里把「谁被允许延期」和「谁真的被标成延期」对一遍；对不上就**脚本自身报错**（exit 2），
 * 不进入执行阶段 —— 否则只要往表里加一行就能把任何 P0 悄悄降级成「延期」。
 */
const assertDeferredScope = () => {
  const problems = []
  for (const step of STEPS) {
    const isDeferred = step.deferred === true || step.status === S.DEFERRED
    const id = step.caseId ?? step.id
    if (isDeferred && !DEFERRED_ALLOWED.has(id)) {
      problems.push(`步骤 "${step.id}"（gate=${step.gate}）声明了 DEFERRED_SCOPE，但 ${id} 不在允许清单 ${[...DEFERRED_ALLOWED].join('/')} 内`)
    }
    if (!isDeferred && DEFERRED_ALLOWED.has(id) && step.deferred !== true) {
      problems.push(`延期用例 ${id} 出现在表里却没有标成 deferred —— 不许把它记成 PASS`)
    }
  }
  for (const id of DEFERRED_ALLOWED) {
    const found = STEPS.filter((s) => (s.caseId ?? s.id) === id)
    if (found.length === 0) problems.push(`允许延期的 ${id} 在步骤表里完全缺席 —— 延期范围必须显式登记，不能靠"没列"表示`)
    if (found.length > 1) problems.push(`${id} 在步骤表里出现 ${found.length} 次（同一用例不得重复登记）`)
  }
  return problems
}

/**
 * 步骤表接线自检（W7-8）：precheck / probe 是字符串与函数两种「按名字接线」的钩子，
 * 拼错一个字母就会让门禁**悄悄当没事**（未知 precheck 静默返回 undefined = 放行）。
 * 所以执行前对一遍：名字必须真的注册过，probe 必须带 script，其它步骤必须能拼出一条命令。
 * 判不过同样是脚本自身错误（exit 2），不进入执行。
 */
const assertStepWiring = () => {
  const problems = []
  for (const step of STEPS) {
    if (step.precheck !== undefined && !(step.precheck in PRECHECKS)) {
      problems.push(`步骤 "${step.id}" 用了未注册的 precheck "${step.precheck}"（会让门禁静默放行）`)
    }
    if (step.probe !== undefined && typeof step.probe !== 'function') {
      problems.push(`步骤 "${step.id}" 的 probe 必须是函数`)
    }
    if (typeof step.probe === 'function' && !step.script) {
      problems.push(`步骤 "${step.id}" 有 probe 却没有 script，探测出来的参数没有可跑的命令`)
    }
    const runnable = typeof step.probe === 'function' || Array.isArray(step.args) || step.internal !== undefined
    const nonExecuting = step.deferred === true || typeof step.notRunReason === 'string'
    if (!runnable && !nonExecuting) {
      problems.push(`步骤 "${step.id}" 既没有 args/probe/internal，也没标 deferred/notRunReason —— 它会被当成跑过`)
    }
  }
  return problems
}

// ───────────────────────────────────────────────────────── 执行器
const nowIso = () => new Date().toISOString()

const hasCommand = (cmd) => {
  const r = spawnSync(cmd, ['version'], { encoding: 'utf8', timeout: 20000, shell: process.platform === 'win32' })
  // adb version / adb 版本两种输出都算可用；只要进程能起来、退出码为 0 就算「环境里有这个命令」。
  return r.error === undefined && r.status === 0
}

/**
 * 同步 TCP 可达性探测：起一个 `node -e` 子进程连一次，连上 exit 0、否则 exit 1。
 * 为什么不在本进程用 net.connect：main() 全程同步（spawnSync 串行跑门禁），为了一个探测把它改成
 * async 会把所有步骤的顺序与错误处理翻新一遍；子进程探测还能自带超时上限，不会把门禁挂死。
 */
const tcpReachable = (host, port, timeoutMs = 1500) => {
  const script = [
    "const net = require('node:net')",
    'const sock = net.connect({ host: process.argv[1], port: Number(process.argv[2]) })',
    'const done = (code) => { try { sock.destroy() } catch {} process.exit(code) }',
    'sock.setTimeout(Number(process.argv[3]))',
    "sock.on('connect', () => done(0))",
    "sock.on('timeout', () => done(1))",
    "sock.on('error', () => done(1))",
  ].join('\n')
  const result = spawnSync(NODE, ['-e', script, host, String(port), String(timeoutMs)], {
    encoding: 'utf8',
    timeout: timeoutMs + 5000,
  })
  return result.status === 0
}

/**
 * G-UX e2e 层的前置环境：真上游 API Key + 可连的静态服务（默认 127.0.0.1:5181）。
 * 缺任一 → SKIP(env)。**只做前置判定**：一旦放行，真实断言红了仍然是 FAIL，
 * 不许把「连上了但断言不过」也吞成 SKIP(env)（那是把真红洗白）。
 */
const e2eEnvProblem = () => {
  const missing = []
  if (!process.env.E2E_API_KEY) {
    missing.push('E2E_API_KEY 未设置（tests/e2e/real-upstream.test.mjs 必需真上游密钥）')
  }
  const rawUrl = process.env.APP_URL ?? process.env.E2E_APP_URL ?? 'http://127.0.0.1:5181'
  let host = '127.0.0.1'
  let port = 5181
  let urlOk = true
  try {
    const parsed = new URL(rawUrl)
    host = parsed.hostname.replace(/^\[|\]$/g, '')
    port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  } catch {
    urlOk = false
    missing.push(`APP_URL/E2E_APP_URL 不是合法 URL：${rawUrl}`)
  }
  // 两项独立判、各写一条：缺 key 和缺服务经常同时成立，只报一条会让人补一半又跑一次。
  if (urlOk && !tcpReachable(host, port)) {
    missing.push(
      `没有服务在 ${host}:${port} 上（${rawUrl}；e2e 需要先部署 dist 静态服务，默认 127.0.0.1:5181 —— 否则 tests/e2e/diagnostics-upload.test.mjs 会 ERR_CONNECTION_REFUSED，那是环境缺件不是产品缺陷）`
    )
  }
  if (missing.length === 0) return undefined
  return `e2e 环境缺件：${missing.join('；')}`
}

/** 前置条件判定表：返回 undefined = 可以执行；返回字符串 = SKIP(env) 的原因。 */
const PRECHECKS = {
  // G-UX device 层需要真机/模拟器。没有 adb（或 adb 起不来）就是环境缺件 → SKIP(env)，不是 PASS。
  'android-device': () =>
    hasCommand('adb') ? undefined : '环境没有可用的 adb（无 Android 真机/模拟器），device 层无法执行',
  'e2e-env': e2eEnvProblem,
}

const precheckFails = (step) => {
  const check = step.precheck ? PRECHECKS[step.precheck] : undefined
  return check ? check() : undefined
}

fs.mkdirSync(LOG_DIR, { recursive: true })

/** 跑一个外部步骤：真实耗时、真实退出码 → 状态。 */
const runExternal = (step, index, verbose) => {
  const logFile = path.join(LOG_DIR, `${String(index).padStart(3, '0')}.log`)
  const started = nowIso()
  const t0 = process.hrtime.bigint()
  const result = spawnSync(NODE, step.args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: step.timeoutMs ?? 300000,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  })
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  fs.writeFileSync(logFile, `$ node ${step.args.join(' ')}\n[exit=${result.status ?? 'null'} elapsed=${Math.round(elapsedMs)}ms]\n\n${stdout}\n--- stderr ---\n${stderr}\n`, 'utf8')

  let status
  let reason
  if (result.error && result.error.code === 'ETIMEDOUT') {
    status = S.NOT_RUN
    reason = `超时（>${step.timeoutMs ?? 300000}ms）被终止：没有完整证据，不能算跑过`
  } else if (result.error) {
    status = S.NOT_RUN
    reason = `命令起不来：${result.error.message}`
  } else if (result.status === 0) {
    status = S.PASS
  } else if (result.status === SKIP_CODE) {
    // 用例自己声明「环境缺件」。17 §11.3：环境失败不等于产品失败，但也不能当作通过。
    status = S.SKIP_ENV
    reason = '用例以退出码 77 声明 SKIP(env)：前置环境缺失，未取得证据'
  } else if (result.status === 1) {
    status = S.FAIL
    reason = '断言未达标（退出码 1）'
  } else if (result.status === 2) {
    // check:* 脚本约定：exit 2 = 工具故障（读不到/扫描范围为空/配置不合法），不是"检查通过"。
    status = S.NOT_RUN
    reason = `工具故障（退出码 2）：该门禁本次没有产出可用证据`
  } else {
    status = S.FAIL
    reason = `退出码 ${result.status}`
  }

  const tail = (stdout + stderr).trim().split('\n').slice(-12).join('\n')
  return {
    id: step.id,
    gate: step.gate,
    spec: step.spec,
    status,
    reason,
    elapsedMs: Math.round(elapsedMs),
    startedAt: started,
    logFile,
    tail: verbose ? tail : undefined,
    command: `node ${step.args.join(' ')}`,
    exitCode: result.status ?? null,
  }
}

/** 18 §12.1 交付物校验（不跑外部命令）。 */
const checkDeliverables = () => {
  const started = nowIso()
  const t0 = process.hrtime.bigint()
  const problems = []
  const ok = []
  if (!fs.existsSync(DELIVERABLES_DIR)) {
    return {
      id: 'deliverables:18 §12.1',
      gate: 'G-RELEASE',
      spec: '18 §12.1',
      status: S.NOT_RUN,
      reason: `交付台账目录不存在：${DELIVERABLES_DIR}`,
      elapsedMs: Math.round(Number(process.hrtime.bigint() - t0) / 1e6),
      startedAt: started,
      logFile: null,
      command: `internal:deliverables ${DELIVERABLES_DIR}`,
      exitCode: null,
    }
  }
  for (const name of DELIVERABLES_MD) {
    const file = path.join(DELIVERABLES_DIR, name)
    if (!fs.existsSync(file)) {
      problems.push(`${name}: 缺失`)
      continue
    }
    const text = fs.readFileSync(file, 'utf8')
    if (!/证据等级/.test(text)) problems.push(`${name}: 缺「证据等级」标注（18 §12.1 要求可核对，不得含糊）`)
    if (!/数据来源/.test(text)) problems.push(`${name}: 缺「数据来源」标注`)
    if (!/生成时间|生成于/.test(text)) problems.push(`${name}: 缺「生成时间」标注`)
    ok.push(name)
  }
  for (const name of DELIVERABLES_JSON) {
    const file = path.join(DELIVERABLES_DIR, name)
    if (!fs.existsSync(file)) {
      problems.push(`${name}: 缺失`)
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (error) {
      problems.push(`${name}: JSON.parse 失败（${error.message.slice(0, 120)}）`)
      continue
    }
    if (parsed === null || typeof parsed !== 'object') {
      problems.push(`${name}: 顶层不是对象`)
      continue
    }
    for (const field of ['generatedAt', 'sources', 'evidenceTier']) {
      if (!(field in parsed)) problems.push(`${name}: 缺字段 ${field}（18 §12.2 要求可核对来源与等级）`)
    }
    ok.push(name)
  }
  const elapsedMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e6)
  return {
    id: 'deliverables:18 §12.1',
    gate: 'G-RELEASE',
    spec: `18 §12.1 交付物（${DELIVERABLES_MD.length} md + ${DELIVERABLES_JSON.length} json）`,
    status: problems.length === 0 ? S.PASS : S.FAIL,
    reason: problems.length === 0 ? `${ok.length} 份交付物齐备且可解析` : `${problems.length} 项问题：\n  - ${problems.join('\n  - ')}`,
    elapsedMs,
    startedAt: started,
    logFile: null,
    command: `internal:deliverables ${DELIVERABLES_DIR}`,
    exitCode: problems.length === 0 ? 0 : 1,
  }
}

// ───────────────────────────────────────────────────────── 汇总
const GATE_STATUS_PRIORITY = [S.FAIL, S.BLOCKED, S.NOT_RUN, S.SKIP_ENV, S.DEFERRED, S.PASS]

const gateStatus = (rows) => {
  if (rows.length === 0) return S.NOT_RUN
  for (const s of GATE_STATUS_PRIORITY) {
    if (rows.some((r) => r.status === s)) {
      // 「全延期」的门禁才叫 DEFERRED_SCOPE；只要有一条真跑过就不是。
      if (s === S.DEFERRED && !rows.every((r) => r.status === S.DEFERRED)) continue
      return s
    }
  }
  return S.NOT_RUN
}

const pad = (text, width) => {
  const s = String(text)
  // 中文按 2 列宽近似，够表格对齐即可（不引第三方包）
  const w = [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)
  return s + ' '.repeat(Math.max(0, width - w))
}

const main = () => {
  const argv = process.argv.slice(2)
  let only = 'all'
  let verbose = true
  let listOnly = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--only') {
      only = argv[++i]
      if (!only) {
        console.error('[verify-refactor] --only 需要一个分组名')
        return 2
      }
    } else if (arg === '--list') {
      listOnly = true
    } else if (arg === '--quiet') {
      verbose = false
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/verify-refactor.mjs [--only <group>] [--list] [--quiet]')
      console.log(`分组: all | ${GROUPS.join(' | ')}`)
      return 0
    } else {
      console.error(`[verify-refactor] 未知参数：${arg}`)
      return 2
    }
  }
  if (only !== 'all' && !GROUPS.includes(only)) {
    console.error(`[verify-refactor] 未知分组：${only}\n  可用：all | ${GROUPS.join(' | ')}`)
    return 2
  }

  // ── 规则自检先于执行：DEFERRED_SCOPE 外溢 = 脚本自身错误
  const deferredProblems = assertDeferredScope()
  if (deferredProblems.length > 0) {
    console.error('[verify-refactor] 规则自检失败（17 §11.3：DEFERRED_SCOPE 仅限 B15/B18/G-DR）：')
    for (const p of deferredProblems) console.error(`  - ${p}`)
    return 2
  }
  const wiringProblems = assertStepWiring()
  if (wiringProblems.length > 0) {
    console.error('[verify-refactor] 步骤表接线自检失败（precheck/probe/命令缺件 = 脚本自身错误）：')
    for (const p of wiringProblems) console.error(`  - ${p}`)
    return 2
  }

  if (listOnly) {
    for (const gate of GATE_ORDER) {
      const rows = STEPS.filter((s) => s.gate === gate && (only === 'all' || s.groups.includes(only)))
      if (rows.length === 0) continue
      console.log(`${gate}  (${rows.length} 步)`)
      for (const s of rows) {
        const kind = s.deferred
          ? 'DEFERRED_SCOPE'
          : s.notRunReason
            ? 'NOT_RUN'
            : s.internal
              ? 'internal'
              : typeof s.probe === 'function'
                ? 'external(probe)'
                : 'external'
        console.log(`  [${kind}] ${s.id}  ← ${s.spec}`)
      }
    }
    return 0
  }

  const selected = STEPS.filter((step) => only === 'all' || step.groups.includes(only))
  if (selected.length === 0) {
    console.error(`[verify-refactor] 分组 ${only} 没有步骤`)
    return 2
  }

  console.log(`[verify-refactor] 17 §11.2 verify:refactor —— commit=${spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim() ?? 'unknown'}`)
  console.log(`[verify-refactor] root=${ROOT}`)
  console.log(`[verify-refactor] 分组=${only}  步骤数=${selected.length}  日志目录=${LOG_DIR}`)
  console.log(`[verify-refactor] 开始 ${nowIso()}\n`)

  const rows = []
  const t0 = Date.now()
  let index = 0
  for (const step of STEPS) {
    if (!selected.includes(step)) continue
    index += 1
    const label = `${String(index).padStart(2, '0')}/${selected.length} ${step.gate} ${step.id}`

    // 预置状态优先：延期、未实现、环境缺件都不进入执行
    if (step.deferred) {
      const row = {
        id: step.id,
        gate: step.gate,
        spec: step.spec,
        status: S.DEFERRED,
        reason: step.deferredReason,
        elapsedMs: 0,
        startedAt: nowIso(),
        logFile: null,
        command: '（不执行：17 §11.3 DEFERRED_SCOPE）',
        exitCode: null,
      }
      rows.push(row)
      console.log(`${pad(label, 62)} ${pad(S.DEFERRED, 14)} ${pad('0ms', 8)} 不计 PASS：${step.deferredReason.split('；')[0]}`)
      continue
    }
    if (step.notRunReason) {
      const row = {
        id: step.id,
        gate: step.gate,
        spec: step.spec,
        status: S.NOT_RUN,
        reason: step.notRunReason,
        elapsedMs: 0,
        startedAt: nowIso(),
        logFile: null,
        command: '（不执行：本仓库无此入口）',
        exitCode: null,
      }
      rows.push(row)
      console.log(`${pad(label, 62)} ${pad(S.NOT_RUN, 14)} ${pad('0ms', 8)} ${step.notRunReason.split('；')[0]}`)
      continue
    }
    // probe：先探测输入文件再决定参数（目前只有 APK debuggable 关卡）。
    // 探测不到输入 → SKIP(env)「没有产物可检」；探测到了 → 用真实参数跑，退出码说了算。
    let active = step
    if (typeof step.probe === 'function') {
      const probed = step.probe()
      if (probed.skip) {
        const row = {
          id: step.id,
          gate: step.gate,
          spec: step.spec,
          status: S.SKIP_ENV,
          reason: probed.skip,
          elapsedMs: 0,
          startedAt: nowIso(),
          logFile: null,
          command: `（不执行：${probed.skip}）`,
          exitCode: null,
        }
        rows.push(row)
        console.log(`${pad(label, 62)} ${pad(S.SKIP_ENV, 14)} ${pad('0ms', 8)} ${probed.skip}`)
        continue
      }
      active = {
        ...step,
        args: [step.script, ...probed.args],
        id: `node ${step.script} ${probed.args.join(' ')}`,
      }
      console.log(`${pad(label, 62)} … probe 到 ${probed.args.length} 个输入：${probed.args.join(' ')}`)
    }

    const envProblem = precheckFails(active)
    if (envProblem) {
      const row = {
        id: active.id,
        gate: active.gate,
        spec: active.spec,
        status: S.SKIP_ENV,
        reason: envProblem,
        elapsedMs: 0,
        startedAt: nowIso(),
        logFile: null,
        command: `（不执行：${envProblem}）`,
        exitCode: null,
      }
      rows.push(row)
      console.log(`${pad(label, 62)} ${pad(S.SKIP_ENV, 14)} ${pad('0ms', 8)} ${envProblem}`)
      continue
    }

    let row
    if (active.internal === 'deliverables') {
      row = checkDeliverables()
    } else {
      console.log(`${pad(label, 62)} … running`)
      row = runExternal(active, index, verbose)
      // 用 \r 覆盖 running 行会与 Windows 控制台混排；直接再打印一行结果（日志里顺序更清楚）
    }
    rows.push(row)
    console.log(`${pad(label, 62)} ${pad(row.status, 14)} ${pad(`${row.elapsedMs}ms`, 8)} ${row.reason ? row.reason.split('\n')[0] : ''}`)
    if (row.status === S.FAIL && row.tail) {
      for (const line of row.tail.split('\n')) console.log(`    │ ${line}`)
    }
  }

  const totalMs = Date.now() - t0

  // ── 汇总表
  console.log(`\n${'═'.repeat(96)}`)
  console.log('门禁汇总（17 §11.3）')
  console.log(`${'═'.repeat(96)}`)
  console.log(`${pad('Gate', 14)}${pad('状态', 16)}${pad('步数', 6)}${pad('PASS', 6)}${pad('FAIL', 6)}${pad('SKIP(env)', 11)}${pad('NOT_RUN', 9)}${pad('DEFERRED', 10)}${pad('耗时', 10)}`)
  const summary = []
  for (const gate of GATE_ORDER) {
    const gateRows = rows.filter((r) => r.gate === gate)
    if (gateRows.length === 0) continue
    const count = (s) => gateRows.filter((r) => r.status === s).length
    const elapsed = gateRows.reduce((sum, r) => sum + r.elapsedMs, 0)
    const status = gateStatus(gateRows)
    summary.push({ gate, status, steps: gateRows.length, counts: { PASS: count(S.PASS), FAIL: count(S.FAIL), SKIP_ENV: count(S.SKIP_ENV), NOT_RUN: count(S.NOT_RUN), DEFERRED: count(S.DEFERRED) }, elapsedMs: elapsed })
    console.log(
      `${pad(gate, 14)}${pad(status, 16)}${pad(gateRows.length, 6)}${pad(count(S.PASS), 6)}${pad(count(S.FAIL), 6)}${pad(count(S.SKIP_ENV), 11)}${pad(count(S.NOT_RUN), 9)}${pad(count(S.DEFERRED), 10)}${pad(`${elapsed}ms`, 10)}`
    )
  }
  const countAll = (s) => rows.filter((r) => r.status === s).length
  console.log(`${'─'.repeat(96)}`)
  console.log(
    `总计 ${rows.length} 步：PASS ${countAll(S.PASS)}, FAIL ${countAll(S.FAIL)}, SKIP(env) ${countAll(S.SKIP_ENV)}, NOT_RUN ${countAll(S.NOT_RUN)}, DEFERRED_SCOPE ${countAll(S.DEFERRED)}；耗时 ${totalMs}ms`
  )

  // ── 未通过项明细：这是给人看的可定位清单，缺什么就写什么，不写「大致完成」
  const notPassed = rows.filter((r) => r.status !== S.PASS)
  if (notPassed.length > 0) {
    console.log(`\n未 PASS 的 ${notPassed.length} 项（NOT_RUN/SKIP(env) 也不计 PASS）：`)
    for (const r of notPassed) {
      console.log(`  · [${r.status}] ${r.gate} ${r.id}`)
      console.log(`      ${(r.reason ?? '').split('\n').join('\n      ')}`)
      if (r.logFile) console.log(`      日志：${r.logFile}`)
    }
  }

  // ── 退出码：0 全通过 / 1 有 FAIL / 2 必需证据缺失
  let code = 0
  let verdict
  if (countAll(S.FAIL) > 0) {
    code = 1
    verdict = 'FAIL（有断言未达标）'
  } else if (countAll(S.NOT_RUN) + countAll(S.SKIP_ENV) + countAll(S.BLOCKED) > 0) {
    code = 2
    verdict = 'BLOCKED（必需证据缺失：NOT_RUN/SKIP(env) 不计 PASS）'
  } else {
    verdict = 'PASS（所选范围内全部有可复验执行证据）'
  }
  console.log(`\n结论：${verdict}`)
  console.log(`退出码：${code}（0 全通过 / 1 有 FAIL / 2 必需证据缺失）`)
  if (countAll(S.DEFERRED) > 0) {
    console.log(`注：${countAll(S.DEFERRED)} 项为 DEFERRED_SCOPE（B15/B18/G-DR），按 17 §11.3 仅记录、不计 PASS、不纳入本期 P0 必需集合。`)
  }
  return code
}

process.exit(main())
