#!/usr/bin/env bash
# =============================================================================
# build-android-release.sh —— apps/mobile 的 release APK：一次把环境、补丁、
#                             assembleRelease、以及「这个 APK 到底是不是刚打的」都办掉
#
# 为什么要有这个脚本（P2 · 「改了根 src/ 却把旧 JS 打进 APK」的假缓存坑）：
#   RN Gradle Plugin 的 BundleHermesCTask 只把 apps/mobile 那棵树当输入，仓库根 src/、
#   packages/ 不在输入指纹里，于是改共享层后 gradle 判 createBundleReleaseJsAndAssets
#   UP-TO-DATE：16 秒 BUILD SUCCESSFUL、APK 时间戳不动、包内还是旧 JS。
#   以前的绕法是「手动删 generated/assets/react/release 再打包」，靠人记得住 —— 靠不住。
#   现在：① 补丁把共享源码叠进任务输入（见 plugins/android/shared-source-bundle-inputs.gradle）；
#         ② 本脚本每次出包前把补丁补回（防 prebuild 冲掉）；③ 出包后**验新鲜度**：
#            任务该跑没跑、APK 比 bundle 旧，一律非零退出，不再有「静默的旧包」。
#
# 用法：
#   scripts/build-android-release.sh                # 正常出包 + 新鲜度校验
#   scripts/build-android-release.sh --clean        # 先 gradlew clean（只在怀疑缓存坏了时用）
#   scripts/build-android-release.sh --check-only    # 只做环境 / 补丁 / 新鲜度预检，不出包
#   scripts/build-android-release.sh --patch-only    # 只把补丁写回 android/（prebuild 之后跑）
#   scripts/build-android-release.sh --help
#
# 环境变量（都有默认值，按需覆盖）：
#   ANDROID_HOME / ANDROID_SDK_ROOT   默认 $HOME/鲸落/android-sdk
#   JAVA_HOME                         默认从 PATH 上的 java 反推（要求主版本 21+）
#   BUILD_PROXY                       默认 http://127.0.0.1:7897；设为空串则不注入代理
#   GRADLE_EXTRA_ARGS                 追加给 gradlew 的参数（如 "--no-daemon"）
#
# 边界：本脚本不跑 prebuild（prebuild 会重写 android/ 与签名材料，不属于「出包」这一步）。
#       需要重新生成原生工程时先 `node scripts/build-android.mjs`，再回来跑本脚本。
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MOBILE="$ROOT/apps/mobile"
ANDROID="$MOBILE/android"
GRADLE_FILE="$ANDROID/app/build.gradle"
APK="$ANDROID/app/build/outputs/apk/release/app-release.apk"
BUNDLE="$ANDROID/app/build/generated/assets/react/release/index.android.bundle"
# 日志落在 android/ 下：该目录整棵都是 prebuild 生成物（.gitignore 第 67 行），
# 写这里不会往仓库里丢未跟踪文件。
LOG_DIR="$MOBILE/android/.build-logs"

MODE=build
CLEAN=0
for arg in "$@"; do
  case "$arg" in
    --clean) CLEAN=1 ;;
    --check-only) MODE=check ;;
    --patch-only) MODE=patch ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) printf '[build-android-release][ERROR] 未知参数: %s （用 --help 看用法）\n' "$arg" >&2; exit 2 ;;
  esac
done

log()  { printf '\n\033[1;36m[build-android-release] %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[build-android-release][警告] %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31m[build-android-release][ERROR] %s\033[0m\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------ 1. 环境
export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/鲸落/android-sdk}}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
[ -d "$ANDROID_HOME" ] || die "找不到 Android SDK: $ANDROID_HOME（export ANDROID_HOME 指到 SDK 根）"
export PATH="$ANDROID_HOME/platform-tools:$PATH"

