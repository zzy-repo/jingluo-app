# Phase 0 解耦基线快照（口径与复现）

对应快照文件：`docs/architecture/decouple-baseline.json`；方案正文：`FILE-STORAGE-DECOUPLE-PLAN.md` §1.2 / Phase 0。
**所有计数均由脚本现算，无人工填写**。采集对象为 **HEAD `fdf703f` 的干净导出树**（`git archive HEAD`），
以免工作区并行改动（Phase 1 正在新增 `packages/contracts`、`check:mono` 等）污染基线。

## 一、复现命令（三步，幂等）

```bash
ssh pkpm 'cd ~/jingluo-core \
  && rm -rf /tmp/jl-baseline-src && mkdir -p /tmp/jl-baseline-src \
  && git archive HEAD | tar -x -C /tmp/jl-baseline-src \
  && python3 /tmp/decouple_baseline.py /tmp/jl-baseline-src'
```

脚本落地（与本文件同目录的片段全文，见第三节）：

```bash
# 把第三节代码存为 /tmp/decouple_baseline.py 后执行；不带参数则在 ~/jingluo-core 工作区直接扫
python3 /tmp/decouple_baseline.py /tmp/jl-baseline-src > docs/architecture/decouple-baseline.json
```

## 二、统计口径（逐项）

| 字段 | 口径（精确到可实现） | 采集值 |
|---|---|---|
| `repo.head` / `trackedFiles` | `git rev-parse --short HEAD` / `git ls-files \| wc -l` | `fdf703f` / 1636 |
| `coupling.mobileToRootSrcImports` | `apps/mobile/**` 下 `.ts/.tsx`（排除 `node_modules/.expo/dist/build/coverage`）中，正则为 `(?:from\|import)\s*\(?\s*['"]([^'"\n]+)['"]` 提取的说明符里**以 `.` 开头**者，按 `os.path.normpath(join(dirname(文件相对路径), 说明符))` 归一，结果**以 `src/` 开头**（即落到根 `src/`）的**出现次数**（不去重） | **261** |
| `coupling.mobileDeepImportsIntoFeatures` | 上一项的子集：归一结果以 `src/features/` 开头 | **108** |
| `coupling.mobileDeepImportsIntoInfrastructure` | 上一项的子集：归一结果以 `src/infrastructure/` 开头 | **49** |
| `coupling.fakeImportsInProdEntry` | `apps/mobile/app/**` + `apps/mobile/src/presentation/**` 下 `.ts/.tsx`，说明符中含字面量 `Fake` 的出现次数 | **5** |
| `tests.testMjs` | `tests/**` 下文件名以 `.test.mjs` 结尾的文件数 | **418** |
| `tests.contractSuites` | `tests/unit/contract-*.test.mjs` 文件数 | **10** |
| `gates.checkScripts` | 根 `package.json` `scripts` 中键以 `check:` 开头的条目数 | **31** |
| `gates.architectureSrcDir` | `scripts/check-architecture.mjs` 中硬编码的扫描根常量（待 Phase 1 扩至全 workspace） | `src` |

补充说明（不进 JSON 的中间量，便于对账）：

- 扫描 `.ts/.tsx` 文件数：`apps/mobile` 149 个；生产入口（`app/**` + `src/presentation/**`）101 个。
- 261 条中 **162 条是 `import type`（type-only）**，99 条是值导入。本基线**计入 type-only**：
  它们同样构成编译期跨包耦合，Phase 5 的"相对路径清零"目标要求一并消除。
- `108 + 49 = 157`，其余 104 条落在 `src/services/`、`src/shared/`、`src/*.ts` 等根 `src/` 其他位置。
- 5 条 Fake 导入全部来自 `apps/mobile/app/_layout.tsx`（`appUpdatePortFake` / `checkoutPortFake` / `clipboardAudioPortFake` 等），
  与 §1.2 病灶 4 描述一致。

## 三、生成脚本全文（`/tmp/decouple_baseline.py`）

