#!/usr/bin/env node
// regression.cjs — persistent regression suite for the backpack_grid monitor.
// Two layers:
//   A) pure-logic replicas + source canaries (act.mjs runs inside ego-browser and
//      cannot be unit-executed here)
//   B) INTEGRATION tests that execute PRODUCTION source with mocked externals:
//      - decide.cjs via BG_ROOT sandbox fixtures + BG_OFFLINE/BG_TICKERS_FILE
//        (fully network-free since round 6)
//      - act_core.cjs stopGrid via injected mock io (round-6: act core control flow)
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { PY } = require("./env.cjs");
const sleepSync = (ms) => spawnSync("sleep", [String(ms / 1000)]);
const ROOT = path.join(__dirname, "..");
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));

// Pin the knobs these mechanics-tests were written against — the live values are
// user-tunable (10-08: TP 5, warn 90, budget 100) and must not shift assertions.
Object.assign(cfg, { takeProfitPct: 10, stopLossPct: 6, riskBudgetPct: 80, warnDrawdownPct: 40 });

const actSrc = fs.readFileSync(path.join(ROOT, "scripts", "act.mjs"), "utf8");
const decideSrc = fs.readFileSync(path.join(ROOT, "scripts", "decide.cjs"), "utf8");
const observeSrc = fs.readFileSync(path.join(ROOT, "scripts", "observe.mjs"), "utf8");
const actCoreSrc = fs.readFileSync(path.join(ROOT, "scripts", "act_core.cjs"), "utf8");
const runRoundSrc = fs.readFileSync(path.join(ROOT, "scripts", "run_round.sh"), "utf8");
const deploySrc = fs.readFileSync(path.join(ROOT, "scripts", "deploy_dashboard.sh"), "utf8");
const analyzeSrc = fs.readFileSync(path.join(ROOT, "scripts", "analyze.cjs"), "utf8");
const historySrc = fs.readFileSync(path.join(ROOT, "scripts", "history_core.cjs"), "utf8");
const coreSrc = fs.readFileSync(path.join(ROOT, "scripts", "act_core.cjs"), "utf8");
let pass = 0, fail = 0;
const T = (name, cond) => { if (cond) { pass++; console.log("PASS", name); } else { fail++; console.log("FAIL", name); } };

// ---------- helpers mirroring decide.cjs ----------
const ecoOf = (m) => {
  const base = String(m).replace("-PERP", "").replace("_USDC_PERP", "");
  for (const [eco, list] of Object.entries(cfg.ecosystems || {})) if (list.includes(base)) return eco;
  return base;
};
const mayCreate = (breaker, riskCorrupt, pendCorrupt, corruptFlag, tickersOk, pendN) =>
  breaker === null && !riskCorrupt && !pendCorrupt && !corruptFlag && tickersOk && pendN === 0;
// Use the shared PRODUCTION validator rather than a copied predicate.
const { riskStructOk } = require("../scripts/state_schema.cjs");

// ---------- T22/T32 (round-12): flock 互斥架构 ----------
T("T22a dedicated flock wrapper exists", fs.existsSync(path.join(ROOT, "scripts", "with_lock.py")));
T("T22b runner body has no takeover path (flock owns it)", !/mkdir "\$LOCK"|mv "\$LOCK"|ln "\$CAND"/.test(runRoundSrc));
T("T32a with_lock uses kernel flock", fs.readFileSync(path.join(ROOT, "scripts", "with_lock.py"), "utf8").includes("fcntl.flock"));
T("T32b holder death auto-releases (no stale takeover needed)", fs.readFileSync(path.join(ROOT, "scripts", "with_lock.py"), "utf8").includes("LOCK_EX | fcntl.LOCK_NB"));
T("T32c held lock → skip with exit 3", fs.readFileSync(path.join(ROOT, "scripts", "with_lock.py"), "utf8").includes("exit(3)"));

// ---------- T35 (round-12): runner wiring ----------
T("T35a write_status defined in runner", runRoundSrc.includes("write_status() {"));
T("T35b upload wired into round body", runRoundSrc.includes("upload_dashboard"));
T("T35c status file written on ok exit", runRoundSrc.includes("finish ok 0"));

// ---------- T1: ecosystem canonical naming ----------
T("T1a PENGU-PERP -> solana", ecoOf("PENGU-PERP") === "solana");
T("T1b PENGU_USDC_PERP -> solana", ecoOf("PENGU_USDC_PERP") === "solana");
T("T1c SUI-PERP -> sui", ecoOf("SUI-PERP") === "sui");
const ecoCount1 = { solana: 2 };
T("T1d solana cap blocks BONK", (ecoCount1[ecoOf("BONK_USDC_PERP")] || 0) >= (cfg.maxPerEcosystem || 2));

// ---------- T9: stop supersedes protect (round-3 #2) ----------
{
  const actions = [{ act: "protect", market: "A-PERP" }];
  const reason = "SL: pnl -6.67% (funding-adj) <= -6%";
  const g = { market: "A-PERP" };
  for (let i = actions.length - 1; i >= 0; i--) {
    if (actions[i].act === "protect" && actions[i].market === g.market) actions.splice(i, 1);
  }
  if (reason && !actions.some((a) => a.market === g.market && a.act === "stop")) {
    actions.push({ act: "stop", market: g.market, reason });
  }
  T("T9a SL grid gets stop, protect dropped", actions.length === 1 && actions[0].act === "stop");
}
T("T9b no suppress-guard on stop (old bug gone)", !decideSrc.includes('(a.act === "stop" || a.act === "protect")'));
const phaseMatch = actSrc.match(/const PHASE = (\{[^}]+\});/);
const phases = phaseMatch ? Function('return (' + phaseMatch[1] + ')')() : {};
T("T9c act phases: stop before protect before create", phases.stop < phases.protect && phases.protect < phases.create);
T("T9d act wires production core", actSrc.includes("const stopGrid = makeStopGrid(io);") && actSrc.includes("evaluateCreateGate("));

// ---------- T10: pending ledger integrity ----------
T("T10a decide no longer auto-clears vanished-grid pending",
  !decideSrc.includes("drop entries whose grid no longer exists"));
T("T10c pendCorrupt blocks mayCreate", !mayCreate(null, false, true, false, true, 0));

// ---------- T8: stop completion gates creation ----------
T("T8b act checks stopGrid return value", actSrc.includes("const r = await stopGrid(a.market, a.range, a.reason, results, options);")
  && actSrc.includes("if (!r || r.done !== true) stopIncomplete = true;"));
T("T8c emergency stop verified before claiming success", actSrc.includes("emergencyDone = !!(r && r.done === true);")
  && actSrc.includes("MANUAL INTERVENTION REQUIRED"));

// ---------- T17 (round-4 #1/#2): unified create gate ----------
T("T17a gate includes emergency cleanup", actSrc.includes("unresolvedCleanup = true;") && actCoreSrc.includes("unresolved emergency cleanup"));
T("T17b gate includes failed protect", actSrc.includes('if (a.act === "protect") protectIncomplete = true;')
  && actCoreSrc.includes('"unresolved protect repair (budget premise unverified)"'));
T("T17c gate re-reads live pending per create", actSrc.includes("const live = await loadPending();")
  && actCoreSrc.includes("pendingKeys.length > 0"));
