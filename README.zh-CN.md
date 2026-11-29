# Backpack 网格自动驾驶

**[中文](README.zh-CN.md) | [English](README.md)**

自动化管理 Backpack 合约网格：自动分析适合网格的币种、止盈止损换仓、同时最多 4 个网格，附带交易量活动进度追踪与线上状态仪表盘。本机 launchd 每 5 分钟自动巡检；停格清理及身份无法确认时需要人工核对。操作使用 Backpack 网页会话鉴权接口（复用 ego lite 浏览器登录态），不使用任何 API key。

> **📌 账号前提**：Backpack 的合约网格功能**仅对 Bot 类型的子账号开放**——普通子账号没有网格入口，无法被本系统管理。本项目所有网格的创建/停用都发生在 Bot 子账号上；复刻时请用 ego lite 浏览器登录该 Bot 账号，让系统复用它的会话。

分链方向写入、生态继承与切换步骤见[方向快照说明](docs/chain-direction-mailbox.md)。

## 🔴 实盘运行中

这不是回测或模拟盘——策略以真实资金持续运行在 Backpack 永续市场，
下方截图即线上仪表盘的实时画面（权益、网格盈亏、活动进度在巡检后更新）：

<p align="center">
  <a href="https://grid.terryso.dev">
    <img src="docs/dashboard.png" alt="实盘仪表盘截图" width="860">
  </a>
</p>

