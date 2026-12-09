#!/usr/bin/env bash
# 1.7.0 全量回归批次跑批器（QA-170 自建）
# 用法：bash tests/run-reg-batch.sh <批次名> <脚本名1> <脚本名2> ...
# 每脚本单独日志到 tests/logs/reg-<name>.log，超时 300s 记为 TIMEOUT，不阻断整批。
set -u
EXE_ABS="C:/Users/1/WorkBuddy/spaces/2026_12_06_03-58-59/taleweaver/src-tauri/target/release/TaleWeaver.exe"
BATCH="$1"; shift
SUMMARY="tests/logs/reg-summary-${BATCH}.log"
: > "$SUMMARY"
for s in "$@"; do
  log="tests/logs/reg-${s}.log"
  echo "########## ${s} $(date +%H:%M:%S)" | tee -a "$SUMMARY"
  # 4 个默认取 defaultExe 的脚本必须显式传 buildExe 绝对路径
  case "$s" in
    qa-ai-fresh-160|qa-help-toggle-160|qa-settings-ui-160|qa-ui-misc-160|qa-legacy-goal-compat)
      timeout 300 node "tests/${s}.mjs" "$EXE_ABS" > "$log" 2>&1
      code=$?
      ;;
    *)
      timeout 300 node "tests/${s}.mjs" > "$log" 2>&1
      code=$?
      ;;
  esac
  case $code in
    0) verdict=PASS ;;
    124) verdict=TIMEOUT ;;
    *) verdict=FAIL ;;
  esac
  echo "${verdict} exit=${code} :: ${s}" | tee -a "$SUMMARY"
  echo "--- 尾部 12 行 ---" | tee -a "$SUMMARY"
  tail -12 "$log" | tee -a "$SUMMARY"
  echo "" | tee -a "$SUMMARY"
done
echo "=== 批次 ${BATCH} 完成 ===" | tee -a "$SUMMARY"