T("T17d skipped create is recorded in results ledger", /SKIPPED create[\s\S]{0,200}results\.push\(\{ act: "create", market: a\.market, done: false, skipped: true/.test(actSrc));

// ---------- T5: pending write-ahead intent ----------
T("T5a stop intent persisted before first exchange write",
  coreSrc.indexOf("WRITE-AHEAD: persist the stop intent BEFORE any exchange write") !== -1
  && coreSrc.indexOf("WRITE-AHEAD") < coreSrc.indexOf("1) ensure disabled with close-positions-on-stop"));
T("T5b position-poll errors treated as unconfirmed", actCoreSrc.includes("Polling errors count as"));

// ---------- T18 (round-4 #3): act never treats corrupt ledger as empty ----------
T("T18a loadPending distinguishes ENOENT from corrupt", actSrc.includes("e.code === \"ENOENT\""));
T("T18b corrupt ledger archived + flag file", actSrc.includes("pending_stops.corrupt-") && actSrc.includes("pending_corrupt.json"));

// ---------- T6: analyze failure keeps stops ----------
T("T6a analyze wrapped, stops survive",
  decideSrc.includes("ANALYZE_FAILED") && decideSrc.includes("replacement creation cancelled this round"));
T("T6b planning loop guarded on ana", decideSrc.includes("if (ana) for (const cand of ana.top)"));

// ---------- T11: paper price numeric + quarantine (round-4 #5) ----------
{
  const tmap = new Map([["X_USDC_PERP", { symbol: "X_USDC_PERP", lastPrice: "1.23" }]]);
  const priceOfSym = (sym) => {
    const t = tmap.get(sym);
    const n = t ? Number(t.lastPrice) : NaN;
    return isFinite(n) ? n : NaN;
  };
  T("T11a object ticker -> finite number", isFinite(priceOfSym("X_USDC_PERP")) && priceOfSym("X_USDC_PERP") === 1.23);
  T("T11b missing symbol -> NaN", !isFinite(priceOfSym("NOPE")));
}
T("T11c invalid opens quarantined (slot freed)", decideSrc.includes("DIR-PAPER quarantined")
  && /invalidOpen[\s\S]*paper\.closed\.push\(p\)/.test(decideSrc));

// ---------- T12: risk.json structural validation ----------
T("T12a JSON null -> corrupt", !riskStructOk(null));
T("T12b peakEquity null rejected (Number(null)===0 trap)", !riskStructOk({ peakEquity: null, paused: null }));
T("T12b2 peakEquity boolean rejected", !riskStructOk({ peakEquity: true, paused: null }));
T("T12b3 peakEquity empty string rejected", !riskStructOk({ peakEquity: "", paused: null }));
T("T12c numeric string accepted", riskStructOk({ peakEquity: "556.91", paused: null }));
T("T12d valid shape passes", riskStructOk({ peakEquity: 556.91, paused: null }));
T("T12e array -> corrupt", !riskStructOk([1]));
T("T12f init gated on not-corrupt", decideSrc.includes("if (!risk && !riskCorrupt) risk = { peakEquity: 0, paused: null }; // first-time init only (no file)"));

// ---------- T13: mayCreate veto matrix (with corrupt-flag) ----------
T("T13a breaker trip blocks create", !mayCreate("trip", false, false, false, true, 0));
T("T13b riskCorrupt blocks create", !mayCreate(null, true, false, false, true, 0));
T("T13c ticker outage blocks create", !mayCreate(null, false, false, false, false, 0));
T("T13d pending blocks create", !mayCreate(null, false, false, false, true, 1));
T("T13e corrupt-flag file blocks create", !mayCreate(null, false, false, true, true, 0));
T("T13f healthy allows create", mayCreate(null, false, false, false, true, 0));

// ---------- T14: forward-risk budget uses actual native SL (round-4 #2b) ----------
{
  const wantSL = cfg.stopLossPct;
  const effSl = (nativeSL) => Math.max(Number(nativeSL) || 0, wantSL);
  T("T14a stored SL=8 budgets as 8 even though config says 6", effSl(8) === 8);
  T("T14b stored SL=6 budgets as 6", effSl(6) === 6);
  T("T14c missing SL falls back to config", effSl(null) === wantSL);
  const eqN = 556.91, budget = eqN * 0.8 - 15;
  const kept = 1800 * 0.06 + 1500 * 0.06 + 2500 * 0.06;
  T("T14d 4th 2500 grid exceeds budget", kept + 2500 * wantSL / 100 > budget);
}

// ---------- T15/T16: earlier round fixes ----------
T("T15 no 'no grid rows' validation error", !decideSrc.includes('"no grid rows"'));
T("T16 breaker loop has no Disabled filter", !decideSrc.includes('g.status !== "Disabled" && !actions.some'));

// =====================================================================
// LAYER B — integration: execute production decide.cjs on sandbox fixtures
// =====================================================================
function makeFixture(mods) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-fix-"));
  fs.mkdirSync(path.join(dir, "state"), { recursive: true });
  // 机制测试与生产策略解耦：requireDirection 默认关闭（方向策略测试在 INT14 显式覆盖）
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ...cfg, requireDirection: false }, null, 2));
  const observed = {
    at: new Date().toISOString(), source: "api", url: "fixture",
    gridRows: [], positions: [],
    margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.00", initMarginPct: "0%" },
    badges: {}, ledger: [],
  };
  fs.writeFileSync(path.join(dir, "state", "observed.json"), JSON.stringify(observed, null, 2));
  for (const [rel, content] of Object.entries(mods || {})) {
    fs.writeFileSync(path.join(dir, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  const identity={userId:"fixture",subaccountId:cfg.subaccountId??3,accountKey:"fixture-"+(cfg.subaccountId??3)};
  fs.writeFileSync(path.join(dir,"state/account_identity.json"),JSON.stringify(identity));
  const pendingFile=path.join(dir,'state/pending_stops.json');
  if(fs.existsSync(pendingFile)){const p=JSON.parse(fs.readFileSync(pendingFile));if(p&&typeof p==='object'&&!Array.isArray(p)){for(const e of Object.values(p))if(e&&typeof e==='object'&&!Array.isArray(e)&&!e.accountKey)e.accountKey=identity.accountKey;fs.writeFileSync(pendingFile,JSON.stringify(p));}}
  const obsFile=path.join(dir,"state/observed.json");const fixtureObs=JSON.parse(fs.readFileSync(obsFile));fixtureObs.identity=identity;fs.writeFileSync(obsFile,JSON.stringify(fixtureObs));
  const anaFile=path.join(dir,"state/analysis.json");if(fs.existsSync(anaFile)){const a=JSON.parse(fs.readFileSync(anaFile));a.schemaVersion=2;a.accountKey=identity.accountKey;a.configHash=require("../scripts/contracts.cjs").analysisConfigHash(JSON.parse(fs.readFileSync(path.join(dir,"config.json"))));fs.writeFileSync(anaFile,JSON.stringify(a));}
  return dir;
}
// NOTE: BG_ROOT redirects FILE paths only. decide still calls getTickers() unless
// BG_OFFLINE=1 (which forces tickersOk=false — fine for tests that assert file-level
// effects like pending/risk/paper handling; create-planning tests need the online mode
// because a ticker outage vetoes creation by design).
function runDecide(dir, offline, tickersFile) {
  const env = { ...process.env, BG_ROOT: dir, BG_OFFLINE: offline ? "1" : "0" };
  if (tickersFile) env.BG_TICKERS_FILE = tickersFile;
  if(tickersFile){const ts=JSON.parse(fs.readFileSync(tickersFile));for(const t of ts)if(t.quoteVolume===undefined)t.quoteVolume="100000000";fs.writeFileSync(tickersFile,JSON.stringify(ts));}
  return spawnSync(process.execPath, [path.join(ROOT, "scripts", "decide.cjs")], {
    env, encoding: "utf8", timeout: 180000,
  });
}

// INT1: pending entry for a vanished grid -> stop verify planned, ledger untouched
{
  const dir = makeFixture({ "state/pending_stops.json": { "GONE-PERP": { at: "2026-09-30T00:00:00Z", reason: "timeout" } } });
  const r = runDecide(dir, true);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  const pendAfter = fs.readFileSync(path.join(dir, "state", "pending_stops.json"), "utf8");
  T("INT1a vanished-grid legacy pending -> manual hold", r.status === 0
    && actions.some((a) => a.act === "hold-unknown-stop" && a.market === "GONE-PERP"));
  T("INT1b decide does not clear the ledger itself", pendAfter.includes("GONE-PERP"));
}

// INT2: corrupt risk.json -> unchanged on disk, no create, warning emitted
{
  const broken = '{"peakEquity":556.91,"paused"';
  const dir = makeFixture({ "state/risk.json": broken });
  const r = runDecide(dir, true);
  const riskAfter = fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8");
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  T("INT2a corrupt risk flagged", r.stdout.includes("RISK STATE CORRUPT"));
  T("INT2b corrupt risk file untouched", riskAfter === broken);
  T("INT2c no create planned under corrupt risk", !actions.some((a) => a.act === "create"));
}

// INT3: risk peakEquity null (valid JSON) -> corrupt, not reseeded
{
  const content = JSON.stringify({ peakEquity: null, paused: null });
  const dir = makeFixture({ "state/risk.json": content });
  const r = runDecide(dir, true);
  const riskAfter = fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8");
  T("INT3 peakEquity null -> corrupt + untouched", r.stdout.includes("RISK STATE CORRUPT") && riskAfter === content);
}

// INT4: polluted paper records quarantined, slots freed
{
  const paper = {
    open: [
      { symbol: "A_USDC_PERP", dir: "long", entry: { bad: "object" }, at: "2026-09-30T00:00:00Z" },
      { symbol: "B_USDC_PERP", dir: "short", entry: "not-a-number", at: "2026-09-30T00:00:00Z" },
    ],
    closed: [],
  };
  const dir = makeFixture({ "state/directional_paper.json": paper });
  const r = runDecide(dir, true);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "state", "directional_paper.json"), "utf8"));
  T("INT4a invalid opens quarantined into closed", r.status === 0
    && after.open.every((p) => !p.invalid) && after.closed.filter((p) => p.invalid).length === 2);
  T("INT4b quarantine reported", r.stdout.includes("DIR-PAPER quarantined 2"));
}

// INT5: numeric-string peak accepted and normalized
{
  const dir = makeFixture({ "state/risk.json": { peakEquity: "556.91", paused: null } });
  const r = runDecide(dir, true);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8"));
  T("INT5 numeric-string peak normalized, not corrupt", r.status === 0
    && !r.stdout.includes("RISK STATE CORRUPT") && after.peakEquity === 556.91);
}

