#!/bin/bash
# launchd 入口：以内核 flock 互斥执行一轮巡检（持有者死亡自动释放，无陈旧锁接管路径）
cd "$(dirname "$0")/.."
if [ -f .env ]; then . ./.env; fi
# launchd gives a minimal PATH: node lives in the NODE_BIN dir, ego-browser in ~/.local/bin
export PATH="${NODE_BIN:+$(dirname "$NODE_BIN"):}$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
export BG_ROOT="$PWD"
# 跨任务看门狗：peak_probe 挂死时 launchd 不会重启该任务（StartInterval 单实例语义），
# peak_probe.sh 内的自愈看门狗永远没机会执行——11-04 事故：探针撞上 ego 重启窗口挂死
# 2.4h、round.lock 被占、巡检全 SKIP、网站停更。monitor 每 15 分钟独立触发且不受 peak
# 状态影响，在这里清理存活超过 180 秒的残留探针树（健康采样只占几十秒）。
for pid in $(pgrep -f 'ego_dispatch[.]sh scripts/peak_probe' 2>/dev/null); do
  # macOS ps 无 etimes（秒数）关键字，只有 etime（[[dd-]hh:]mm:ss）；11-14 事故：
  # etimes 报错吐出关键字清单，条件永假，看门狗杀不掉挂死探针、round.lock 被占 6h+
  el=$(ps -p "$pid" -o etime= 2>/dev/null | tr -d ' ')
  secs=$(printf '%s' "$el" | awk -F'[-:]' 'NF>0 && $1 ~ /^[0-9]+$/ {s=0; for(i=1;i<=NF;i++) s=s*60+$i; print s}')
  if [ -n "$secs" ] && [ "$secs" -gt 180 ]; then
    echo "$(date '+%F %T') stale probe tree pid $pid (${secs}s) — killing (monitor watchdog)"
    pkill -TERM -P "$pid" 2>/dev/null
    kill "$pid" 2>/dev/null
  fi
done
# --wait 45：与每分钟的峰值探测共用同一把锁；探测采样只占几十秒，等它收尾
# 即可不丢轮次。轮次自身耗时长，后来的调用（--wait 45 超时）跳过不排队。
# 自适应节流（2026-12-05 用户拍板）：trail 站岗期（有仓位收益 >=10% 武装）巡检
# 提频到 1 分钟——回撤锁定检测粒度决定落袋贴近峰值的程度；无站岗时保持 5 分钟
# 节流（纯本地文件判断，零 API 开销）。应急通道不受节流限制：pending_stops 非
# 空或 risk 熔断时始终放行（紧急退出不因节流延迟）。
TRAIL_FILE="$PWD/state/trail_peak.json"
ARMED=0
if [ -f "$TRAIL_FILE" ]; then
  ARMED=$("${PY_BIN:-python3}" -c "import json;print(1 if (json.load(open('$TRAIL_FILE')).get('markets') or {}) else 0)" 2>/dev/null || echo 0)
fi
if [ "$ARMED" != "1" ]; then
  PENDING_FILE="$PWD/state/pending_stops.json"
  RISK_FILE="$PWD/state/risk.json"
  EMERGENCY=0
  if [ -s "$PENDING_FILE" ]; then EMERGENCY=$("${PY_BIN:-python3}" -c "import json;print(1 if json.load(open('$PENDING_FILE')) else 0)" 2>/dev/null || echo 0); fi
  if [ "$EMERGENCY" != "1" ] && [ -f "$RISK_FILE" ]; then
    EMERGENCY=$("${PY_BIN:-python3}" -c "import json;r=json.load(open('$RISK_FILE'));print(1 if r.get('paused') else 0)" 2>/dev/null || echo 0)
  fi
  if [ "$EMERGENCY" != "1" ]; then
    LAST="$PWD/state/last_round_status"
    if [ -f "$LAST" ]; then
      AGE=$(( $(date +%s) - $(stat -f %m "$LAST") ))
      if [ "$AGE" -lt 290 ]; then
        echo "adaptive skip: not trail-armed, ${AGE}s < 290s since last round"
        exit 0
      fi
    fi
  fi
fi
exec "${PY_BIN:-python3}" scripts/with_lock.py --wait 45 bash scripts/run_round.sh