🔗 **[打开实时仪表盘](https://grid.terryso.dev)**（公开只读，无需登录/密钥；数据上传通道独立密钥保护）

> 📸 上方截图由 `com.backpack-grid-shot` 任务**每天 09:00 自动重拍**线上实况并提交
> （`scripts/capture_dashboard_shot.sh`：ego 截图 → 缩放 1280 宽 → 有变化才 commit+push）。

> ⚠️ 本项目为个人实盘实验记录，不构成投资建议。加密合约交易风险极高，据此操作后果自负。

🎁 想在 Backpack 上试试同类玩法？欢迎用我的推荐链接注册：<https://backpack.exchange/join/suchuanyi>（推荐链接，对你没有额外成本，能支持这个实验继续跑下去）。

## 常用命令

```bash
bash scripts/run_round.sh            # 手动跑一轮完整巡检（入口自锁，与定时轮互斥）
DRYRUN=1 bash scripts/run_round.sh   # 只观察+判定，不动手（同样持锁）
node scripts/analyze.cjs             # 单独看选币排名 Top10
node tests/run.cjs                    # 全量测试（11 套件，430+ 场景，零真实网络）
bash scripts/upload_dashboard.sh     # 手动刷新线上仪表盘数据
```

定时巡检的看板快照通常按 15 分钟间隔上传，调度延迟或失败时可能更久；持仓数量与成本、保护配置和健康状态等已监测字段变化，或方向回执待确认时，会提前上传。手动刷新不受该间隔限制；行情和收益等数据仍可能延迟，共享账户的其他写入也可能耗尽 KV 配额。

定时执行由本机 launchd 承担（巡检每 5 分钟，另有峰值采样 60 秒、采集/核算/研究等任务，
`"$PY_BIN" scripts/install_launch_agents.py --install` 一键生成全部 plist）。
另有 **`com.backpack-grid-keepawake` 常驻防休眠任务**（`caffeinate -i`）：Mac 闲置休眠会停掉整个交易循环
（电池模式闲置定时可能短至 1 分钟），此任务通过 PreventUserIdleSystemSleep 断言保持系统清醒——
显示器仍正常熄灭；卸载该任务即恢复系统默认休眠。**长期挂机建议插电源**（电池模式防休眠会持续耗电）。
`launchctl kickstart gui/$(id -u)/com.backpack.grid-monitor` 可立即触发一轮。

## 每轮巡检做什么

```
observe   4 个会话鉴权 API：网格账本 / 持仓 / 权益 / 账户（~5 秒，数据完整性 fail-loud）
decide    风控闸门（熔断/pending/保护对账）→ 逐格规则（止盈/止损/出界/强平距离）
          → 有风险退出：立即执行，补仓推迟到 phase 2；无风险退出：直接规划补仓
act       风险退出先行执行（停止网格→等仓位平掉→人工核对网格清理），未处理前不创建新格
复核      重新观察并把快照推送到线上仪表盘（best-effort）
```

安全原则：**任何数据不完整、校验失败、状态未知，一律不动手**并报错/通知；
风险退出永远优先于开新仓；所有写操作前先持久化意图（write-ahead），失败可恢复。

## 换仓规则（config.json）

| 参数 | 当前值 | 说明 |
|---|---|---|
| `takeProfitPct` | 5 | 网格盈亏（含资金费，相对投入资金）≥ +5% → 止盈停格 |
| `stopLossPct` | 6 | ≤ -6% → 止损停格；同时是交易所侧原生止损值 |
| `exitBufferPct` | 1 | 价格离开网格区间 1% → 停格 |
| `liqDangerPct` | 12 | 标记价距强平价 <12% → 紧急停格 |
| `maxGrids` / `gridValueUsd` | 4 / 2500 | 最多 4 个中性网格，每格名义 2,500 USD |
| `riskBudgetPct` / `warnDrawdownPct` | 100 / 90 | 组合止损额度预算；账户回撤熔断线 / 预警线（刻意放宽，接受全损姿态） |
| `autoExitsEnabled` | true | 仓位级自动止损止盈总开关（模板缺省 false；以下键均可选） |
| `positionStopLossPct` / `positionTakeProfitPct` | 150 / 150 | 仓位级退出：持仓收益率（浮盈亏÷保证金，含资金费）≤ -150% 止损、≥ +150% 止盈落袋；止盈显式设 0 关闭 |
| `breachDwellMin` / `breachBufferPct` | 10 / 0.5 | 破沿驻留：价格越出区间 ±0.5% 持续 10 分钟才停格（跨轮累计计时，抗单针） |
| `accountFloorUsd` | 0 | 账户保底线（权益 ≤ 值熔断全停并锁死）；0 = 不启用 |
| `minScore` / `minQvol24h` | 5 / 800,000 | 选币及格线与流动性门槛，不达标宁可空仓 |
| `maxPerEcosystem` | 2 | 同生态（Solana 系等，见 `ecosystems` 表）最多 2 格 |

所有百分比口径 =（网格账本盈亏 + 累计资金费）÷ 投入资金。触发后流程：
停止网格 → 等机器人仓位市价平掉 → 人工核对并处理停用网格 → 巡检只读确认 → 重新分析和创建新网格
（创建时即写入原生保护）→ 验证订单挂出 → 复核。

## 风控分层

1. **交易所侧兜底**：每个网格都带原生 `TP=5 / SL=6 / closePositionsOnStop`，即使本机休眠也会触发；创建时写入并读回核验，巡检每轮对账、缺失自动回补（protect），自愈失败自动紧急清理该网格
2. **账户风险预算**：开新格前检查 `Σ存量(投入×实际SL%) + 新格额度 + 缓冲 ≤ 权益×80%`；回撤 ≥40% 禁止新开仓，≥80% 熔断全停并锁死（需人工清 `state/risk.json` 的 `paused`，保留 `peakEquity`）
3. **pendingStop 账本**：停格意图与未知结果持久化；平仓后不按币种自动删除网格，需人工核对并处理，未解决期间禁止新开仓。确定未发送的意图仅本地清理；结果未知不会仅因同市场网格存在而自动停格。无 pending 时，Disabled 且盈亏未越阈值的网格按手动暂停处理；存在停格或建格 pending 时仍独立评估当前仓位止损，显式手动 hold 继续有效
4. **fail-safe**：数据缺失/畸形按"未知"处理（fail-loud），行情故障只跳过价格类规则，零网格是合法状态
5. **缩容补位**：风险预算不够标准格时自动降档（2500→1950→…，50 的倍数、下限 500），空位以合规小规模回补而非空置
6. **峰值细粒度采样**：独立 launchd 任务每 60 秒轻量探测权益，棘轮更新峰值（巡检轮次进行中自动避让）——回撤指标的采样粒度从 15 分钟提升到 1 分钟
7. **仓位级自动退出（auto_exits）**：锚交易所口径的持仓收益率（浮盈亏÷保证金），防被网格面已实现利润掩盖；破沿驻留跨轮计时、tickers 故障时直接读快照价格照常判定。手动 hold 继续有效；pending 不会盲目重放，但当前仓位止损、强平风险和账户熔断仍独立评估

**无仓位 ID 的处理：**有未平仓位却无法确认仓位 ID 时，网格盈亏或出界条件不会自动触发停格，需人工核对；已启用的仓位级止损、强平风险和账户熔断仍独立评估，交易所原生保护按其规则运行。

## 选币逻辑（scripts/analyze.cjs）

拉取全部 USDC 加密永续的 24h/72h/7d K 线，评分 = 震荡度（chop = 价格路径÷净漂移，
24h+72h 双窗平均、上限 20 截尾）× 流动性 − 趋势惩罚 − 资金费惩罚。
过滤：24h 成交量 < `minQvol24h`、美股类合约、已持有市场；评分 < `minScore` 宁可空仓。
网格区间基于近期振幅（6%~30%），格距按震荡路径自适应（0.25%~0.8%），
按交易所 tickSize/minQuantity 取整。另输出"方向性候选"仅供纸上跟踪（不实盘）。

## 交易量活动追踪（Mystery Box）

第四期（campaignId 1015）窗口 2026-10-21 ~ 10-27（UTC，7 天）：档位 10k→1 盒、50k→2 盒、
150k→3 盒、300k→4 盒、600k→5 盒，之后每 500k 一盒、封顶 5.6M/15 盒。原生网格机器人成交计入
（官方排除 API 交易/强平等，官方数据每小时更新）。每轮日志与仪表盘输出进度；
档期/档位/期号单文件维护在 `cloudflare/assets/campaign-history.json`（含历期归档，最新在前）。


## 状态仪表盘（Cloudflare Worker + KV）

巡检每轮退出时 best-effort 上传快照（失败不影响巡检）。线上页面展示权益卡片、
活动进度条、网格卡片、权益曲线、风控/待清理/最近动作状态，60 秒自刷新，移动端适配。

另有公开操作历史页 **`/ops`**：建格/停格决策（含自动触发快筛）、全部成交流水、巡检轮次摘要——
脱敏后经内容哈希门控上传（安静轮零请求），采集状态与新鲜度多口径分开展示。

云端哨兵仍每 5 分钟检查一次。平稳且无状态变化时，KV 状态心跳最多每 30 分钟写一次；
风险触发、快照过期或无效、行情或风险数据失败／不完整、恢复、状态变化及手动触发仍立即写入；快照缺失或无持仓时
仍按原逻辑逐次记录跳过原因。`/api/sentinel` 中的
`lastRunAt` 表示最近一次**已保存**的检查，不代表最近一次实际调度；
`lastPersistedAt` 与 `statusWriteIntervalSeconds` 标识写入时间和心跳间隔。
KV 读取或写入故障仍会使对应调度失败，不会被当作成功。

- 地址：`DASH_URL`（`state/dashboard.env`）；读取公开，无需密钥
- 上传凭证：`DASH_WRITE_TOKEN`（同文件，仅本机持有；泄露即重建并重设 Worker secret）
- 手动刷新数据：`bash scripts/upload_dashboard.sh`
- 重新部署：`PATH=~/.nvm/versions/node/v22.14.0/bin:$PATH bash scripts/deploy_dashboard.sh`（需 wrangler OAuth 登录，本机已有）

## 测试

```bash
node tests/run.cjs   # 全量：11 套件、430+ 场景，零真实网络
```

两层：Layer A 纯逻辑复刻 + 源码金丝雀；Layer B **执行生产源码**——decide.cjs 以
`BG_ROOT` 沙箱 fixture 跑真实流程，act_core.cjs 的 stopGrid 以 mock io 直接执行。
decide 另支持 `BG_TICKERS_FILE`（确定性免网络行情）。改完代码必须全绿再提交。

## 文件清单

```
scripts/   run_round.sh（编排+内核flock自锁） with_lock.py（统一锁包装） risk_write.py（risk.json唯一写通道）
           observe.mjs decide.cjs act.mjs act_core.cjs peak_probe.mjs auto_exits.cjs
           analyze.cjs api.cjs dashboard_data.cjs upload/deploy_dashboard.sh
           collect_history.mjs collect_verified_window.mjs history_store.py ops_data.cjs
cloudflare/ worker.js + dashboard.html + ops.html + wrangler.toml（仪表盘/操作历史 Worker）
tests/     11 个套件（run.cjs 统一入口：regression/acceptance/safety/auto_exits/auto_ui/ops_history 等）
config.json 个人策略参数（gitignored，模板 config.example.json，新机器 cp 后改）
state/     运行时数据（gitignored）：observed/actions/act_results/pending_stops/
           risk/campaign/equity_curve.jsonl/log.md/dashboard.env(密钥)/lock
```

`state/equity_curve.jsonl` 每轮一行权益/盈亏/活动量/回撤记录，是复盘与回测的数据基础。

## 运维手册

| 情况 | 处理 |
|---|---|
| 暂停自动巡检 | 卸载 launchd：`launchctl bootout gui/$(id -u)/com.backpack.grid-monitor`（网格在交易所侧继续运行，原生兜底仍在） |
| 改参数 | 编辑本地 `config.json`（不提交；结构模板见 `config.example.json`，改动结构/新增默认值时同步模板），下一轮生效；改 SL/TP 后对账层会自动把交易所侧拉齐 |
| OBSERVE_FAILED | 多为浏览器登录态失效或数据不完整（fail-loud），重新登录 ego lite 的 Backpack 后下一轮自愈 |
| ACT_FAILED | 读 `state/act_results.json` 定位；`pending_stops.json` 非空表示有未完成意图，结果未知或待核对网格需要人工处理 |
| 熔断恢复 | 修复 `state/risk.json`：保留 `peakEquity`、删除 `paused` 字段 |
| 手动暂停某网格 | 无 pending 时，巡检会保留交易所侧关闭且盈亏未越阈值的网格；存在停格或建格 pending 时，Disabled 状态不能证明是手动暂停，当前仓位止损仍独立评估。显式手动 hold 保持有效；风险退出后仍需人工核对和清理网格 |
| 仪表盘 403 | `state/dashboard.env` 的 DASH_WRITE_TOKEN 与 Worker secret 不一致，重跑 deploy |
| 重启后网站停更（OBSERVE_FAILED / `space not found: N`） | ego 重启后 task space 会丢，需重建：见下方「ego 空间丢失恢复」 |
| 重启后巡检全被 `SKIP: round lock held` | 峰值采样进程卡死占锁：`lsof state/round.lock` 找到进程树杀掉（kill python/bash/ego-browser 三个），锁即释放 |

## ego 空间丢失恢复（症状：网站停更 + `task space not found: N`）

**根因**：ego 会自动回收 **agent（脚本）创建的 task space**——重启、休眠唤醒或日常维护都可能触发回收。
**自愈机制**：三个 ego 使用方（observe / collect_history / collect_verified_window）统一经
`scripts/ego_space.cjs` 按名字解析 `backpack-bot` 空间，**空间被回收时自动重建**——
Backpack 登录 cookies 挂在 profile 上、不随空间消失，重建后无需重新登录。即：空间丢失类停更已自愈，
无需人工处理（首次接入时的唯一一次人工登录除外）。

历史处理流程（备查）：

1. **人工**：在 ego lite 界面新建一个空间（如命名 `backpack-bot`），打开
   `https://backpack.exchange` 并用 **Bot 子账号**登录（登录 cookies 挂 profile，此后空间重建免登录）；
2. AI 侧确认 `config.json` 的 `watch.spaceId` 指向该空间（当前实现已改为按名解析，此键仅存档）；
3. `launchctl kickstart` 验证一轮。

**注意**：人工操作该空间会进入「用户接管」态（agent 命令报 `user has taken control` 暂停），
处理完要收回：派发 `const task = await takeOverTaskSpace(spaceId)`。
**日常纪律**：`backpack-bot` 空间留给自动化，不要在里面手动浏览或关闭它的窗口。
登录探测口径：`page.fetch("https://api.backpack.exchange/wapi/v1/portfolio/collateral")` → 200 已登录 / 401 未登录。
另：重启后 peak_probe 可能卡死并持有 `state/round.lock`（症状：巡检全被 `SKIP: round lock held`），
先 `lsof state/round.lock` 找到进程树杀掉再做上述步骤。

## 已知引擎 quirk

- 同币种"删除后立刻重建"会 enabled 但不铺单；act 创建后验证订单数，不足自动停/启踢活
- 网格限价单也可能 taker 成交（实测 maker 占比 ~97%）；账户费率 4 级 maker 0.016%，
  格距下限 0.25%（第二期活动加密）相对最坏往返成本 ~0.07% 仍有正毛利

## AI 运维 Skill

`skills/backpack-grid-ops/SKILL.md`（skills.sh 规范布局）封装了本项目的
全部运维操作：启动/停止定时巡检、部署仪表盘、跑巡检与测试、故障处理表。AI 会话中
可直接调用；修改后无需重新安装（符号链接实时生效）。agent 目录接线为本机操作（`.zcode/` 已 gitignore）：
`mkdir -p .zcode/skills && ln -sfn ../../skills/backpack-grid-ops .zcode/skills/backpack-grid-ops`
及用户级 `ln -sfn $(pwd)/skills/backpack-grid-ops ~/.agents/skills/backpack-grid-ops`。

## 安全

无 API key、无私钥；交易所操作依赖 ego lite 浏览器会话。全部密钥（仪表盘
DASH_WRITE_TOKEN 等）只存 `state/dashboard.env`，`state/` 整体被 gitignore，仓库可安全推送。

## 2026-10-03 执行与数据契约

- 机器本地解释器路径（Python／Node）统一放在仓库根 `.env`（不提交，模板见 `.env.example`，新机器 `cp .env.example .env` 后修改）；所有 shell 入口自动 source，测试经 `tests/env.cjs` 读取。仓库源码零绝对路径：ego-browser 派发的脚本用 `__BG_ROOT__`／`__PY_BIN__` 占位符，由 `scripts/ego_dispatch.sh` 注入后派发。开发测试使用 Node 22，运行 `npm ci && npm test`。测试禁止网络、直接执行生产核心和完整 act／runner 的模拟 I/O。
- `risk_write.py` 是唯一风险状态写入通道；失败禁开仓，未落盘熔断由 risk_write_pending.json 重放，已有 paused 不自动清除。
- history／research 为独立定时任务；手续费按原始成交 ID 去重并报告覆盖范围，未知资金费不按零打分。
- 公网 API（tickers/K 线等）由 Node 直连时需显式代理：`.env` 的 `BG_PROXY`（Node 不读系统代理），未配置则直连向后兼容。
- 首页「核算窗口净收益」为认证口径：窗口内每笔入金/出金/平台奖励都须人工登记 `state/attribution_ledger.json`（归属哪个子账户、金额），否则该指标诚实停在「待核对」。
- `run_events.jsonl` 记录确认事件，旧计划日志不再作为实盘换仓次数；权益变化不直接称作策略收益。完整归因需精确基线时间及核对过的现金流等导出，导入说明见 docs/project-review-2026-10-02.md。
- 首页由 Workers Static Assets 提供；API 免费额度耗尽时显示注明时间的部署快照，动态接口需额度重置后恢复。上传成功后会读回确认，运输结果记录 dashboard_upload.json。
- 可复现的任务配置：`"$PY_BIN" scripts/install_launch_agents.py --install`（PY_BIN 来自 `.env`），仅写 plist，不会启动服务；RunAtLoad=false；launchd PATH 由 `.env` 的 NODE_BIN 推导。
- 详细完成／待验收状态：[修复与验收文档](docs/project-review-2026-10-02.md)。

## 支持

如果这个项目对你有帮助，欢迎通过推荐链接注册 Backpack：<https://backpack.exchange/join/suchuanyi>（推荐链接，对你无额外成本）。