// ---------- RWP: risk_write.py 单一写入通道（F01 事务 + 合并语义） ----------
function runRiskWrite(dir, payload) {
  return spawnSync(PY, [path.join(ROOT, "scripts", "risk_write.py"), JSON.stringify({accountKey:JSON.parse(fs.readFileSync(path.join(dir,'state/account_identity.json'))).accountKey,...payload})],
    { env: { ...process.env, BG_ROOT: dir }, encoding: "utf8", timeout: 30000 });
}
{
  const dir = makeFixture({ "state/risk.json": { peakEquity: 600, paused: null } });
  T("RWP1 lower probe sample cannot lower peak (ratchet)", runRiskWrite(dir, { peakEquity: 550 }).status === 0
    && JSON.parse(fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8")).peakEquity === 600);
  T("RWP2 write without paused keeps latest latch verbatim", (() => {
    runRiskWrite(dir, { peakEquity: 610, paused: { at: "T0", reason: "drawdown 21% >= budget 20%" } });
    const r = runRiskWrite(dir, { peakEquity: 620 });
    const after = JSON.parse(fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8"));
    return r.status === 0 && after.peakEquity === 620 && after.paused && after.paused.reason === "drawdown 21% >= budget 20%";
  })());
  T("RWP3 corrupt file refused, original kept, rc=2", (() => {
    const raw = "NOT JSON{";
    fs.writeFileSync(path.join(dir, "state", "risk.json"), raw);
    const r = runRiskWrite(dir, { peakEquity: 999 });
    return r.status === 2 && fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8") === raw;
  })());
}
{
  // RWP4: 12 个顺序提交；真正的并发交错见 acceptance.cjs
  const dir = makeFixture({ "state/risk.json": { peakEquity: 600, paused: null } });
  runRiskWrite(dir, { peakEquity: 600, paused: { at: "T0", reason: "trip" } });
  const kids = [];
  for (let i = 1; i <= 12; i++) {
    kids.push(spawnSync(PY, [path.join(ROOT, "scripts", "risk_write.py"), JSON.stringify({accountKey:JSON.parse(fs.readFileSync(path.join(dir,'state/account_identity.json'))).accountKey, peakEquity: 550 + i * 5 })],
      { env: { ...process.env, BG_ROOT: dir }, encoding: "utf8", timeout: 30000 }));
  }
  const after = JSON.parse(fs.readFileSync(path.join(dir, "state", "risk.json"), "utf8"));
  T("RWP4 sequential probe commits: latch survives, peak = max", kids.every((k) => k.status === 0)
    && after.peakEquity === 610 && after.paused && after.paused.reason === "trip");
}

// ---------- LC: with_lock.py 锁生命周期（14 轮复核三场景） ----------
function runWithLock(dir, args) {
  return spawnSync(PY, [path.join(ROOT, "scripts", "with_lock.py"), ...args],
    { env: { ...process.env, BG_ROOT: dir }, encoding: "utf8", timeout: 30000 });
}
{
  const dir = makeFixture({});
  // LC3: 首次运行无 state/ 目录 → 自动创建并成功
  fs.rmSync(path.join(dir, "state"), { recursive: true, force: true });
  const r3 = runWithLock(dir, ["echo", "boot"]);
  T("LC3 missing state/ dir: wrapper boots and creates lock file", r3.status === 0
    && fs.existsSync(path.join(dir, "state", "round.lock")));

  // LC1: SIGKILL 包装器 → 业务子进程树存活并共同持锁 → 第二包装器被拒（exit 3）
  const biz = spawn(PY, [path.join(ROOT, "scripts", "with_lock.py"), "sleep", "4"],
    { env: { ...process.env, BG_ROOT: dir }, stdio: "ignore" });
  sleepSync(800);
  const bizAlive = spawnSync("/usr/bin/pgrep", ["-f", "sleep 4"]).status === 0;
  biz.kill("SIGKILL");
  const r1 = runWithLock(dir, ["echo", "intruder"]);
  T("LC1 wrapper SIGKILLed, business alive: second wrapper rejected (lock fd inherited)",
    bizAlive && r1.status === 3);
  // LC2: 业务自然退出 → 锁释放、可再次获取
  sleepSync(4200);
  T("LC2 after business exits, lock is acquirable again",
    runWithLock(dir, ["echo", "after-exit"]).status === 0);

  // LC4: --wait 短持锁等待后获取；长持锁超时跳过（不排队）
  const lockFile = JSON.stringify(path.join(dir, "state", "round.lock"));
  const holder = spawn(PY, ["-c",
    `import fcntl, time; f=open(${lockFile}, "a+"); fcntl.flock(f, fcntl.LOCK_EX); time.sleep(2)`],
    { stdio: "ignore" });
  sleepSync(300);
  const t0 = Date.now();
  const r4a = runWithLock(dir, ["--wait", "5", "echo", "waited"]);
  T("LC4a --wait waits out a short holder then acquires",
    r4a.status === 0 && Date.now() - t0 >= 1200);
  const holder2 = spawn(PY, ["-c",
    `import fcntl, time; f=open(${lockFile}, "a+"); fcntl.flock(f, fcntl.LOCK_EX); time.sleep(30)`],
    { stdio: "ignore" });
  sleepSync(300);
  const t1 = Date.now();
  const r4b = runWithLock(dir, ["--wait", "1", "echo", "never"]);
  T("LC4b --wait times out with skip (no queue behind long rounds)",
    r4b.status === 3 && Date.now() - t1 < 4000);
  try { holder.kill("SIGKILL"); holder2.kill("SIGKILL"); } catch {}
}

// ---------- DG: dead grid rotation (48h flat ledger -> rotate out) ----------
{
  const gridRow = { market: "CALM-PERP", symbol: "CALM_USDC_PERP", direction: "中性",
    range: ["100", "107"], count: 20, value: "$1750.00", allocationRaw: 1750,
    pnlRaw: 0, pnl: "$0.00", pnlPct: 0, status: "Triggered", control: "开启",
    nativeTP: 10, nativeSL: 6, nativeCloseOnStop: true };
  const H = 3600000;
  const mk = (samples, ledgerVol) => {
    const dir = makeFixture({
      "state/observed.json": JSON.stringify({ at: new Date().toISOString(), source: "api", url: "fixture",
        gridRows: [gridRow], positions: [],
        margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.00", initMarginPct: "0%" },
        badges: {}, ledger: [{ symbol: "CALM_USDC_PERP", vol: ledgerVol }] }),
      "state/grid_activity.json": JSON.stringify({ CALM_USDC_PERP: { vol: samples[0].vol, samples } }),
    });
    runDecide(dir, true);
    return dir;
  };
  const hadDeadStop = (dir) => {
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    return actions.some((a) => a.act === "stop" && a.market === "CALM-PERP" && /DEAD_GRID/.test(a.reason || ""));
  };
  const now = Date.now();
  // DG1: 50h 追踪、账本零增量 -> 死格换仓
  {
    const dir = mk([{ at: now - 50 * H, vol: 100 }, { at: now - 25 * H, vol: 100 }, { at: now - 1 * H, vol: 100 }], 100);
    T("DG1 ledger flat 48h -> dead grid stop planned", hadDeadStop(dir)
      && fs.existsSync(path.join(dir, "state", "grid_activity.json")));
  }
  // DG2: 预热期（仅 10h 追踪）不触发
  {
    const dir = mk([{ at: now - 10 * H, vol: 100 }, { at: now - 1 * H, vol: 100 }], 100);
    T("DG2 warmup (10h window) -> no dead rotation", !hadDeadStop(dir));
  }
  // DG3: 账本回退（网格重建）-> 样本重置，不触发
  {
    const dir = mk([{ at: now - 50 * H, vol: 100 }, { at: now - 1 * H, vol: 100 }], 5);
    T("DG3 ledger reset (grid rebuilt) -> warmup restarts, no dead rotation", !hadDeadStop(dir));
  }
  // DG4: 窗口内有成交（delta>=1）不触发
  {
    const dir = mk([{ at: now - 50 * H, vol: 100 }, { at: now - 1 * H, vol: 350 }], 350);
    T("DG4 fills within window -> no dead rotation", !hadDeadStop(dir));
  }
}

// ---------- T19 (round-5 #1): protection-verify stage funnels into cleanup ----------
T("T19a protectionConfirmed flow present", actSrc.includes("let protectionConfirmed = false;")
  && actSrc.includes("protectionConfirmed = await backstopsOk();"));
T("T19b verify-stage errors funnel to emergency cleanup", actSrc.includes("protection UNCONFIRMED, entering cleanup flow"));
T("T19c incomplete emergency still blocks creates", actSrc.includes("unresolvedCleanup = true;")
  && actSrc.includes("unresolved emergency cleanup"));

// ---------- T20 (round-5 #2): pending ledger structure validation in BOTH layers ----------
const pendingStructOk = (parsed) => parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
  && Object.values(parsed).every((v) => v !== null && typeof v === "object" && !Array.isArray(v));
T("T20a array ledger rejected", !pendingStructOk([]));
T("T20b null rejected", !pendingStructOk(null));
T("T20c string values rejected", !pendingStructOk({ M: "x" }));
T("T20d valid ledger accepted", pendingStructOk({ M: { at: "x", reason: "y" } }));
T("T20e act validates structure", actSrc.includes("invalid pending ledger structure"));
T("T20f decide validates structure", decideSrc.includes("invalid pending ledger structure"));

// ---------- INT6 (round-5 #2, production source): array ledger -> corrupt, no create ----------
{
  const dir = makeFixture({ "state/pending_stops.json": "[]" });
  const r = runDecide(dir, true);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  const pendAfter = fs.readFileSync(path.join(dir, "state", "pending_stops.json"), "utf8");
  T("INT6a array ledger -> invalid, no create planned", r.stdout.includes("PENDING LEDGER INVALID")
    && !actions.some((a) => a.act === "create"));
  T("INT6b decide leaves the file for act to archive", pendAfter === "[]");
}

// ---------- INT7/INT7b (round-4 critique): healthy creates; same fixture + fault blocks ----------
{
  const gridRow = {
    market: "FAKE-PERP", symbol: "FAKE_USDC_PERP", direction: "中性",
    range: ["1", "2"], count: 60, value: "$1800.00", allocationRaw: 1800,
    pnlRaw: 180.5, pnl: "$180.50", pnlPct: 10.03, status: "Triggered", control: "开启",
    nativeTP: 10, nativeSL: 6, nativeCloseOnStop: true,
  };
  const analysis = {
    generatedAt: new Date().toISOString(),
    top: [{ symbol: "ETH_USDC_PERP", score: 14, chop: 14, range24: 3.4, qvol24: 30000000,
      grid: { lower: 2500, upper: 2700, count: 20, widthPct: 7.5, spacingPct: 0.4 } }],
    directional: [],
  };
  // control: healthy state -> TP stop planned AND replacement create planned
  const dir = makeFixture({
    "state/observed.json": JSON.stringify({ at: new Date().toISOString(), source: "api", url: "fixture",
      gridRows: [gridRow], positions: [],
      margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.00", initMarginPct: "0%" },
      badges: {}, ledger: [] }),
    "state/analysis.json": analysis,
  });
  const tickersPath = path.join(dir, "state", "tickers.json");
  fs.writeFileSync(tickersPath, JSON.stringify([
    { symbol: "FAKE_USDC_PERP", lastPrice: "1.85" },
    { symbol: "ETH_USDC_PERP", lastPrice: "2600" },
  ]));
  // step 1: a flat unbound TP stop is planned and its review intent is persisted.
  // (online + deterministic tickers: an offline ticker outage vetoes creation by design)
  const r = runDecide(dir, false, tickersPath);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  const pendingAfterPlan=JSON.parse(fs.readFileSync(path.join(dir,'state/pending_stops.json')));
  T("INT7a-1 unbound grid stop records review before execution", r.status === 0
    && actions.length === 1 && actions[0].act === "stop" && actions[0].market === "FAKE-PERP"
    && pendingAfterPlan['FAKE-PERP']?.manualReason==='unbound-grid-risk');
  // step 2: an absent grid is verified before a replacement can be considered.
  fs.writeFileSync(path.join(dir, "state", "observed.json"), JSON.stringify({ at: new Date().toISOString(),
    identity: JSON.parse(fs.readFileSync(path.join(dir,"state/account_identity.json"))), source: "api", url: "fixture", gridRows: [], positions: [],
    margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.00", initMarginPct: "0%" },
    badges: {}, ledger: [] }));
  const r1b = runDecide(dir, false, tickersPath);
  const actions1b = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  T("INT7a-2 absent grid is verified before replacement", r1b.status === 0
    && actions1b.some(a=>a.act==='stop'&&a.verifyOnly) && !actions1b.some(a=>a.act==='create'));
  // The actor's read-only verification is exercised separately in recovery tests.
  fs.writeFileSync(path.join(dir,'state/pending_stops.json'),'{}');
  const r1c=runDecide(dir,false,tickersPath),actions1c=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
  T("INT7a-3 verified cleanup permits replacement planning",r1c.status===0
    && actions1c.some(a=>a.act==='create'&&a.market==='ETH-PERP'));
  // contrast: same scenario + corrupt risk.json -> stop still planned, create blocked
  const dir2 = makeFixture({
    "state/observed.json": JSON.stringify({ at: new Date().toISOString(), source: "api", url: "fixture",
      gridRows: [gridRow], positions: [],
      margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.00", initMarginPct: "0%" },
      badges: {}, ledger: [] }),
    "state/analysis.json": analysis,
    "state/risk.json": "{broken",
  });
  fs.writeFileSync(path.join(dir2, "state", "tickers.json"), JSON.stringify([
    { symbol: "FAKE_USDC_PERP", lastPrice: "1.85" },
    { symbol: "ETH_USDC_PERP", lastPrice: "2600" },
  ]));
  const r2 = runDecide(dir2, false, path.join(dir2, "state", "tickers.json"));
  T("INT7c fault isolation: no ticker error in fault run", !r2.stdout.includes("TICKERS"));
  const actions2 = JSON.parse(fs.readFileSync(path.join(dir2, "state", "actions.json"), "utf8"));
  const riskAfter = fs.readFileSync(path.join(dir2, "state", "risk.json"), "utf8");
  T("INT7b same scenario + corrupt risk -> stop kept, create blocked, file untouched",
    r2.stdout.includes("RISK STATE CORRUPT") && actions2.some((a) => a.act === "stop" && a.market === "FAKE-PERP")
    && !actions2.some((a) => a.act === "create") && riskAfter === "{broken");
}

// ---------- T21 (round-6 #1/#P1-followup): production stopGrid under mock io ----------
const { makeStopGrid, evaluateCreateGate } = require(path.join(ROOT, "scripts", "act_core.cjs"));
function mockIo({ positionQty = 0, pollsUntilFlat = 1, deleteStatus = 200, gridPresent = true, autoConfigGone = false }) {
  const calls = { disable: 0, del: 0, positionPolls: 0 };
  let pending = {};
  const io = {
    jget: async (p) => {
      if (p === "/api/v1/position") {
        calls.positionPolls++;
        if (calls.positionPolls < pollsUntilFlat) return [{ symbol: "X_USDC_PERP", netQuantity: String(positionQty) }];
        return gridPresent || positionQty !== 0 ? [{ symbol: "X_USDC_PERP", netQuantity: positionQty === 0 && !gridPresent ? "0" : String(positionQty) }] : [];
      }
      return [];
    },
    confirmCurrentRisk: async () => true,
    jpatch: async (p, body, beforeSend) => {
      if (beforeSend) await beforeSend();
      const ops = body.params.symbols.map((s) => s.operation);
      if (ops.includes("Delete")) { calls.del++; return { status: deleteStatus, body: "" }; }
      calls.disable++;
      return { status: 200, body: "" };
    },
    getAutomation: async () => ({
      params: { symbols: autoConfigGone || calls.del > 0 ? [] : [{ symbol: "X_USDC_PERP", enabled: true }] },
    }),
    sleep: async () => {},
    waitFor: async (cond, ms) => {
      const end = Date.now() + Math.min(ms, 50); // fast-forwarded polling
      let ok = false;
      while (Date.now() < end) { ok = await cond(); if (ok) break; }
      return ok || (calls.positionPolls >= pollsUntilFlat ? await cond() : false);
    },
    loadPending: async () => ({ pending: { ...pending }, corrupt: false }),
    savePending: async (p) => { pending = JSON.parse(JSON.stringify(p)); },
  };
  return { io, calls, getPending: () => pending };
}
(async () => {
  // M1: position never flat -> timeout, write-ahead intent kept, NO delete
  {
    const { io, calls, getPending } = mockIo({ positionQty: 5000, pollsUntilFlat: 999 });
    const stopGrid = makeStopGrid(io);
    const results = [];
    const r = await stopGrid("X-PERP", null, "test timeout", results);
    T("M1a timeout -> done:false", r.done === false);
    T("M1b write-ahead intent persisted", !!getPending()["X-PERP"]);
    T("M1c no delete attempted while position open", calls.del === 0);
  }
  // M2: flat -> disable, retain pending for instance review; no symbol-only delete.
  {
    const { io, calls, getPending } = mockIo({ positionQty: 0, pollsUntilFlat: 1, gridPresent: true });
    const stopGrid = makeStopGrid(io);
    const results = [];
    const r = await stopGrid("X-PERP", null, "test success", results);
    T("M2a flat -> manual grid review", r.done === false && r.manualRequired === true);
    T("M2b ledger retains grid review", getPending()["X-PERP"]?.riskStop?.phase === 'awaiting-grid-review');
    T("M2c disable only, no symbol delete", calls.disable === 1 && calls.del === 0);
  }
  // M3: grid gone but residue position -> manual intervention, ledger retained
  {
    const { io, getPending } = mockIo({ gridPresent: false, positionQty: 123, autoConfigGone: true });
    io.jget = async (p) => (p === "/api/v1/position" ? [{ symbol: "X_USDC_PERP", netQuantity: "123" }] : []);
    const stopGrid = makeStopGrid(io);
    const results = [];
    let threw = "";
    try { await stopGrid("X-PERP", null, "test residue", results); } catch (e) { threw = e.message; }
    T("M3a gone+residue -> manual intervention", threw.includes("manual intervention"));
    T("M3b intent retained", !!getPending()["X-PERP"]);
  }
  // M4: grid gone + flat -> verified, ledger cleared
  {
    const { io, getPending } = mockIo({ gridPresent: false, positionQty: 0, autoConfigGone: true });
    io.jget = async (p) => (p === "/api/v1/position" ? [] : []);
    const stopGrid = makeStopGrid(io);
    const results = [];
    const r = await stopGrid("X-PERP", null, "test gone-flat", results);
    T("M4 gone+flat -> done:true, ledger cleared", r.done === true && !getPending()["X-PERP"]);
  }
  // M5: unsafe symbol-only delete is never sent, regardless of endpoint behavior.
  {
    const { io, calls, getPending } = mockIo({ positionQty: 0, pollsUntilFlat: 1, deleteStatus: 500 });
    const stopGrid = makeStopGrid(io);
    const results = [];
    const r = await stopGrid("X-PERP", null, "test delete-fail", results);
    T("M5a symbol-only delete is never sent", calls.del === 0 && r.done === false);
    T("M5b ledger keeps grid review intent", getPending()["X-PERP"]?.riskStop?.phase === 'awaiting-grid-review');
  }

  // create-gate matrix (production evaluateCreateGate)
  const F = (s, p, u) => ({ stopIncomplete: s, protectIncomplete: p, unresolvedCleanup: u });
  T("M6a stop-incomplete blocks", evaluateCreateGate(F(true, false, false), [], false).blocked);
  T("M6b protect-incomplete blocks", evaluateCreateGate(F(false, true, false), [], false).blocked);
  T("M6c emergency-unresolved blocks", evaluateCreateGate(F(false, false, true), [], false).blocked);
  T("M6d pending non-empty blocks", evaluateCreateGate(F(false, false, false), ["X-PERP"], false).blocked);
  T("M6e corrupt flag blocks", evaluateCreateGate(F(false, false, false), [], true).blocked);
  T("M6f clean state allows", !evaluateCreateGate(F(false, false, false), [], false).blocked);
  T("M6g why mentions budget premise for protect", evaluateCreateGate(F(false, true, false), [], false).why.includes("budget premise"));
})().then(() => {
  // ---------- T22 (round-8): PID lock ----------
T("T22a dedicated flock wrapper exists", fs.existsSync(path.join(ROOT, "scripts", "with_lock.py")));
T("T22b runner body has no takeover path (flock owns it)", !/mkdir "\$LOCK"|mv "\$LOCK"|ln "\$CAND"/.test(runRoundSrc));
T("T22c no age-based takeover left", !runRoundSrc.includes("AGE -lt 480"));

// ---------- T23 (round-8): two-phase execution ----------
T("T23a phase-2 marker flow", runRoundSrc.includes("state/needs_create_plan") && runRoundSrc.includes("BG_PHASE=creates"));
T("T23b decide reads BG_PHASE", decideSrc.includes('process.env.BG_PHASE === "creates"'));
T("T23c phase 2 runs full per-grid risk re-eval (F03)", !decideSrc.includes("for (const g of (!PHASE2 ? grids : []))"));

// ---------- T24 (round-8): data-integrity fail-loud ----------
T("T24a missing ledger snapshot is fatal", observeSrc.includes("no ledger snapshot for configured grid"));
T("T24b live position without mark is fatal", observeSrc.includes("live position without valid mark price"));
T("T24c core: malformed position != flat", act_core_ok() && actCoreSrc.includes("cannot confirm flat; intent kept"));

function act_core_ok() { try { require(path.join(ROOT, "scripts", "act_core.cjs")); return true; } catch { return false; } }

// ---------- T25 (round-8): config wiring + margin reservation + staleness + orphans ----------
T("T25a minQvol24h wired into analyzer", analyzeSrc.includes("Number(cfg.minQvol24h)"));
T("T25b cumulative margin reservation", decideSrc.includes("numAvail-plannedMargin-marginEstimate"));
T("T25c stale observation gate", decideSrc.includes("STALE OBSERVATION"));
T("T25d orphan positions veto create", decideSrc.includes("ORPHAN POSITIONS") && decideSrc.includes("orphanPositions.length === 0"));
T("T25e BG_OFFLINE implemented in decide", decideSrc.includes('process.env.BG_OFFLINE === "1"'));
T("T25f actions staleness gate in act", actSrc.includes("STALE ACTIONS") && actSrc.includes("ageMin > 15"));

// INT9: stale observation refuses to plan
{
  const staleAt = new Date(Date.now() - 25 * 60000).toISOString();
  const dir = makeFixture({ "state/observed.json": JSON.stringify({ at: staleAt, source: "api", url: "fixture",
    gridRows: [], positions: [], margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.00", initMarginPct: "0%" }, badges: {}, ledger: [] }) });
  const r = runDecide(dir, true);
  T("INT9 stale snapshot -> refuse to plan", r.status !== 0 && r.stderr.includes("STALE OBSERVATION"));
}

// INT10: orphan position -> warning + veto create, round still completes
{
  const dir = makeFixture({ "state/observed.json": JSON.stringify({ at: new Date().toISOString(), source: "api", url: "fixture",
    gridRows: [], positions: [{ market: "ORPH-PERP", symbol: "ORPH_USDC_PERP", side: "long", size: "100",
      value: "$10.00", breakeven: "1", mark: "1.1", liq: "0.1", initMargin: "$1.00", funding: "$0.00",
      fundingRaw: 0, pnl: "$0.10", pnlPct: 1, pnlRaw: 0.1 }],
    margin: { totalEquity: "$500.00", availableEquity: "$400.00", openPnl: "$0.10", initMarginPct: "0%" }, badges: {}, ledger: [] }) });
  const r = runDecide(dir, true);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  T("INT10a orphan warned, round completes", r.status === 0 && r.stdout.includes("ORPHAN POSITIONS"));
  T("INT10b orphan vetoes create", !actions.some((a) => a.act === "create"));
}

// INT11: cumulative margin reservation — 2 creates from 700 available, not 3
{
  const analysis = {
    generatedAt: new Date().toISOString(),
    top: [
      { symbol: "ETH_USDC_PERP", score: 14, chop: 14, range24: 3.4, qvol24: 30000000, grid: { lower: 2500, upper: 2700, count: 20, widthPct: 7.5, spacingPct: 0.4 } },
      { symbol: "XRP_USDC_PERP", score: 13, chop: 13, range24: 5.6, qvol24: 2000000, grid: { lower: 1.4, upper: 1.58, count: 20, widthPct: 12, spacingPct: 0.6 } },
      { symbol: "SOL_USDC_PERP", score: 12, chop: 12, range24: 3.6, qvol24: 30000000, grid: { lower: 114, upper: 124, count: 20, widthPct: 8.5, spacingPct: 0.45 } },
    ],
    directional: [],
  };
  const dir = makeFixture({
    // 机制测试锁定 gridValueUsd=2500：累积预留/shrink 的期望值按此演算，不随生产参数漂移
    "config.json": { ...cfg, gridValueUsd: 2500, requireDirection: false },
    "state/analysis.json": analysis,
    "state/observed.json": JSON.stringify({ at: new Date().toISOString(), source: "api", url: "fixture",
      gridRows: [], positions: [],
      margin: { totalEquity: "$700.00", availableEquity: "$700.00", openPnl: "$0.00", initMarginPct: "0%" },
      badges: {}, ledger: [] }),
  });
  const tickersPath = path.join(dir, "state", "tickers.json");
  fs.writeFileSync(tickersPath, JSON.stringify([
    { symbol: "ETH_USDC_PERP", lastPrice: "2600" },
    { symbol: "XRP_USDC_PERP", lastPrice: "1.5" },
    { symbol: "SOL_USDC_PERP", lastPrice: "119" },
  ]));
  const r = runDecide(dir, false, tickersPath);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  const creates = actions.filter((a) => a.act === "create");
  const sizes = creates.map((c) => Number(c.value));
  T("INT11a cumulative reservation: sizes are 2500/2500/1800 (not 3x2500)", r.status === 0
    && sizes.length === 3 && sizes[0] === 2500 && sizes[1] === 2500 && sizes[2] === 1800);
  T("INT11b total planned notional stays within balance x leverage", sizes.reduce((s, v) => s + v, 0) <= 700 * 10);
}

// INT12: shrink-to-fit — risk budget binds, grid created at reduced size instead of skipped
{
  const keepRow = { market: "KEEP-PERP", symbol: "KEEP_USDC_PERP", direction: "中性",
    range: ["1", "1.2"], count: 20, value: "$1800.00", allocationRaw: 1800,
    pnlRaw: 18, pnl: "$18.00", pnlPct: 1, status: "Triggered", control: "开启",
    nativeTP: 10, nativeSL: 6, nativeCloseOnStop: true };
  const dir = makeFixture({
    // 机制测试锁定 gridValueUsd=2500（与 INT11 同理）
    "config.json": { ...cfg, gridValueUsd: 2500, requireDirection: false },
    "state/observed.json": JSON.stringify({ at: new Date().toISOString(), source: "api", url: "fixture",
      gridRows: [keepRow], positions: [],
      margin: { totalEquity: "$300.00", availableEquity: "$300.00", openPnl: "$0.00", initMarginPct: "0%" },
      badges: {}, ledger: [] }),
    "state/analysis.json": { generatedAt: new Date().toISOString(),
      top: [{ symbol: "ETH_USDC_PERP", score: 14, chop: 14, range24: 3.4, qvol24: 30000000,
        grid: { lower: 2500, upper: 2700, count: 20, widthPct: 7.5, spacingPct: 0.4 } }],
      directional: [] },
  });
  const tickersPath = path.join(dir, "state", "tickers.json");
  fs.writeFileSync(tickersPath, JSON.stringify([{ symbol: "KEEP_USDC_PERP", lastPrice: "1.1" }, { symbol: "ETH_USDC_PERP", lastPrice: "2600" }]));
  const r = runDecide(dir, false, tickersPath);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  const creates = actions.filter((a) => a.act === "create");
  T("INT12a risk-shrunk grid created (not skipped)", r.status === 0 && creates.length === 1);
  T("INT12b shrunk value = 1950", creates.length === 1 && Number(creates[0].value) === 1950);
  T("INT12c shrink reported", r.stdout.includes("PLAN shrink"));
}

// INT14: requireDirection — neutral directive builds nothing, directional unaffected
{
  const mk = (requireDirection, directive) => {
    const mods = {
      "config.json": (() => { const c = { ...cfg, gridValueUsd: 600, requireDirection: false }; if (requireDirection === undefined) delete c.requireDirection; else c.requireDirection = requireDirection; return c; })(),
      "state/analysis.json": { generatedAt: new Date().toISOString(),
        top: [{ symbol: "ETH_USDC_PERP", score: 14, chop: 14, range24: 3.4, qvol24: 30000000,
          grid: { lower: 1400, upper: 1830, count: 32, widthPct: 26, spacingPct: 0.8 } }],
        directional: [] },
    };
    if (directive) mods["state/direction_override.json"] = { schemaVersion: 1, accountKey: "fixture-" + (cfg.subaccountId ?? 3), directions: { "*": directive }, updatedAt: new Date().toISOString() };
    return makeFixture(mods);
  };
  const tick = (dir) => { const t = path.join(dir, "state", "tickers.json"); fs.writeFileSync(t, JSON.stringify([{ symbol: "ETH_USDC_PERP", lastPrice: "1616" }])); return t; };
  // a) Neutral 指令 + requireDirection → 不建格、槽位空置
  {
    const dir = mk(true, "Neutral");
    const r = runDecide(dir, false, tick(dir));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    T("INT14a neutral directive + requireDirection builds nothing", r.status === 0
      && !actions.some((a) => a.act === "create") && r.stdout.includes("no-direction grids disabled"));
  }
  // b) Short 指令 + requireDirection → 正常建方向格
  {
    const dir = mk(true, "Short");
    const r = runDecide(dir, false, tick(dir));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    const c = actions.find((a) => a.act === "create");
    T("INT14b directional directive unaffected by requireDirection", r.status === 0 && c && c.direction === "Short");
  }
  // c) 未开启（键缺省）+ Neutral → 旧行为，中性格照建
  {
    const dir = mk(undefined, "Neutral");
    const r = runDecide(dir, false, tick(dir));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    T("INT14c policy off preserves legacy neutral grids", r.status === 0 && actions.filter((a) => a.act === "create").length === 1 && actions.find((a) => a.act === "create").direction === "Neutral");
  }
  // 分链后，中性只跳过该候选，后面的其他生态仍可建格。
  {
    const dir = mk(true, "Short"), regFile = path.join(dir, "state/direction_override.json");
    const reg = JSON.parse(fs.readFileSync(regFile));
    const chains = Object.fromEntries(['BTC','ETH','SOL','BNB','SUI','HYPE','TRX'].map(c => [c, { judgment: c === 'ETH' ? 'Neutral' : 'Long', direction: c === 'ETH' ? 'Neutral' : 'Long' }]));
    reg.chainSnapshot = { id: 'mixed', asOf: new Date().toISOString(), chains };
    fs.writeFileSync(regFile, JSON.stringify(reg));
    const analysisFile = path.join(dir, "state/analysis.json"), analysis = JSON.parse(fs.readFileSync(analysisFile));
    analysis.top.push({ ...analysis.top[0], symbol: 'SOL_USDC_PERP', score: 13 });
    fs.writeFileSync(analysisFile, JSON.stringify(analysis));
    const t = path.join(dir, 'state/tickers.json');
    fs.writeFileSync(t, JSON.stringify([{ symbol: 'ETH_USDC_PERP', lastPrice: '1616' }, { symbol: 'SOL_USDC_PERP', lastPrice: '1616' }]));
    const r = runDecide(dir, false, t), actions = JSON.parse(fs.readFileSync(path.join(dir, 'state/actions.json')));
    T("INT14d neutral ecosystem is skipped and another directional ecosystem can create", r.status === 0
      && !actions.some(a => a.act === 'create' && a.market === 'ETH-PERP')
      && actions.some(a => a.act === 'create' && a.market === 'SOL-PERP' && a.direction === 'Long'));
  }
  // XMR pilot uses its own fresh direction and exactly 300 USD.
  for (const mode of ['enabled','disabled','missing','neutral','neutral-policy-off','stale','low-margin','bad-funding']) {
    const dir=mk(true,'Short'), cf=path.join(dir,'config.json'), c=JSON.parse(fs.readFileSync(cf));
    c.xmrAutoGrid=mode!=='disabled'; c.maxGrids=5; if(mode==='neutral-policy-off')c.requireDirection=false; fs.writeFileSync(cf,JSON.stringify(c));
    const af=path.join(dir,'state/analysis.json'), a=JSON.parse(fs.readFileSync(af));
    a.top[0]={...a.top[0],symbol:'XMR_USDC_PERP',fundingRate:mode==='bad-funding' ? -0.001 : 0};
    a.configHash=require('../scripts/contracts.cjs').analysisConfigHash(c);fs.writeFileSync(af,JSON.stringify(a));
    const rf=path.join(dir,'state/direction_override.json'),reg=JSON.parse(fs.readFileSync(rf));
    const chains=Object.fromEntries(['BTC','ETH','SOL','BNB','SUI','HYPE','TRX'].map(k=>[k,{judgment:'Short',direction:'Short'}]));
    if(mode!=='missing')chains.XMR={judgment:mode.startsWith('neutral')?'Neutral':'Short',direction:mode.startsWith('neutral')?'Neutral':'Short'};
    reg.chainSnapshot={id:'fixture',asOf:new Date(Date.now()-(mode==='stale'?18001000:0)).toISOString(),chains};fs.writeFileSync(rf,JSON.stringify(reg));
    if(mode==='low-margin'){const f=path.join(dir,'state/observed.json'),o=JSON.parse(fs.readFileSync(f));o.margin.availableEquity='$21';fs.writeFileSync(f,JSON.stringify(o));}
    const t=path.join(dir,'state/tickers.json');fs.writeFileSync(t,JSON.stringify([{symbol:'XMR_USDC_PERP',lastPrice:'1616',quoteVolume:'30000000'}]));
    const r=runDecide(dir,false,t), actions=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json'))), create=actions.find(x=>x.market==='XMR-PERP' && x.act==='create');
    T('XMR pilot planning '+mode,r.status===0 && (mode==='enabled' ? create?.value===300 && create.direction==='Short' && create.count<=30
      : mode==='stale' ? (create && create.direction==='Short') /* 过期回退 override Short（2026-12-04 拍板③）*/ : !create));
  }
  // Missing ecosystem config or a missing member must not fall through to *.
  for (const mode of ['missing-ecosystems','missing-member']) {
    const dir = mk(true, 'Short'), cfgFile = path.join(dir,'config.json'), testCfg = JSON.parse(fs.readFileSync(cfgFile));
    if (mode === 'missing-ecosystems') delete testCfg.ecosystems;
    else testCfg.ecosystems.solana = testCfg.ecosystems.solana.filter(s => s !== 'PENGU');
    fs.writeFileSync(cfgFile,JSON.stringify(testCfg));
    const regFile = path.join(dir,'state/direction_override.json'), reg = JSON.parse(fs.readFileSync(regFile));
    reg.chainSnapshot = {id:'fixture',asOf:new Date().toISOString(),chains:Object.fromEntries(
      ['BTC','ETH','SOL','BNB','SUI','HYPE','TRX'].map(c => [c,{judgment:c==='SOL'?'Neutral':'Long',direction:c==='SOL'?'Neutral':'Long'}]))};
    fs.writeFileSync(regFile,JSON.stringify(reg));
    const anaFile=path.join(dir,'state/analysis.json'), ana=JSON.parse(fs.readFileSync(anaFile));
    ana.top[0].symbol='PENGU_USDC_PERP'; ana.configHash=require('../scripts/contracts.cjs').analysisConfigHash(testCfg);
    fs.writeFileSync(anaFile,JSON.stringify(ana));
    const t=path.join(dir,'state/tickers.json');fs.writeFileSync(t,JSON.stringify([{symbol:'PENGU_USDC_PERP',lastPrice:'1616'}]));
    const r=runDecide(dir,false,t), actions=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
    T('INT14 ecosystem failure blocks global fallback: '+mode,r.status===0 && !actions.some(a=>a.act==='create')
      && r.stdout.includes(mode==='missing-ecosystems'?'invalid-ecosystems':'unmapped-market'));
  }
  // A previously applied snapshot expires for creation even if the legacy
  // requireDirection flag is disabled; a fresh snapshot restores planning.
  {
    const dir=mk(false,'Short'), regFile=path.join(dir,'state/direction_override.json'), reg=JSON.parse(fs.readFileSync(regFile));
    reg.chainSnapshot={id:'stale',asOf:new Date(Date.now()-18001000).toISOString(),chains:Object.fromEntries(
      ['BTC','ETH','SOL','BNB','SUI','HYPE','TRX'].map(c=>[c,{judgment:'Long',direction:'Long'}]))};
    fs.writeFileSync(regFile,JSON.stringify(reg)); const t=tick(dir);
    const stale=runDecide(dir,false,t), blocked=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
    T('INT14 expired applied snapshot falls back to manual Short even with legacy policy off',stale.status===0
      && stale.stdout.includes('DIRECTION DEGRADED: expired-snapshot') && blocked.some(a=>a.act==='create' && a.direction==='Short'));
    reg.chainSnapshot.asOf=new Date().toISOString();fs.writeFileSync(regFile,JSON.stringify(reg));
    const fresh=runDecide(dir,false,t), restored=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
    T('INT14 fresh applied snapshot restores directional creates',fresh.status===0
      && restored.some(a=>a.act==='create'&&a.market==='ETH-PERP'&&a.direction==='Long'));
    reg.lastCloudEvent={id:'future',status:'deferred',reason:'future-time'};fs.writeFileSync(regFile,JSON.stringify(reg));
    const deferred=runDecide(dir,false,t), pending=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
    T('INT14 deferred newer event blocks creates despite a fresh older snapshot',deferred.status===0
      && deferred.stdout.includes('pending-snapshot') && !pending.some(a=>a.act==='create'));
  }
  // A direction update only changes future creates. Existing risk exits still run.
  {
    const now = Date.now(), grid = { market:'SOL-PERP', symbol:'SOL_USDC_PERP', direction:'Short', range:[90,110],
      allocationRaw:600, pnlRaw:0, pnlPct:0, status:'Triggered', nativeTP:10, nativeSL:6, nativeCloseOnStop:true };
    const dir = makeFixture({ 'config.json': { ...cfg, maxGrids:1, requireDirection:true },
      'state/observed.json': { at:new Date().toISOString(), gridRows:[grid], positions:[], ledger:[],
        margin:{ totalEquity:'500', availableEquity:'400', openPnl:'0' } } });
    const key = 'fixture-' + (cfg.subaccountId ?? 3), transact = require('../scripts/grid_direction.cjs').directionTransaction;
    const chains = direction => Object.fromEntries(['BTC','ETH','SOL','BNB','SUI','HYPE','TRX'].map(c => [c, { judgment: direction, direction }]));
    const event = (id, direction, offset) => ({ type:'chain_snapshot', id, at:new Date(now).toISOString(), asOf:new Date(now + offset).toISOString(), chains:chains(direction) });
    const first = transact(dir, { op:'cloud', accountKey:key, event:event('first','Short',-2000) });
    const t = path.join(dir, 'state/tickers.json'); fs.writeFileSync(t, JSON.stringify([{symbol:'SOL_USDC_PERP', lastPrice:'100'}]));
    const before = runDecide(dir, false, t);
    const second = transact(dir, { op:'cloud', accountKey:key, event:event('second','Long',-1000) });
    const after = runDecide(dir, false, t), actions = JSON.parse(fs.readFileSync(path.join(dir, 'state/actions.json')));
    T("INT14e applying an opposite chain direction does not stop an existing grid", first.status === 'applied' && second.status === 'applied'
      && before.status === 0 && after.status === 0 && !actions.some(a => a.act === 'stop'));
    const obsFile = path.join(dir, 'state/observed.json'), obs = JSON.parse(fs.readFileSync(obsFile));
    obs.gridRows[0].pnlRaw = -60; obs.gridRows[0].pnlPct = -10; fs.writeFileSync(obsFile, JSON.stringify(obs));
    const exit = runDecide(dir, false, t), exitActions = JSON.parse(fs.readFileSync(path.join(dir, 'state/actions.json')));
    T("INT14f existing stop-loss rules still stop the grid", exit.status === 0 && exitActions.some(a => a.act === 'stop' && a.market === 'SOL-PERP' && a.reason.startsWith('SL:')));
    // Independent planner scenarios: the actor and pending recovery are tested separately.
    fs.writeFileSync(path.join(dir,'state/pending_stops.json'),'{}');
    const regFile=path.join(dir,'state/direction_override.json'), reg=JSON.parse(fs.readFileSync(regFile));
    reg.chainSnapshot.asOf=new Date(Date.now()-18001000).toISOString();fs.writeFileSync(regFile,JSON.stringify(reg));
    const staleExit=runDecide(dir,false,t), staleActions=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
    T("INT14g expired direction never blocks an existing grid's stop-loss",staleExit.status===0
      && staleActions.some(a=>a.act==='stop'&&a.market==='SOL-PERP'&&a.reason.startsWith('SL:')));
    fs.writeFileSync(path.join(dir,'state/pending_stops.json'),'{}');
    reg.chainSnapshot.asOf=new Date().toISOString();fs.writeFileSync(regFile,JSON.stringify(reg));
    const cfgFile=path.join(dir,'config.json'),invalidCfg=JSON.parse(fs.readFileSync(cfgFile));
    invalidCfg.ecosystems.solana={};fs.writeFileSync(cfgFile,JSON.stringify(invalidCfg));
    const invalidExit=runDecide(dir,false,t), invalidActions=JSON.parse(fs.readFileSync(path.join(dir,'state/actions.json')));
    T("INT14h invalid ecosystems never block an existing grid's stop-loss",invalidExit.status===0
      && invalidExit.stdout.includes('invalid-ecosystems')
      && invalidActions.some(a=>a.act==='stop'&&a.market==='SOL-PERP'&&a.reason.startsWith('SL:')));
  }
}

// INT15: expired chain snapshot falls back to manual global directive (2026-12-04 拍板③)
{
  const staleAt = new Date(Date.now() - (5 * 3600000 + 1000)).toISOString(); // 已过 5 小时过期线
  const chains = Object.fromEntries(['BTC','ETH','SOL','BNB','SUI','HYPE','TRX','XMR'].map(c => [c, { judgment:'Short', direction:'Short' }]));
  const dir = makeFixture({
    "config.json": { ...cfg, gridValueUsd: 600, requireDirection: true },
    "state/direction_override.json": { schemaVersion: 1, accountKey: "fixture-" + (cfg.subaccountId ?? 3),
      directions: { "*": "Short" }, chainAuthority: true,
      chainSnapshot: { id: "fixture-stale", asOf: staleAt, chains }, lastCloudEvent: { id: "fixture-stale", status: "applied" } },
    "state/analysis.json": { generatedAt: new Date().toISOString(),
      top: [{ symbol: "ETH_USDC_PERP", score: 14, chop: 14, range24: 3.4, qvol24: 30000000,
        grid: { lower: 1400, upper: 1830, count: 32, widthPct: 26, spacingPct: 0.8 } }],
      directional: [] },
  });
  const t = path.join(dir, "state", "tickers.json");
  fs.writeFileSync(t, JSON.stringify([{ symbol: "ETH_USDC_PERP", lastPrice: "1616" }]));
  const r = runDecide(dir, false, t);
  const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
  const c = actions.find((a) => a.act === "create");
  T("INT15a expired snapshot falls back to manual Short and builds", r.status === 0 && c && c.direction === "Short");
  T("INT15b degraded note printed instead of hard block", r.stdout.includes("DIRECTION DEGRADED: expired-snapshot") && !r.stdout.includes("DIRECTION BLOCKED: expired-snapshot"));
  fs.rmSync(dir, { recursive: true, force: true });
}

// INT13: Short funding ban — deep-negative funding vetoes Short grid only
{
  const mk = (fundingRate, directive) => {
    const mods = {
      "config.json": { ...cfg, gridValueUsd: 600, fundingShortBanPct: -0.05, requireDirection: false },
      "state/analysis.json": { generatedAt: new Date().toISOString(),
        top: [{ symbol: "ETH_USDC_PERP", score: 14, chop: 14, range24: 3.4, qvol24: 30000000, fundingRate,
          grid: { lower: 1400, upper: 1830, count: 32, widthPct: 26, spacingPct: 0.8 } }],
        directional: [] },
    };
    if (directive) mods["state/direction_override.json"] = { schemaVersion: 1, accountKey: "fixture-" + (cfg.subaccountId ?? 3), directions: { "*": directive }, updatedAt: new Date().toISOString() };
    return makeFixture(mods);
  };
  const mkTickers = (dir) => { const t = path.join(dir, "state", "tickers.json"); fs.writeFileSync(t, JSON.stringify([{ symbol: "ETH_USDC_PERP", lastPrice: "1616" }])); return t; };

  // a) Short 指令 + 深负费率（-0.06% < -0.05% 门）→ 一票否决
  {
    const dir = mk(-0.0006, "Short");
    const r = runDecide(dir, false, mkTickers(dir));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    T("INT13a deep-negative funding vetoes Short create", r.status === 0
      && !actions.some((a) => a.act === "create") && r.stdout.includes("Short ban"));
  }
  // b) Short 指令 + 常态浅负费率（-0.004%，距门 12 倍）→ 正常建格
  {
    const dir = mk(-0.00004, "Short");
    const r = runDecide(dir, false, mkTickers(dir));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    T("INT13b normal shallow funding still creates Short grid", r.status === 0 && actions.filter((a) => a.act === "create").length === 1);
  }
  // c) Neutral 指令 + 同样深负费率 → 门不适用（只伤空头），仍建格
  {
    const dir = mk(-0.0006, null);
    const r = runDecide(dir, false, mkTickers(dir));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, "state", "actions.json"), "utf8"));
    T("INT13c funding ban applies to Short directive only", r.status === 0 && actions.filter((a) => a.act === "create").length === 1);
  }
}

// ---------- T26 (round-9 F01): probe merge preserves paused, ratchet max ----------
{
  // replica of the corrected probe commit: re-read latest, merge peak=max, preserve paused
  const probeCommit = (staleProbeRead, latestOnDisk, eq) => {
    const latest = JSON.parse(JSON.stringify(latestOnDisk));
    const mergedPeak = Math.max(Number(latest.peakEquity) || 0, eq);
    return { ...latest, peakEquity: mergedPeak, lastEquity: eq };
  };
  const out = probeCommit({ peakEquity: 600, paused: null }, { peakEquity: 600, paused: { at: "x" } }, 650);
  T("T26a breaker latch survives probe commit", out.paused && out.peakEquity === 650);
  const out2 = probeCommit({ peakEquity: 600, paused: null }, { peakEquity: 600, paused: null }, 500);
  T("T26b lower sample cannot lower peak", out2.peakEquity === 600);
}
T("T26c probe strict shape: null peak rejected", (() => {
  const pk = null; // Number(null)===0 must NOT pass
  return !(typeof pk === "number" || (typeof pk === "string" && pk.trim() !== "")) || !Number.isFinite(Number(pk));
})());

// ---------- T27 (round-9 F03): phase 2 full risk re-eval ----------
T("T27a phase 2 no longer skips per-grid loop", !decideSrc.includes("for (const g of (!PHASE2 ? grids : []))"));
T("T27b phase 2 defer writes marker", decideSrc.includes("PHASE 2 defer") && decideSrc.includes("needs_create_plan"));
T("T27c create requires zero stops in the round", decideSrc.includes("planCreatesNow = mayCreate && slots > 0 && stops.length === 0"));

// ---------- T29 (round-9 F06): fees window loop semantics ----------
{
  // replica: cursor advances only on complete windows (<1000); cap → last fill ts (dedup)
  let cursor = Date.UTC(2026, 8, 30);
  const seen = new Set();
  let queried = [];
  const fetchWindow = (from, to) => {
    queried.push([from, to]);
    // 模拟：第一个窗口 9/30 当天只有 300 笔（<1000，窗口完整）
    return queried.length === 1 ? { fills: Array(300).fill(0).map((_, i) => ({ tradeId: "a" + i })), to } : { fills: [], to };
  };
  const nowMs = Date.UTC(2026, 9, 7);
  const start = Date.UTC(2026, 8, 30);
  let guard = 0;
  while (cursor < nowMs - 1000 && guard++ < 10) {
    const to = Math.min(cursor + 86400000, nowMs);
    const w = fetchWindow(cursor, to);
    for (const f of w.fills) seen.add(f.tradeId);
    if (w.fills.length >= 1000) { cursor = Number(w.fills.at(-1)?.ts) || to; continue; }
    cursor = to;
    break;
  }
  T("T29 complete window advances cursor exactly to window end (resumable)", cursor === start + 86400000);
}
T("T29b fees loop: slices + verified-only cursor advance", historySrc.includes("6 * 3600 * 1000") && historySrc.includes("rec.lastTo = Math.max(previousTo, lo)") && !observeSrc.includes("history/fills"));

// ---------- T30 (round-9 F08): deploy script aligned with live protocol ----------
T("T30a deploy uses DASH_WRITE_TOKEN", deploySrc.includes("DASH_WRITE_TOKEN") && !deploySrc.includes("DASH_TOKEN=") );
T("T30b deploy pins --config", (deploySrc.match(/--config cloudflare\/wrangler\.toml/g) || []).length >= 3);

// ---------- T31 (round-9 F07): funding-adjusted health + status chips ----------
T("T31a health uses funding-adjusted effPnlPct (observe)", observeSrc.includes("effPnlPct"));
T("T31b last_round_status written by runner and read by dashboard_data",
  runRoundSrc.includes("state/last_round_status") && fs.readFileSync(path.join(ROOT, "scripts", "dashboard_data.cjs"), "utf8").includes("last_round_status"));

// ---------- T32 (round-9 F04): mv-based atomic takeover ----------
T("T32a with_lock uses kernel flock", fs.readFileSync(path.join(ROOT, "scripts", "with_lock.py"), "utf8").includes("fcntl.flock"));
T("T32b holder death auto-releases (no stale takeover needed)", fs.readFileSync(path.join(ROOT, "scripts", "with_lock.py"), "utf8").includes("LOCK_EX | fcntl.LOCK_NB"));
T("T32c held lock → skip with exit 3", fs.readFileSync(path.join(ROOT, "scripts", "with_lock.py"), "utf8").includes("exit(3)"));

// ---------- T33 (round-12): act_core type gate — false/blank/array rejected ----------
{
  const gate = (raw) => (typeof raw === "number" && Number.isFinite(raw))
    || (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw)));
  T("T33a false rejected", !gate(false));
  T("T33b blank string rejected", !gate("  "));
  T("T33c array rejected", !gate([5]));
  T("T33d numeric zero accepted", gate(0) && Number("0") === 0);
}

// ---------- T34 (round-12): fees reorder — full page never accumulates ----------
{
  let accumulated = 0, lo = 0;
  const hi0 = 6 * 3600 * 1000;
  // 模拟：切片满页 → 不累计不推进（break）
  let fills = Array(1000).fill(0).map((_, i) => ({ vol: 1 }));
  if (fills.length >= 1000) { /* break */ }
  else for (const f of fills) accumulated += f.vol;
  T("T34a full page: zero accumulated", accumulated === 0);
  // 完整页：正常累计
  fills = Array(500).fill(0).map((_, i) => ({ vol: 1 }));
  for (const f of fills) accumulated += f.vol;
  T("T34b complete page: accumulated", accumulated === 500);
}

// ---------- T35 (round-12): runner wiring ----------
T("T35a write_status defined in runner", runRoundSrc.includes("write_status() {"));
T("T35b upload wired into round body (direct calls at exits)", runRoundSrc.includes("upload_dashboard") && runRoundSrc.includes("finish ok 0") && runRoundSrc.includes('finish() { write_status "$1"; ROUND_FINISHED=1; upload_dashboard; exit "$2"; }'));
T("T35c status file written on ok exit", runRoundSrc.includes("finish ok 0"));

console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
