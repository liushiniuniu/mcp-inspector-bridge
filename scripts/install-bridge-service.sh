#!/usr/bin/env bash
# 把 cdp-webview-bridge 装成 launchd 常驻服务：登录即起、挂了自动重拉。
#
# 为什么：以前靠 launch.json 的 preLaunchTask 在每次 F5 时现场拉起代理，
# 那套「任务就绪判定 + 就绪超时 + 失败弹窗（仍要调试）」正是"等很久才连上"的来源之一。
# 代理常驻后，F5 就只是一次纯 attach，几十毫秒就能连上。
#
#   bash scripts/install-bridge-service.sh            # 安装并立即启动
#   bash scripts/install-bridge-service.sh uninstall  # 卸载
#
# 注：只想在工作区里自动起代理、不动系统配置，用 .vscode/tasks.json 里
#     runOn:folderOpen 的 cdp-bridge 任务即可，二者选一。
set -euo pipefail

LABEL="com.projects.giv.cdp-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG="$HOME/Library/Logs/cdp-bridge.log"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

if [ "${1:-}" = "uninstall" ]; then
    launchctl unload "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
    pkill -f "scripts/cdp-webview-bridge.js" 2>/dev/null || true
    echo "已卸载 ${LABEL}（plist 已删除，进程已停）"
    exit 0
fi

[ -n "$NODE_BIN" ] || { echo "找不到 node，请先把 node 放进 PATH 或显式 NODE_BIN=/path/to/node"; exit 1; }
mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${NODE_BIN}</string>
        <string>${PKG_DIR}/scripts/cdp-webview-bridge.js</string>
    </array>
    <key>WorkingDirectory</key><string>${PKG_DIR}</string>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>ThrottleInterval</key><integer>3</integer>
    <key>StandardOutPath</key><string>${LOG}</string>
    <key>StandardErrorPath</key><string>${LOG}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
</dict>
</plist>
PLIST_EOF

# 收掉手动/任务拉起的旧实例，避免它占着端口让服务"空转复用"而看不到新日志
pkill -f "scripts/cdp-webview-bridge.js" 2>/dev/null || true
sleep 0.3
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
sleep 0.8

echo "--- 服务状态 ---"
launchctl list | grep -- "$LABEL" || echo "(未出现在 launchctl list，请看日志)"
echo "--- 日志尾部 (${LOG}) ---"
tail -12 "$LOG" 2>/dev/null || true
echo
echo "装好了：VSCode 点「Cocos 插件 · 游戏画面 7457 (attach :9223 走代理)」会直接 attach，不再现场拉任务。"
echo "体检：npm run bridge:doctor"
