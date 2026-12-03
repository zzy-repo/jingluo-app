#!/bin/bash
# 本机（Windows/Git-Bash 或 WSL）用 adb 执行的真机 smoke。
# 用法：device-smoke.sh <路径/attachment-smoke.apk> [serial]
#
# 分级：L2 安装 / L3 运行 / L4 隔离（不联网、不动用户数据、不覆盖鲸落）。
# 只做 install / am start / logcat / dumpsys，不 pull 设备上任何文件。

set -uo pipefail

APK=${1:?usage: device-smoke.sh <apk> [serial]}
PKG=io.jingluo.attachment.smoke
SERIAL=${2:-${ANDROID_SERIAL:-fc987824}}
A="adb -s $SERIAL"

echo "=== 设备 ==="
adb devices -l | grep -E "$SERIAL|List of"
$A wait-for-device

echo
echo "=== L2a 安装前：设备上 jingluo 相关包（只记录，不动它）==="
$A shell pm list packages 2>/dev/null | grep -i jingluo || echo "(无)"

echo
echo "=== L2b 安装（独立包名，不覆盖鲸落）==="
$A install -r "$APK" || { echo "INSTALL_FAILED"; exit 1; }

echo
echo "=== L4a 权限清单（必须看不到 INTERNET）==="
$A shell dumpsys package $PKG 2>/dev/null \
  | grep -iE 'requested permissions|android\.permission\.' | head -10 || echo "(无任何权限)"

echo
echo "=== L2c 安装后：jingluo 包仍在（鲸落未被覆盖）==="
$A shell pm list packages 2>/dev/null | grep -i jingluo || echo "(无)"

echo
echo "=== L3 运行 ==="
$A shell am force-stop $PKG >/dev/null 2>&1
$A logcat -c 2>/dev/null
$A shell am start -W -n $PKG/.MainActivity || { echo "START_FAILED"; exit 1; }
sleep 3
echo "--- logcat (ATTACH_SMOKE) ---"
$A logcat -d -s ATTACH_SMOKE:I AndroidRuntime:E 2>/dev/null | grep -v '^-' | head -40

echo
echo "=== 判据 ==="
echo "LOAD_LIB=OK            类 + .so 链接成功"
echo "ZH_DOCX=OK len>0       中文正例返回正文"
echo "EMPTY=EXPECTED_ERR     empty-input 契约"
echo "TRUNCATED/GARBAGE=EXPECTED_ERR  失败码分档"
echo "（真机通过与否以 logcat 实际输出为准，本脚本不替你判定）"
