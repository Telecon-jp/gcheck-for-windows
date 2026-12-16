#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "  未检测到 Node.js，请先安装 Node.js 18 或更高版本（brew install node 或访问 https://nodejs.org/）"
  echo ""
  read -r -p "按回车键退出..."
  exit 1
fi

echo ""
node "./server.mjs"
echo ""
read -r -p "服务已停止，按回车键关闭窗口..."