```python
#!/usr/bin/env python3
"""Phase 0 解耦基线快照生成器（jingluo-core / core-only）。

口径见 docs/architecture/decouple-baseline.md。仅读取，不写任何源码。
"""
import json
import os
import re
import subprocess
import sys
import datetime

# 用法：python3 decouple_baseline.py [SCAN_ROOT]
# SCAN_ROOT 缺省为 ~/jingluo-core；为保证可复现，建议传 HEAD 的干净导出树
# （git archive HEAD | tar -x -C /tmp/jl-baseline-src），避免工作区并行改动污染计数。
GITROOT = os.path.expanduser("~/jingluo-core")
SCAN = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else GITROOT

# from 'x' / import('x') / import 'x' / export ... from 'x'
SPEC = re.compile(r"""(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"\n]+)['"]""")
IMPORT_TYPE = re.compile(r"""\bimport\s+type\s+[^;]*?from\s*\(?\s*['"]([^'"\n]+)['"]""")

SKIP_DIRS = {"node_modules", ".git", ".expo", "dist", "build", "coverage"}


def sh(cmd):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True, cwd=GITROOT)
    return r.stdout.strip()


def j(*parts):
    return os.path.join(SCAN, *parts)


def walk_ts(roots):
    out = []
    for root in roots:
        for dp, dns, fns in os.walk(root):
            dns[:] = sorted(d for d in dns if d not in SKIP_DIRS)
            for fn in sorted(fns):
                if fn.endswith(".ts") or fn.endswith(".tsx"):
                    out.append(os.path.join(dp, fn))
    return out


def specs_of(path):
    try:
        text = open(path, encoding="utf-8", errors="replace").read()
    except OSError:
        return [], []
    return SPEC.findall(text), IMPORT_TYPE.findall(text)


def resolve(rel_file, spec):
    """相对说明符 -> 仓库根相对路径（未做扩展名映射，只做 posix 归一）。"""
    return os.path.normpath(os.path.join(os.path.dirname(rel_file), spec)).replace(os.sep, "/")


# ---- 1. 仓库信息 ----
branch = sh("git branch --show-current")
head = sh("git rev-parse --short HEAD")
tracked = int(sh("git ls-files | wc -l"))

# ---- 2. 耦合度：apps/mobile 相对路径穿透根 src/ ----
mobile_files = walk_ts([j("apps/mobile")])
root_src = 0
into_features = 0
into_infra = 0
type_only_root_src = 0
sample = []
for f in mobile_files:
    rel = os.path.relpath(f, SCAN).replace(os.sep, "/")
    specs, type_specs = specs_of(f)
    for spec in specs:
        if not spec.startswith("."):
            continue
        resolved = resolve(rel, spec)
        if resolved.startswith("src/"):
            root_src += 1
            if spec in type_specs:
                type_only_root_src += 1
            if resolved.startswith("src/features/"):
                into_features += 1
            elif resolved.startswith("src/infrastructure/"):
                into_infra += 1
            if len(sample) < 3:
                sample.append(rel + " -> " + resolved)

# ---- 3. 生产入口里的 Fake 实现 ----
prod_files = walk_ts([j("apps/mobile/app"), j("apps/mobile/src/presentation")])
fake_in_prod = 0
fake_sample = []
for f in prod_files:
    rel = os.path.relpath(f, SCAN).replace(os.sep, "/")
    specs, _ = specs_of(f)
    for spec in specs:
        if "Fake" in spec:
            fake_in_prod += 1
            if len(fake_sample) < 3:
                fake_sample.append(rel + " -> " + spec)

# ---- 4. 测试资产 ----
test_mjs = 0
for dp, dns, fns in os.walk(j("tests")):
    dns[:] = [d for d in dns if d not in SKIP_DIRS]
    for fn in fns:
        if fn.endswith(".test.mjs"):
            test_mjs += 1
contract_suites = 0
for fn in sorted(os.listdir(j("tests/unit"))):
    if fn.startswith("contract-") and fn.endswith(".test.mjs"):
        contract_suites += 1

# ---- 5. 门禁脚本 ----
pkg = json.load(open(j("package.json"), encoding="utf-8"))
check_scripts = len([k for k in pkg.get("scripts", {}) if k.startswith("check:")])

out = {
    "capturedAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    "repo": {"branch": branch, "head": head, "trackedFiles": tracked},
    "coupling": {
        "mobileToRootSrcImports": root_src,
        "mobileDeepImportsIntoFeatures": into_features,
        "mobileDeepImportsIntoInfrastructure": into_infra,
        "fakeImportsInProdEntry": fake_in_prod,
    },
    "tests": {"testMjs": test_mjs, "contractSuites": contract_suites},
    "gates": {"checkScripts": check_scripts, "architectureSrcDir": "src"},
}

print(json.dumps(out, ensure_ascii=False, indent=2))
# 附加诊断（不进 JSON）
import sys
print("---diag--- scan=" + SCAN, file=sys.stderr)
print("mobileTsFiles=%d prodEntryTsFiles=%d typeOnlyRootSrc=%d" % (len(mobile_files), len(prod_files), type_only_root_src), file=sys.stderr)
for s in sample:
    print("sample: " + s, file=sys.stderr)
for s in fake_sample:
    print("fake: " + s, file=sys.stderr)
```
