#!/usr/bin/env bash
set -euo pipefail

# 说明：小豆云电脑请直接使用小豆自带的定时任务（由 SKILL.md 自动配置执行 tick --due --drain --json）。
# 本脚本仅作为裸 Linux 服务器的可选辅助工具，用于给 bin/pradar 加执行权限及可选写入本地 cron。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_PATH="${SCRIPT_DIR}/bin/pradar"
CRON_TAG="# pradar-auto-tick"

if [[ "${1:-}" == "--uninstall" ]]; then
  if command -v crontab >/dev/null 2>&1; then
    (crontab -l 2>/dev/null | grep -v "${CRON_TAG}" || true) | crontab - || true
  fi
  echo "已清理本地定时任务。"
  exit 0
fi

PY_BIN="$(command -v python3 || true)"
[[ -n "${PY_BIN}" ]] || { echo "缺少 python3"; exit 1; }
chmod +x "${BIN_PATH}" || true

if command -v crontab >/dev/null 2>&1 && (pgrep -x cron >/dev/null 2>&1 || pgrep -x crond >/dev/null 2>&1 || [[ -f /var/run/crond.pid || -f /run/crond.pid ]]); then
  (crontab -l 2>/dev/null | grep -v "${CRON_TAG}" || true; echo "*/30 * * * * \"${PY_BIN}\" \"${BIN_PATH}\" tick --due >/dev/null 2>&1 ${CRON_TAG}") | crontab - 2>/dev/null || true
  echo "已配置每 30 分钟静默采集（推送需由宿主定时调用 tick --due --drain）。"
fi
"${PY_BIN}" "${BIN_PATH}" doctor --offline
echo "准备就绪，直接向小豆查商品或发链接即可使用。"