if [ -z "${JAVA_HOME:-}" ]; then
  JAVA_BIN="$(command -v java || true)"
  [ -n "$JAVA_BIN" ] || die "找不到 java（需要 JDK 21+，把 JAVA_HOME 指过去）"
  JAVA_HOME="$(dirname "$(dirname "$(readlink -f "$JAVA_BIN")")")"
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"
[ -x "$JAVA_HOME/bin/java" ] || die "JAVA_HOME=$JAVA_HOME 下没有 bin/java"
# 注意：这里不用 `| head -1` —— set -o pipefail 下上游被 SIGPIPE 会让整个赋值判失败。
JAVA_MAJOR="$("$JAVA_HOME/bin/java" -version 2>&1 | sed -n 's/.*version "\([0-9][0-9]*\).*/\1/p' | sed -n '1p' || true)"
[ "${JAVA_MAJOR:-0}" -ge 21 ] 2>/dev/null || die "JDK 主版本需要 >= 21，当前 ${JAVA_MAJOR:-未知}（JAVA_HOME=$JAVA_HOME）"

# 代理：本机直连 maven/github 不通，Gradle 的 toolchain / 依赖下载需要它。
BUILD_PROXY="${BUILD_PROXY-http://127.0.0.1:7897}"
if [ -n "$BUILD_PROXY" ]; then
  export http_proxy="$BUILD_PROXY" https_proxy="$BUILD_PROXY"
  export HTTP_PROXY="$BUILD_PROXY" HTTPS_PROXY="$BUILD_PROXY"
fi

[ -d "$ANDROID" ] || die "找不到 $ANDROID —— 原生工程是 prebuild 生成物，先跑一次：node scripts/build-android.mjs"
[ -x "$ANDROID/gradlew" ] || die "$ANDROID/gradlew 不存在或不可执行"
[ -f "$ANDROID/local.properties" ] || printf 'sdk.dir=%s\n' "$ANDROID_HOME" > "$ANDROID/local.properties"

log "ANDROID_HOME=$ANDROID_HOME"
log "JAVA_HOME=$JAVA_HOME (java $JAVA_MAJOR)  代理=${BUILD_PROXY:-<无>}"

# ------------------------------------------- 2. 补丁：共享源码必须进 bundle 输入
# prebuild 之后 apps/mobile/android/app/build.gradle 会被整份重写，补丁随之消失。
# 这里每次都跑一遍（幂等：已是最新则不动文件），是「prebuild 冲掉也能自动恢复」的第二道闸
# （第一道是 config plugin：apps/mobile/plugins/withSharedSourceBundleInputs.ts）。
log "步骤 1/4：确保 Gradle 输入指纹补丁在位"
node "$ROOT/scripts/patch-android-bundle-inputs.mjs" --gradle-file "$GRADLE_FILE" \
  || die "补丁失败；缺了它改共享层不会触发重打（见 apps/mobile/plugins/android/shared-source-bundle-inputs.gradle）"

if [ "$MODE" = patch ]; then
  log "只补丁（--patch-only），结束"
  exit 0
fi

# ------------------------------------------------------------ 3. 新鲜度预检
# 共享源码（仓库根 src/ + packages/ + 根 package.json + config/endpoints.json）里最新的一个
# 有多新？和现有 bundle 比：源码更新 → 这次构建**必须**重打 bundle，否则就是假缓存。
shared_newest() {
  find "$ROOT/src" "$ROOT/packages" "$ROOT/package.json" "$ROOT/config/endpoints.json" \
    -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' -o -name '*.json' \) \
    -not -path '*/node_modules/*' -not -path '*/build/*' -not -path '*/dist/*' \
    -not -name '*.test.ts' -not -name '*.test.tsx' -not -name '*.spec.ts' -not -name '*.spec.tsx' \
    -printf '%T@ %p\n' 2>/dev/null | sort -rn | sed -n '1p' || true
}

NEWEST_LINE="$(shared_newest)"
NEWEST_EPOCH="${NEWEST_LINE%% *}"
NEWEST_EPOCH="${NEWEST_EPOCH%%.*}"
NEWEST_PATH="${NEWEST_LINE#* }"
[ -n "${NEWEST_EPOCH:-}" ] || die "扫描共享源码失败（find 没输出）"

APK_MTIME_BEFORE=0; BUNDLE_MTIME_BEFORE=0; APK_SHA_BEFORE="<无>"; BUNDLE_SHA_BEFORE="<无>"
if [ -f "$APK" ]; then APK_MTIME_BEFORE="$(stat -c %Y "$APK")"; APK_SHA_BEFORE="$(sha256sum "$APK" | cut -d' ' -f1)"; fi
if [ -f "$BUNDLE" ]; then BUNDLE_MTIME_BEFORE="$(stat -c %Y "$BUNDLE")"; BUNDLE_SHA_BEFORE="$(sha256sum "$BUNDLE" | cut -d' ' -f1)"; fi

log "步骤 2/4：新鲜度预检"
printf '  共享源码最新改动 : %s  (%s)\n' "$(date -d "@$NEWEST_EPOCH" '+%F %T')" "${NEWEST_PATH#"$ROOT/"}"
printf '  现有 bundle      : %s\n' "$([ "$BUNDLE_MTIME_BEFORE" -gt 0 ] && date -d "@$BUNDLE_MTIME_BEFORE" '+%F %T' || echo '<无>')"
printf '  现有 APK         : %s\n' "$([ "$APK_MTIME_BEFORE" -gt 0 ] && date -d "@$APK_MTIME_BEFORE" '+%F %T' || echo '<无>')"
if [ "$BUNDLE_MTIME_BEFORE" -gt 0 ] && [ "$NEWEST_EPOCH" -gt "$BUNDLE_MTIME_BEFORE" ]; then
  printf '  → 共享源码比 bundle 新，本次构建必须重打 bundle（这就是以前的坑）\n'
fi

if [ "$MODE" = check ]; then
  log "预检完成（--check-only），未出包"
  exit 0
fi

# -------------------------------------------------------------- 4. assembleRelease
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/android-release-$(date '+%Y%m%d-%H%M%S').log"
GRADLE_TASKS=("assembleRelease")
[ "$CLEAN" = 1 ] && GRADLE_TASKS=("clean" "${GRADLE_TASKS[@]}")
# shellcheck disable=SC2206   # GRADLE_EXTRA_ARGS 就是给人塞多个参数的
GRADLE_ARGS=("${GRADLE_TASKS[@]}" --console=plain ${GRADLE_EXTRA_ARGS:-})

log "步骤 3/4：./gradlew ${GRADLE_ARGS[*]}（日志 $LOG）"
set +e
( cd "$ANDROID" && ./gradlew "${GRADLE_ARGS[@]}" ) 2>&1 | tee "$LOG"
GRADLE_STATUS="${PIPESTATUS[0]}"
set -e
[ "$GRADLE_STATUS" -eq 0 ] || die "gradle 失败（退出码 $GRADLE_STATUS），完整日志：$LOG"

# --------------------------------------------------- 5. 校验这个 APK 是不是刚打的
# 判据分两层，**都不看时间戳**（Gradle 下游任务是按内容哈希判 UP-TO-DATE 的，
# 用 mtime 当闸门会在「改了源码但产物内容没变」时误报）：
#   A. 假缓存闸门：bundle 任务被判 UP-TO-DATE，而共享源码比现有 bundle 新 → 直接判失败；
#   B. 打包闸门：APK 里的 assets/index.android.bundle 必须与 build/generated 下的**逐字节一致**。
#      B 成立就说明「这个包带的是最新的 bundle」，与 APK 时间戳变没变无关。
BUNDLE_TASK_LINE="$(grep -E '^> Task :app:createBundleReleaseJsAndAssets( |$)' "$LOG" | sed -n '1p' || true)"
case "$BUNDLE_TASK_LINE" in
  '') BUNDLE_STATE=absent ;;
  *UP-TO-DATE*|*FROM-CACHE*|*SKIPPED*) BUNDLE_STATE=skipped ;;
  *) BUNDLE_STATE=executed ;;
esac

[ -f "$APK" ] || die "构建成功但没找到 APK：$APK"
APK_MTIME_AFTER="$(stat -c %Y "$APK")"
APK_SHA_AFTER="$(sha256sum "$APK" | cut -d' ' -f1)"
BUNDLE_MTIME_AFTER=0; BUNDLE_SHA_AFTER="<无>"
if [ -f "$BUNDLE" ]; then
  BUNDLE_MTIME_AFTER="$(stat -c %Y "$BUNDLE")"
  BUNDLE_SHA_AFTER="$(sha256sum "$BUNDLE" | cut -d' ' -f1)"
fi

log "步骤 4/4：APK 新鲜度校验"
printf '  bundle 任务     : %s\n' "${BUNDLE_TASK_LINE:-<日志里没有这个任务，可能是 debuggableVariant>}"
printf '  bundle 时间戳   : %s  (变更前 %s)\n' \
  "$([ "$BUNDLE_MTIME_AFTER" -gt 0 ] && date -d "@$BUNDLE_MTIME_AFTER" '+%F %T' || echo '<无>')" \
  "$([ "$BUNDLE_MTIME_BEFORE" -gt 0 ] && date -d "@$BUNDLE_MTIME_BEFORE" '+%F %T' || echo '<无>')"
printf '  bundle sha256   : %s  (变更前 %s)\n' "$BUNDLE_SHA_AFTER" "$BUNDLE_SHA_BEFORE"
printf '  APK 时间戳      : %s  (变更前 %s)\n' \
  "$(date -d "@$APK_MTIME_AFTER" '+%F %T')" \
  "$([ "$APK_MTIME_BEFORE" -gt 0 ] && date -d "@$APK_MTIME_BEFORE" '+%F %T' || echo '<无>')"
printf '  APK sha256      : %s  (变更前 %s)\n' "$APK_SHA_AFTER" "$APK_SHA_BEFORE"

case "$BUNDLE_STATE" in
  executed)
    [ "$BUNDLE_MTIME_AFTER" -gt "$BUNDLE_MTIME_BEFORE" ] \
      || die "任务报告已执行，但 bundle 时间戳没变（$BUNDLE 可能被别的进程占用/只读）"
    printf '  \033[1;32m✓ bundle 任务真的跑了（不是假缓存的 UP-TO-DATE）\033[0m\n'
    ;;
  skipped)
    # 唯一合法的 UP-TO-DATE：共享源码没有比现有 bundle 更新。源码更新了却跳过 = 假缓存复发。
    if [ "$NEWEST_EPOCH" -gt "$BUNDLE_MTIME_BEFORE" ]; then
      die "假缓存复发：共享源码（${NEWEST_PATH#"$ROOT/"}）比现有 bundle 新，任务却被判 UP-TO-DATE。
  → 确认补丁在位：grep -n 'jingluo:shared-source-bundle-inputs' $GRADLE_FILE
  → 补丁不在：node scripts/patch-android-bundle-inputs.mjs
  → 临时绕过：scripts/build-android-release.sh --clean"
    fi
    printf '  \033[1;32m✓ UP-TO-DATE 合法：共享源码没有比 bundle 更新\033[0m\n'
    ;;
  absent)
    warn "日志里没有 createBundleReleaseJsAndAssets（debuggableVariant 不打 bundle），跳过新鲜度判定"
    ;;
esac

if [ "$BUNDLE_STATE" != absent ]; then
  APK_BUNDLE_SHA="$(unzip -p "$APK" assets/index.android.bundle 2>/dev/null | sha256sum | cut -d' ' -f1 || true)"
  if [ -z "$APK_BUNDLE_SHA" ] || [ "$APK_BUNDLE_SHA" = "$(printf '' | sha256sum | cut -d' ' -f1)" ]; then
    die "APK 里没有 assets/index.android.bundle —— 这不是一个带 bundle 的 release 包：$APK"
  fi
  printf '  APK 内 bundle   : %s\n' "$APK_BUNDLE_SHA"
  [ "$APK_BUNDLE_SHA" = "$BUNDLE_SHA_AFTER" ] || die "APK 里的 bundle 与 build/generated 下的不一致：
  APK 内          : $APK_BUNDLE_SHA
  build/generated : $BUNDLE_SHA_AFTER
  → mergeReleaseAssets/packageRelease 没把最新 bundle 打进包（另一种形态的旧包）。"
  printf '  \033[1;32m✓ APK 内的 bundle 与最新构建产物逐字节一致\033[0m\n'
fi

printf '\n\033[1;32m================ RELEASE APK OK ================\033[0m\n'
printf 'APK      : %s\n' "$APK"
printf '大小     : %s\n' "$(du -h "$APK" | cut -f1)"
printf '日志     : %s\n' "$LOG"
printf '安装     : adb install -r "%s"\n' "$APK"
printf '\033[1;32m================================================\033[0m\n'
