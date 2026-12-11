#!/usr/bin/env node
// decide.cjs — pure-node decision step. Reads state/observed.json + config.json,
// checks risk budget, backstop reconciliation, TP/SL/range-exit/liquidation rules,
// plans stop+protect+create actions. NEVER executes anything: writes state/actions.json.
// Ordering invariant: account-risk decisions (breaker, pending stops, protection repair)
// run BEFORE market-data-dependent logic, and a tickers failure only blocks NEW risk.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { getTickers } = require("./api.cjs");

const { riskStructOk, pendingStructOk, finiteNumber, money, plainObject } = require("./state_schema.cjs");
const { expectedIdentity, assertIdentity, validateConfig, analysisConfigHash, hash, marginEstimate, manualPausesFor } = require("./contracts.cjs");
const { sizeGrid } = require("./grid_sizing.cjs");
const { loadInfeasible } = require("./infeasible.cjs");
const { directionDecision, directionHealth } = require("./grid_direction.cjs");
const { createIntentState } = require("./pending_create.cjs");
const { isOrdinaryTrail, isOrdinaryStop, isStopReview, canClearPreparedStop, isUnsentDeadGridReview, isUnboundGridReview, isPreparedGridReview, gridHistoryMatchesPosition,
  hasDurableIssuedStop, hasDurableAcknowledgedStop,
  validPendingRisk, canonicalRiskReason } = require('./pending_stop.cjs');
const { isPositionRef } = require('./position_ref.cjs');
const { riskKind, isGridBasedRisk, isGridReviewRisk } = require('./live_risk.cjs');
const ROOT = process.env.BG_ROOT || path.join(__dirname, "..");
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const cfg = read("config.json");
validateConfig(cfg);
const identity = expectedIdentity(ROOT, cfg);
const obs = read("state/observed.json");
assertIdentity(identity, obs.identity);
if (obs.error) { console.log("OBSERVE_ERROR: " + obs.error); process.exit(1); }
{
  const obsAgeMin = (Date.now() - new Date(obs.at).getTime()) / 60000;
  if (!isFinite(obsAgeMin) || obsAgeMin < -1 || obsAgeMin > 10) {
    console.error(`STALE OBSERVATION: snapshot at ${obs.at} is ${Number(obsAgeMin).toFixed(1)} min old — refusing to plan`);
    process.exit(1);
  }
}
const PHASE2 = process.env.BG_PHASE === "creates"; // phase 2 evaluates replacement creates only

const num = (s) => money(s) ?? NaN;
const writeAtomic = (p, data) => {
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, p);
};

// ---------- 方向邮箱同步 ----------
// 新版 advice 保留完整快照，pending 是待确认副本；旧版事件仍可在过渡期处理。
// 请求失败时保留快照，但过期快照不能用于新格。DRYRUN 不应用任何方向。
let cloudDirectionBlock = null;
{
  const { dashUrlOf, fetchCloudMailbox } = require("./cloud_sync.cjs");
  const mailboxFile=path.join(ROOT, "state/dashboard.env");
  let mailboxConfigured=true;
  try { fs.lstatSync(mailboxFile); } catch (error) { mailboxConfigured=error.code!=='ENOENT'; }
  const dashUrl = dashUrlOf(mailboxFile, fs, path);
  if (dashUrl) {
    try {
      const mailbox = fetchCloudMailbox(dashUrl, require("node:child_process"));
      const cloudEvent = mailbox?.advice?.snapshot?.type === 'chain_snapshot'
        ? mailbox.advice.snapshot : mailbox?.pending;
      if (cloudEvent && process.env.DRYRUN !== '1') {
        try {
          const outcome = require('./grid_direction.cjs').directionTransaction(ROOT, { op: 'cloud', accountKey: identity.accountKey, event: cloudEvent });
          console.log(`CLOUD SWITCH: event ${outcome.status}`);
          if (cloudEvent.type === 'chain_snapshot' && outcome.status !== 'applied') cloudDirectionBlock = outcome.status;
        } catch (e) {
          if (cloudEvent.type === 'chain_snapshot') cloudDirectionBlock = 'apply-failed';
          console.error(`CLOUD DIRECTION APPLY FAILED: ${String(e && e.message || e).slice(0, 120)} — keeping local directive`);
        }
      }
      if (mailbox && process.env.DRYRUN !== '1') {
        try { require('./direction_ack_due.cjs').refreshAckDue(ROOT,identity.accountKey,mailbox); }
        catch (e) { console.error(`CLOUD ACK HINT FAILED: ${String(e && e.message || e).slice(0,120)} — normal uploads continue`); }
      }
      if (mailbox?.advice && typeof mailbox.advice.at === 'string') writeAtomic(path.join(ROOT, 'state/direction_advice.json'), JSON.stringify(mailbox.advice, null, 1));
      else console.log('CLOUD ADVICE: mailbox unavailable — keeping local directive');
    } catch (e) { console.error(`CLOUD ADVICE SYNC FAILED: ${String(e && e.message || e).slice(0, 120)} — keeping local directive`); }
  }
  // Apply a pending legacy event against its original revision before adding
  // the authority marker. The marker still precedes all creation planning.
  if (mailboxConfigured && process.env.DRYRUN !== '1') {
    try { require('./grid_direction.cjs').directionTransaction(ROOT,{op:'activate-chain',accountKey:identity.accountKey}); }
    catch (e) {
      cloudDirectionBlock='authority-activation-failed';
      console.error(`CLOUD DIRECTION AUTHORITY FAILED: ${String(e && e.message || e).slice(0,120)} — new grids blocked`);
    }
  }
}

(async () => {
  const actions = [];
  const lines = [];
  const grids = obs.gridRows || [];
  // orphan positions (no grid configured) block new risk but never block pending
  // verification or cleanup — they are a warning + veto, not an observe failure
  const orphanPositions = (obs.positions || []).filter((p) => !grids.some((g) => g.market === p.market));
  const apiSym = (m) => m.replace("-PERP", "") + "_USDC_PERP"; // MON-PERP -> MON_USDC_PERP
  // canonical perp base name, used everywhere ecosystems/counts are compared
  const perpBase = (m) => String(m).replace("-PERP", "").replace("_USDC_PERP", "");

  let manualPauses={},manualCorrupt=false;
  try { manualPauses=manualPausesFor(ROOT,identity); }catch {manualCorrupt=true;}
  if(manualCorrupt)lines.push("MANUAL PAUSE REGISTRY INVALID: automatic rotation and creation blocked; account breaker/pending cleanup still active");
  const heldByUser=m=>!!manualPauses["*"]||!!manualPauses[m];
  // ---------- pending stops: persisted cleanup state (survives restarts/timeouts) ----------
  // Entries are removed ONLY by act.stopGrid after verified cleanup (grid gone + position
  // flat). decide never clears them on its own: a vanished grid still gets a stop action
  // so act can confirm no residue before the ledger entry is released.
  const pendPath = path.join(ROOT, "state", "pending_stops.json");
  let pending = {};
  let pendCorrupt = false;
  try {
    const parsedPending = JSON.parse(fs.readFileSync(pendPath, "utf8"));
    // shared structure rule with act.loadPending ("invalid pending ledger structure" is the
    // shared canary): non-null plain object, non-array,
    // every value a non-null plain object (an array ledger silently drops entries on save)
    const structOk = pendingStructOk(parsedPending);
    if (structOk) {
      if(Object.values(parsedPending).some(p=>p.accountKey!==identity.accountKey))pendCorrupt=true;
      else pending=parsedPending;
    }
    else pendCorrupt = true;
  } catch (e) {
    if (fs.existsSync(pendPath)) { pendCorrupt = true; pending = {}; }
  }
  if (pendCorrupt) lines.push("PENDING LEDGER INVALID: parse or structure failed — treated as corrupt; new-risk blocked (act archives it on its next stop)");
  const pendingFlag=path.join(ROOT,'state/pending_corrupt.json');
  const localScripts=fs.existsSync(path.join(ROOT,'scripts/pending_store.cjs')) ? path.join(ROOT,'scripts') : __dirname;
  const pendingCommand=request=>{
    const child=spawnSync(process.env.PY_BIN || 'python3',[path.join(localScripts,'with_lock.py'),'--name','pending','--wait','5',
      process.execPath,path.join(localScripts,'pending_store.cjs')],{
      input:JSON.stringify(request),encoding:'utf8',timeout:9000,env:{...process.env,BG_ROOT:ROOT}});
    let outcome;try{outcome=JSON.parse(child.stdout);}catch{}
    return child.status===0 && outcome?.ok===true;
  };
  let gridOnlyBlocked=pendCorrupt || fs.existsSync(pendingFlag), carryGridReviewFailure=false, previousFailedMarket=null;
  let previousReviewUncertain=process.env.BG_PREVIOUS_PLAN_UNCERTAIN === '1';
  // If both the review and its fallback flag failed, the previous authenticated
  // plan remains a second local recovery signal across executor/browser failures.
  try {
    const priorActions=read('state/actions.json');
    if (Array.isArray(priorActions)) {
      const failure=priorActions.find(a=>a?.gridReviewPreflightFailed===true);
      if (failure) previousFailedMarket=typeof failure.market==='string' ? failure.market : null;
      if (failure) previousReviewUncertain=true;
    }
  } catch {}
  if (previousReviewUncertain) {
    gridOnlyBlocked=true;
    // An existing flag may be the result of a rename followed by a failed
    // fsync. Reconfirm durability before dropping the fallback plan marker.
    const guarded=process.env.DRYRUN === '1' ? fs.existsSync(pendingFlag)
      : pendingCommand({op:'guard-grid-review',accountKey:identity.accountKey});
    carryGridReviewFailure=!guarded;
    lines.push('PENDING SAFETY: prior grid review may not be durable; grid-only actions and new grids are blocked');
  }
  // An unissued or uncertain create is not itself a stop instruction. Keep it
  // in the ledger to block creation, while independently evaluating risk exits.
  const unresolvedCreates = Object.fromEntries(Object.entries(pending)
    .map(([market, entry]) => [market, createIntentState(entry)]).filter(([, state]) => state));
  const pendingTrailRisk = Object.fromEntries(Object.entries(pending).filter(([, entry]) => isOrdinaryTrail(entry) || isOrdinaryStop(entry) || isStopReview(entry)));
  const unsentDeadGridReviews = Object.fromEntries(Object.entries(pending).filter(([market,entry]) =>
    isUnsentDeadGridReview(entry) && isPositionRef(entry.positionRef) && obs.positionRefs?.[market] === entry.positionRef));
  const observedExposure = market => {
    const pos = (obs.positions || []).find(item => item.market === market);
    return !pos || (finiteNumber(pos.size) && Number(pos.size) === 0) ? {flat:true}
      : {flat:false,size:pos.size,side:pos.side,breakeven:pos.breakeven};
  };
  const currentOrdinaryGridRisk = Object.fromEntries(Object.entries(pending).filter(([market,entry]) =>
    !!unsentDeadGridReviews[market] || ((isPreparedGridReview(entry) || hasDurableIssuedStop(entry) || hasDurableAcknowledgedStop(entry)) &&
      isPositionRef(entry.positionRef) && obs.positionRefs?.[market] === entry.positionRef)));
  const unverifiedGridRisk = Object.fromEntries(Object.entries(pending).filter(([market,entry]) => {
    if (isOrdinaryStop(entry)) return !currentOrdinaryGridRisk[market];
    if (isOrdinaryTrail(entry)) return !isPositionRef(entry.trailPositionRef) || obs.positionRefs?.[market] !== entry.trailPositionRef;
    if (!isStopReview(entry) && unresolvedCreates[market] !== 'unknown') return false;
    if (unresolvedCreates[market] === 'unknown') return true;
    if (!gridHistoryMatchesPosition(entry,obs.positionRefs?.[market])) return true;
    const risk = entry.riskStop;
    return risk?.phase === 'awaiting-grid-review' || risk?.status === 'completed' ||
      ((risk?.reviewProtocol === 1 || validPendingRisk(risk)) &&
        (!isPositionRef(risk.positionRef) || obs.positionRefs?.[market] !== risk.positionRef)) ||
      (risk?.status === 'pending' && !validPendingRisk(risk) && !isPositionRef(entry.trailPositionRef)
        && !/AUTO_TRAIL/.test(String(risk.reason || '')));
  }));
  const machineDisabledRisk = Object.fromEntries(Object.entries(pending).filter(([market,entry]) =>
    isOrdinaryStop(entry) || isOrdinaryTrail(entry) || isStopReview(entry) || !!unresolvedCreates[market]));
  if (gridOnlyBlocked) for (const g of grids) machineDisabledRisk[g.market]=true;
  const pendingFlatReview = Object.fromEntries(Object.entries(pending).filter(([market,entry]) => {
    if (unsentDeadGridReviews[market]) return false;
    if (!isOrdinaryStop(entry) && (!entry.riskStop || (!isStopReview(entry) && unresolvedCreates[market] !== 'unknown'))) return false;
    const position = (obs.positions || []).find(item => item.market === market);
    return !position || !finiteNumber(position.size) || Number(position.size) === 0;
  }));
  const pendingForRisk = Object.fromEntries(Object.entries(pending).filter(([market]) =>
    (!!pendingFlatReview[market]) || (!unresolvedCreates[market] && !pendingTrailRisk[market])));

  // ---------- risk budget: peak equity, warning line, hard breaker (BEFORE tickers) ----------
  const riskPath = path.join(ROOT, "state", "risk.json");
  let risk = null;
  let riskCorrupt = false;
  if (fs.existsSync(riskPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(riskPath, "utf8"));
      // strict type checks BEFORE numeric coercion: Number(null)/Number(true)/Number("")
      // all coerce to plausible numbers and must not pass
      const pkNum = Number(parsed?.peakEquity);
      const structOk = riskStructOk(parsed);
      if (structOk) {
        if (parsed.accountKey && parsed.accountKey !== identity.accountKey) throw Error("risk account mismatch");
        risk = { accountKey: identity.accountKey, peakEquity: pkNum, paused: parsed.paused === undefined ? null : parsed.paused };
        if (parsed.lastEquity !== undefined) risk.lastEquity = parsed.lastEquity;
        if (parsed.lastAt !== undefined) risk.lastAt = parsed.lastAt;
      } else {
        riskCorrupt = true; // valid JSON, invalid shape — never overwrite, never reseed
      }
    } catch { riskCorrupt = true; risk = null; }
  }
  if (!risk && !riskCorrupt) risk = { peakEquity: 0, paused: null }; // first-time init only (no file)
  const eq = num(obs.margin.totalEquity);
  if (!Number.isFinite(eq) || !Number.isFinite(num(obs.margin.availableEquity))) throw new Error("invalid account equity");
  if (risk && isFinite(eq) && eq > 0) {
    if (!risk.peakEquity || eq > risk.peakEquity) risk.peakEquity = eq;
    risk.lastEquity = eq;
    risk.lastAt = obs.at;
  }
  let effPeak = risk ? Number(risk.peakEquity) : 0;
  let ddPct = effPeak ? ((effPeak - eq) / effPeak) * 100 : 0;
  // account floor (gated): equity at/below the floor trips the breaker — stops ALL grids
  // and latches paused until manual reset. Off when autoExitsEnabled is falsy.
  const floorBreached = cfg.autoExitsEnabled === true
    && finiteNumber(cfg.accountFloorUsd) && Number(cfg.accountFloorUsd) > 0
    && isFinite(eq) && eq <= Number(cfg.accountFloorUsd);
  let breaker = null; // null | "warn" | "trip" | "paused"
  let justTripped = false;
  if (risk && risk.paused) breaker = "paused";
  else if (risk && (obs.liquidating === true || floorBreached || (isFinite(ddPct) && ddPct >= cfg.riskBudgetPct))) {
    risk.paused = { at: obs.at, reason: obs.liquidating ? "account liquidating"
      : floorBreached ? `account floor ${eq} <= ${cfg.accountFloorUsd}`
      : `drawdown ${ddPct.toFixed(1)}% >= budget ${cfg.riskBudgetPct}%`, peakEquity: risk.peakEquity, equity: eq };
    justTripped = true;
    breaker = "trip";
  } else if (risk && isFinite(ddPct) && ddPct >= cfg.warnDrawdownPct) breaker = "warn";
  // persist via the single risk-write channel: kernel-flock transaction with
  // merge semantics (peak ratchet; paused preserved on disk unless tripped
  // HERE — probe/latch updates from concurrent processes are never clobbered).
  // A corrupt/invalid file is refused by the helper and kept for manual recovery.
  let riskWriteOk = false;
  if (!riskCorrupt && risk) {
    const riskIntentPath = path.join(ROOT, "state", "risk_write_pending.json");
    let oldIntent = null;
    try { oldIntent = JSON.parse(fs.readFileSync(riskIntentPath, "utf8")); } catch (e) { if (e.code !== "ENOENT") riskCorrupt = true; }
    const payload = { accountKey: identity.accountKey, peakEquity: risk.peakEquity, assessment: { equity: eq, budgetPct: cfg.riskBudgetPct, at: obs.at } };
    if (risk.lastEquity !== undefined) payload.lastEquity = risk.lastEquity;
    if (risk.lastAt !== undefined) payload.lastAt = risk.lastAt;
    if (fs.existsSync(riskIntentPath)) {
      if (!riskStructOk(oldIntent) || !oldIntent.paused || oldIntent.accountKey!==identity.accountKey) riskCorrupt = true;
      else { payload.paused = oldIntent.paused; payload.peakEquity = Math.max(payload.peakEquity, Number(oldIntent.peakEquity)); }
    }
    if (justTripped && !payload.paused) payload.paused = risk.paused;
    // Persist the latch intention before the writer: a transient commit failure
    // must not allow equity recovery to erase an uncommitted circuit breaker.
    if (payload.paused && !riskCorrupt) writeAtomic(riskIntentPath, JSON.stringify({ accountKey:identity.accountKey, peakEquity: risk.peakEquity, paused: payload.paused }));
    const w = riskCorrupt ? { status: 2, stderr: "risk write intent corrupt" } : spawnSync(process.env.PY_BIN || "python3", [path.join(__dirname, "risk_write.py"), JSON.stringify(payload)], { encoding: "utf8", timeout: 8000 });
    try {
      if (riskCorrupt) throw new Error("risk write intent corrupt — kept for manual recovery");
      if (w.status !== 0) throw new Error(String(w.error?.message || w.stderr || w.stdout || w.status).trim());
      const committed = JSON.parse(w.stdout);
      if (!riskStructOk(committed)) throw new Error("invalid writer response");
      risk = committed;
      effPeak = Number(risk.peakEquity);
      ddPct = effPeak ? (effPeak - eq) / effPeak * 100 : 0;
      breaker = risk.paused ? (justTripped ? "trip" : "paused")
        : ddPct >= cfg.warnDrawdownPct ? "warn" : null;
      riskWriteOk = true;
      if (fs.existsSync(riskIntentPath)) fs.unlinkSync(riskIntentPath);
    } catch (e) {
      lines.push(`RISK WRITE FAILED: ${String(e.message).slice(0, 140)} — NO new grids; exits still execute`);
    }
  }
  if (riskCorrupt) {
    breaker = breaker || "warn";
    lines.push("RISK STATE CORRUPT: state/risk.json unparseable or invalid shape — kept for manual recovery; NO new grids until fixed");
  }
  writeAtomic(path.join(ROOT, "state", "risk_write_status.json"), JSON.stringify({ at: obs.at, ok: riskWriteOk }));

  if (breaker === "trip") lines.push(`RISK BREAKER TRIPPED: drawdown ${ddPct.toFixed(1)}% >= ${cfg.riskBudgetPct}% — stopping ALL grids; rotations paused until manual reset`);
  else if (breaker === "paused") lines.push(`RISK PAUSED (latched ${risk.paused.at}) — no new grids; restore state/risk.json (keep peakEquity) and clear paused to resume`);
  else if (breaker === "warn") lines.push(`RISK WARNING: drawdown ${ddPct.toFixed(1)}% >= ${cfg.warnDrawdownPct}% — no new grids until recovery`);

  // ---------- circuit breaker: stop everything, INCLUDING Disabled grids with residue ----------
  if (breaker === "trip" || breaker === "paused") {
    for (const g of grids) {
      if (!actions.some((a) => a.act === "stop" && a.market === g.market)) {
        actions.push({ act: "stop", market: g.market, range: g.range, reason: "circuit breaker: account drawdown beyond budget" });
      }
    }
  }

  // ---------- pending stop retries: highest priority actions, no tickers needed ----------
  const deferredTrailingRiskStops = [];
  const deferredOrdinaryTrailStops = [];
  for (const [mkt, p] of Object.entries(pending)) {
    if (unresolvedCreates[mkt] === 'prepared') {
      actions.push({ act:'clear-prepared-create', market:mkt, intent:{ intentId:p.intentId, planId:p.planId, runId:p.runId } });
      lines.push(`PENDING CREATE ${mkt}: definitely unsent — clear locally without exchange writes`);
      continue;
    }
    if (isOrdinaryStop(p)) {
      if (canClearPreparedStop(p)) {
        actions.push({act:'clear-prepared-stop',market:mkt,expectedPendingHash:hash(p)});
        lines.push(`PENDING STOP ${mkt}: definitely unsent — clear locally`);
      } else {
        actions.push({act:'hold-unknown-stop',market:mkt});
        lines.push(`PENDING STOP ${mkt}: ordinary stop outcome requires review`);
      }
      const grid = grids.find(g => g.market === mkt);
      const pos = (obs.positions || []).find(item => item.market === mkt);
      const observedFlat = !pos || (finiteNumber(pos.size) && Number(pos.size) === 0);
      if ((hasDurableAcknowledgedStop(p) || isUnboundGridReview(p) || isPreparedGridReview(p) || isUnsentDeadGridReview(p)) && !grid && observedFlat) {
        deferredOrdinaryTrailStops.push({act:'stop',market:mkt,reason:'verify ordinary stop review without exchange writes',
          independentRisk:true,reviewStop:true,verifyOnly:true,expectedPendingHash:hash(p)});
      }
      continue;
    }
    if (isStopReview(p)) {
      actions.push({act:'hold-unknown-stop',market:mkt});
      lines.push(`PENDING STOP ${mkt}: prior stop outcome retained for review`);
      const grid = grids.find(g => g.market === mkt);
      const pos = (obs.positions || []).find(item => item.market === mkt);
      const observedFlat = !pos || (finiteNumber(pos.size) && Number(pos.size) === 0);
      const observedRef = obs.positionRefs?.[mkt];
      const risk = p.riskStop;
      if (validPendingRisk(risk) && risk.phase !== 'awaiting-grid-review' && grid && isPositionRef(risk.positionRef) && observedRef === risk.positionRef) {
        const kind=isOrdinaryTrail(p) ? 'trail_tp' : riskKind(canonicalRiskReason(risk.reason)); // trail 停格身份由 trailPositionRef 绑定，reason 在 verify 阶段已被改写
        if (!isGridBasedRisk(kind) || (!gridOnlyBlocked && !unverifiedGridRisk[mkt])) deferredOrdinaryTrailStops.push({act:'stop',market:mkt,range:grid.range,reason:`pending risk stop retry (${risk.reason})`,
          independentRisk:true,reviewStop:true,retryPendingRisk:true,riskPositionRef:risk.positionRef,
          riskKind:kind,expectedPendingHash:hash(p)});
        else lines.push(`PENDING STOP ${mkt}: prior grid loss is not bound to this position; manual review required`);
      } else if (validPendingRisk(risk) && !grid && observedFlat) {
        deferredOrdinaryTrailStops.push({act:'stop',market:mkt,reason:'verify pending risk stop without exchange writes',
          independentRisk:true,reviewStop:true,verifyOnly:true,expectedPendingHash:hash(p)});
      }
      continue;
    }
    if (unresolvedCreates[mkt] === 'unknown') {
      actions.push({ act:'hold-unknown-create', market:mkt });
      lines.push(`PENDING CREATE ${mkt}: outcome unknown — manual review required; no automatic stop`);
      const grid = grids.find(g => g.market === mkt), risk = p.riskStop;
      const position = (obs.positions || []).find(item => item.market === mkt);
      const observedFlat = !position || (finiteNumber(position.size) && Number(position.size) === 0);
      if (validPendingRisk(risk) && risk.phase !== 'awaiting-grid-review' && grid && isPositionRef(risk.positionRef) && obs.positionRefs?.[mkt] === risk.positionRef) {
        const kind=isOrdinaryTrail(p) ? 'trail_tp' : riskKind(canonicalRiskReason(risk.reason)); // trail 停格身份由 trailPositionRef 绑定，reason 在 verify 阶段已被改写
        if (!isGridBasedRisk(kind) || (!gridOnlyBlocked && !unverifiedGridRisk[mkt])) deferredOrdinaryTrailStops.push({act:'stop',market:mkt,range:grid.range,reason:`pending risk stop retry (${risk.reason})`,
          independentRisk:true,reviewStop:true,retryPendingRisk:true,riskPositionRef:risk.positionRef,
          riskKind:kind,expectedPendingHash:hash(p)});
        else lines.push(`PENDING CREATE ${mkt}: prior grid loss requires manual review`);
      } else if (validPendingRisk(risk) && !grid && observedFlat) {
        deferredOrdinaryTrailStops.push({act:'stop',market:mkt,reason:'verify pending risk stop without exchange writes',
          independentRisk:true,reviewStop:true,verifyOnly:true,expectedPendingHash:hash(p)});
      } else if (!validPendingRisk(risk) && risk?.status === 'pending' && typeof risk.reason === 'string' &&
          risk.reason && Number.isFinite(Date.parse(risk.at))) {
        // Only old, position-bound trailing retries may use the legacy path.
        // An unbound legacy stop stays latched until current risk is re-planned.
        const trailFields = Object.prototype.hasOwnProperty.call(p, 'trailPositionRef')
          ? { trailPositionRef:p.trailPositionRef } : /AUTO_TRAIL/.test(risk.reason) ? { trailPositionRef:null } : null;
        if (trailFields) deferredTrailingRiskStops.push({ act:'stop', market:mkt, ...(grid ? {range:grid.range} : {}), ...trailFields,
          reason:`pending risk stop retry (${risk.reason})`, independentRisk:true, retryPendingRisk:true });
      }
      continue;
    }
    const g = grids.find((x) => x.market === mkt);
    // Older pending trail stops predate position references. Mark them as
    // trailing even when the grid is absent from the observation: the grid may
    // reappear before act runs, and the missing identity must fail closed.
    // 重试必须携带原始停格的 riskKind：verify 阶段的 reason 已被改写为
    // "pending stop verify..."，riskKind 无法再从 reason 还原 kind——缺失时
    // confirmCurrentRisk 白名单拒绝 'other'，pending 永久卡死（12-05 HYPE 卡 8h+）。
    const trailFields = Object.prototype.hasOwnProperty.call(p, 'trailPositionRef')
      ? { trailPositionRef: p.trailPositionRef, riskKind: riskKind(String(p.reason || '')) }
      : /AUTO_TRAIL/.test(String(p.reason || '')) ? { trailPositionRef: null, riskKind: riskKind(String(p.reason || '')) } : {};
    if (!g) {
      // grid absent from config — act must confirm no residue before the entry is released
      actions.push({ act: "stop", market: mkt, ...trailFields, reason: `pending stop verify (${p.at}): grid absent from config — confirm flat, then clear ledger` });
      lines.push(`PENDING STOP verify planned for ${mkt} (grid absent from config)`);
      continue;
    }
    const pos = (obs.positions || []).find((pp) => pp.market === mkt);
    const hasResidue = pos && Math.abs(num(pos.size)) > 0;
    const retry = { act: "stop", market: mkt, range: g.range, ...trailFields, reason: `pending stop retry (${p.reason})${hasResidue ? " — residue position present" : ""}` };
    if (isOrdinaryTrail(p)) deferredOrdinaryTrailStops.push(retry);
    else { actions.push(retry); lines.push(`PENDING STOP retry planned for ${mkt} (queued ${p.at})`); }
  }

  // ---------- market data (degradable): only range/price logic depends on it ----------
  let tmap = null;
  let tickersOk = true;
  // BG_OFFLINE=1    : skip market data entirely (file-level effects stay testable, air-gapped debug)
  // BG_TICKERS_FILE : deterministic ticker JSON — replaces the network call (regression tests)
  const offline = process.env.BG_OFFLINE === "1";
  const tickersFile = process.env.BG_TICKERS_FILE;
  try {
    if (offline) {
      tickersOk = false;
      lines.push("TICKERS OFFLINE (BG_OFFLINE=1) — price-based rules skipped this round; pnl/risk rules still active");
    } else {
      const tickers = tickersFile ? JSON.parse(fs.readFileSync(tickersFile, "utf8")) : await getTickers();
      if (!Array.isArray(tickers) || !tickers.length) throw new Error("empty/malformed ticker response");
      tmap = new Map(tickers.map((t) => [t.symbol, t]));
    }
  } catch (e) {
    tickersOk = false;
    lines.push(`TICKERS UNAVAILABLE (${String(e.message).slice(0, 60)}) — price-based rules skipped this round; pnl/risk rules still active`);
  }
  const priceOf = (mkt) => {
    if (!tmap) return NaN;
    const t = tmap.get(apiSym(mkt));
    return t && finiteNumber(t.lastPrice) && Number(t.lastPrice) > 0 ? Number(t.lastPrice) : NaN;
  };
  const fundingOf = (mkt) => {
    const p = (obs.positions || []).find((pp) => pp.market === mkt);
    return p ? (Number(p.fundingRaw) || 0) : 0;
  };

  // ---------- backstop reconciliation: enabled/disabled grids must carry native protection ----------
  const wantTP = Number(cfg.takeProfitPct), wantSL = Number(cfg.stopLossPct);
  for (const g of grids) {
    if (gridOnlyBlocked || (pending[g.market] && unresolvedCreates[g.market] !== 'prepared' && !unsentDeadGridReviews[g.market]) || heldByUser(g.market) || manualCorrupt) continue; // do not override explicit user intention
    const bad = g.nativeTP === null || g.nativeSL === null
      || Number(g.nativeTP) !== wantTP || Number(g.nativeSL) !== wantSL
      || g.nativeCloseOnStop !== true;
    if (bad) {
      actions.push({ act: "protect", market: g.market, tp: wantTP, sl: wantSL, closeOnStop: true,
        ...(unsentDeadGridReviews[g.market] ? {expectedPendingHash:hash(pending[g.market]),expectedGrid:{range:g.range,
          direction:g.direction,count:g.count,allocationRaw:g.allocationRaw,status:g.status,
          nativeTP:g.nativeTP,nativeSL:g.nativeSL,nativeCloseOnStop:g.nativeCloseOnStop,
          positionRef:isPositionRef(obs.positionRefs?.[g.market]) ? obs.positionRefs[g.market] : null,
          unboundPosition:observedExposure(g.market)}} : {}),
        reason: `backstop missing/mismatch (TP=${g.nativeTP} SL=${g.nativeSL} close=${g.nativeCloseOnStop})` });
      lines.push(`PROTECT ${g.market}: restoring native TP=${wantTP} SL=${wantSL} closeOnStop=true`);
    }
  }

  // ---------- per-grid rules ----------
  for (const g of grids) { // 阶段标签只控制是否规划新增仓位，风控复评两阶段都做
    if (pendingForRisk[g.market]) continue; // handled by pending-stop retry above
    const hardRiskOnly = !!pendingTrailRisk[g.market];
    if(heldByUser(g.market)||manualCorrupt){lines.push(`MANUAL HOLD ${g.market}: automatic rotation disabled; account breaker/pending cleanup still active`);continue;}
    const [lo, hi] = g.range.map(Number);
    const price = priceOf(g.market);
    const allocRaw = Number(g.allocationRaw || 0);
    const effPct = allocRaw ? ((Number(g.pnlRaw || 0) + fundingOf(g.market)) / allocRaw) * 100 : g.pnlPct;
    let reason = null;
    if (gridOnlyBlocked || unverifiedGridRisk[g.market]) {
      // The old grid's realized loss does not prove that a replacement
      // position is at risk. Only position-level safety rules may act here.
      lines.push(`GRID ${g.market}: awaiting identity review; old grid PnL is not reused as new-position risk`);
    } else if (g.status === "Disabled") {
      // Disabled with pnl beyond thresholds = exchange backstop fired -> rotate.
      // Disabled with pnl inside thresholds = manual pause by the user -> leave untouched
      // (pending-stop retries above are the only path that touches those).
      if (isFinite(effPct) && ((!hardRiskOnly && effPct >= cfg.takeProfitPct) || effPct <= -cfg.stopLossPct)) {
        reason = `backstop fired (pnl ${effPct.toFixed(2)}%) — rotate`;
      } else {
        lines.push(`GRID ${g.market} DISABLED but pnl ${Number(effPct).toFixed(2)}% within thresholds — likely manual pause, leaving untouched`);
      }
    } else if (!hardRiskOnly && isFinite(effPct) && effPct >= cfg.takeProfitPct) reason = `TP: pnl ${effPct.toFixed(2)}% (funding-adj) >= ${cfg.takeProfitPct}%`;
    else if (isFinite(effPct) && effPct <= -cfg.stopLossPct) reason = `SL: pnl ${effPct.toFixed(2)}% (funding-adj) <= -${cfg.stopLossPct}%`;
    else if (!hardRiskOnly && tickersOk && isFinite(price) && isFinite(lo) && isFinite(hi)) {
      if (price < lo * (1 - cfg.exitBufferPct / 100)) reason = `OUT_OF_RANGE: price ${price} < low ${lo} - ${cfg.exitBufferPct}%`;
      else if (price > hi * (1 + cfg.exitBufferPct / 100)) reason = `OUT_OF_RANGE: price ${price} > high ${hi} + ${cfg.exitBufferPct}%`;
    }
    // liquidation danger (position-level safety net) — position data survives ticker outage
    const pos = (obs.positions || []).find((p) => p.market === g.market);
    if (pos) {
      const mark = num(pos.mark), liq = num(pos.liq);
      if (isFinite(mark) && isFinite(liq) && mark > 0) {
        const dist = Math.abs(mark - liq) / mark * 100;
        if (dist < cfg.liqDangerPct) reason = `LIQ_DANGER: mark ${mark} is ${dist.toFixed(1)}% from liq ${liq}`;
      }
      const posSl = finiteNumber(cfg.positionStopLossPct) ? Number(cfg.positionStopLossPct) : 150;
      if ((!reason || riskKind(reason) !== 'liquidation') && cfg.autoExitsEnabled === true &&
          (g.status !== 'Disabled' || machineDisabledRisk[g.market] || !!reason) &&
          finiteNumber(pos.pnlPct) && Number(pos.pnlPct) <= -posSl)
        reason = `AUTO_SL: position pnl ${Number(pos.pnlPct).toFixed(1)}% <= -${posSl}%`;
    }
    lines.push(`GRID ${g.market} ${g.direction} ${g.range.join("~")} pnl=${g.pnlPct}% value=${g.value}${reason ? "  -> " + reason : "  ok"}`);
    if (reason) {
      let protectionUnconfirmed=false;
      // Stop takes precedence over protection repair. If the grid-only stop
      // cannot identify its open position, retain the missing-protection warning.
      for (let i = actions.length - 1; i >= 0; i--) {
        if (actions[i].act === "protect" && actions[i].market === g.market) {
          if (isGridBasedRisk(riskKind(reason)) && !isPositionRef(obs.positionRefs?.[g.market]) && !observedExposure(g.market).flat)
            protectionUnconfirmed=true;
          actions.splice(i, 1);
        }
      }
      if (!actions.some((a) => a.market === g.market && a.act === "stop")) {
        actions.push({ act: "stop", market: g.market, range: g.range, reason,
          ...(protectionUnconfirmed ? {protectionUnconfirmed:true} : {}) });
      }
      if (protectionUnconfirmed) lines.push(`BACKSTOP ${g.market}: protection is unconfirmed; manual review required`);
    }
  }

  // ---------- auto exits (gated by cfg.autoExitsEnabled) ----------
  // Ticker-independent by design: reads gridRows[].price / positions[].mark straight
  // from the snapshot, so breach detection survives getTickers() outages (10-08 lesson).
  // Plans dwell-tracked range exits + position-level SL/TP; never duplicates an
  // already-planned stop. Does nothing when the gate is off.
  if (cfg.autoExitsEnabled) {
    const { planAutoExits } = require("./auto_exits.cjs");
    planAutoExits({ ROOT, identity, cfg, obs, grids, pending:pendingForRisk,
      hardRiskOnly:{...pendingTrailRisk,...unverifiedGridRisk,...machineDisabledRisk},
      allowMachineDisabledRisk:machineDisabledRisk, heldByUser, manualCorrupt, actions, lines });
  }
  for (const retry of deferredTrailingRiskStops) {
    if (!actions.some(a => a.act === 'stop' && a.market === retry.market)) {
      actions.push(retry);
      lines.push(`PENDING RISK STOP ${retry.market}: retrying an independently planned exit`);
    } else lines.push(`PENDING RISK STOP ${retry.market}: fresh exit takes priority over old trailing retry`);
  }
  for (const retry of deferredOrdinaryTrailStops) {
    if (!actions.some(a => a.act === 'stop' && a.market === retry.market)) {
      actions.push(retry);
      lines.push(`PENDING STOP ${retry.market}: retry remains bound to its original position`);
    } else lines.push(`PENDING STOP ${retry.market}: fresh hard-risk exit takes priority`);
  }
  // Fresh hard-risk actions must bind to the exact pending record they supersede.
  // Ordinary retries retain their original trailing-position guard.
  for (const action of actions) {
    const entry = pendingTrailRisk[action.market] || (unresolvedCreates[action.market] === 'unknown' ? pending[action.market] : null);
    if (action.act !== 'stop' || !entry || action.reviewStop || deferredOrdinaryTrailStops.includes(action)
        || deferredTrailingRiskStops.includes(action)) continue;
    action.independentRisk = true;
    action.reviewStop = true;
    action.expectedPendingHash = hash(entry);
    const ref = obs.positionRefs?.[action.market];
    action.riskPositionRef = !action.reason.startsWith('circuit breaker:') && isPositionRef(ref) ? ref : null;
    // 保留分支已显式携带的 kind（trail 停格 verify 的 reason 已被改写，从 reason
    // 反推会得 'other' 覆盖正确的 trail_tp——12-05 HYPE 卡死链第三环）
    if (!action.riskKind) action.riskKind = riskKind(action.reason);
  }

  // ---------- dead grid rotation: ledger flat for deadGridHours -> rotate out ----------
  // ETH lesson: a calm-major grid can sit for days with zero fills, silently occupying
  // a slot. Track per-symbol ledger samples every round; zero delta over the window
  // (and enough history to judge) means the market stopped visiting the grid — rotate.
  const deadHours = Number(cfg.deadGridHours) > 0 ? Number(cfg.deadGridHours) : 48;
  const activityPath = path.join(ROOT, "state", "grid_activity.json");
  let activity = {};
  try { activity = JSON.parse(fs.readFileSync(activityPath, "utf8")); } catch {}
  if (!plainObject(activity)) activity = {};
  const nowMs = Date.now();
  const freshActivity = new Set();
  const historyOk = (e) => plainObject(e) && finiteNumber(e.vol) && Number(e.vol) >= 0
    && Array.isArray(e.samples) && e.samples.every((s, i, all) => plainObject(s)
      && finiteNumber(s.at) && Number(s.at) >= 0 && Number(s.at) <= nowMs
      && finiteNumber(s.vol) && Number(s.vol) >= 0
      && (i === 0 || (Number(s.at) >= Number(all[i - 1].at) && Number(s.vol) >= Number(all[i - 1].vol))))
    && (!e.samples.length || Number(e.vol) === Number(e.samples[e.samples.length - 1].vol));
  for (const l of Array.isArray(obs.ledger) ? obs.ledger : []) {
    if (!plainObject(l) || typeof l.symbol !== "string" || !/^[A-Za-z0-9]+_USDC_PERP$/.test(l.symbol)
      || !finiteNumber(l.vol) || Number(l.vol) < 0) continue;
    const vol = Number(l.vol);
    const stored = activity[l.symbol];
    const valid = historyOk(stored);
    if (stored !== undefined && !valid) lines.push(`GRID ACTIVITY INVALID ${l.symbol}: history ignored; dead-grid warmup restarted`);
    const e = valid ? { vol: Number(stored.vol), samples: stored.samples.map(s => ({ at: Number(s.at), vol: Number(s.vol) })) } : { vol: null, samples: [] };
    if (e.vol !== null && vol < e.vol) e.samples = []; // ledger reset (grid rebuilt) -> warmup restarts
    e.vol = vol;
    e.samples.push({ at: nowMs, vol });
    e.samples = e.samples.filter((s) => nowMs - s.at <= (deadHours + 6) * 3600000); // +6h 容忍漏跑轮次，避免恰好在判定边界的基线样本被修剪
    activity[l.symbol] = e;
    freshActivity.add(l.symbol);
  }
  let activitySaved = true;
  try { writeAtomic(activityPath, JSON.stringify(activity, null, 2)); }
  catch (e) { activitySaved = false; lines.push(`GRID ACTIVITY WRITE FAILED: ${String(e.message).slice(0, 140)} — dead-grid rotation skipped; risk exits preserved`); }
  for (const g of activitySaved ? grids : []) {
    if (gridOnlyBlocked || manualCorrupt || g.status === "Disabled" || (pending[g.market] && unresolvedCreates[g.market] !== 'prepared') || heldByUser(g.market)) continue;
    if (!freshActivity.has(g.symbol)) continue; // no current ledger observation means activity is unknown
    if (actions.some((a) => a.market === g.market && a.act === "stop")) continue;
    const e = activity[g.symbol];
    if (!e || !Array.isArray(e.samples) || !e.samples.length) continue;
    const cutoff = nowMs - deadHours * 3600000;
    const baseline = e.samples.find((s) => s.at <= cutoff);
    if (!baseline) continue; // warmup: less than deadHours of tracking on this grid
    const delta = (Number(e.vol) || 0) - Number(baseline.vol);
    if (delta >= 1) continue; // produced fills within the window
    const sp = (Number(g.range[1]) - Number(g.range[0])) / Math.max(Number(g.range[0]), 1e-12) / Math.max(Number(g.count) - 1, 1) * 100;
    actions.push({ act: "stop", market: g.market, range: g.range, reason: `DEAD_GRID: ledger flat for ${deadHours}h (spacing ${sp.toFixed(2)}%/grid produced no fills) — rotate out` });
    lines.push(`DEAD GRID ${g.market}: zero fills in ${deadHours}h — rotating out (slot freed for a live candidate)`);
  }
  // Every stop source, including dead-grid rotation, supersedes protection repair.
  for (let i = actions.length - 1; i >= 0; i--) {
    if (actions[i].act === "protect") {
      const stop=actions.find(a=>a.act==='stop' && a.market===actions[i].market);
      if (stop) {
        if (riskKind(stop.reason)==='dead_grid') {
          stop.protectionUnconfirmed=true;lines.push(`BACKSTOP ${stop.market}: protection is unconfirmed; manual review required`);
        }
        actions.splice(i, 1);
      }
    }
  }
  // These stops came from independent risk rules, never from the create intent.
  for (const a of actions) if (a.act === 'stop' && unresolvedCreates[a.market]) a.independentRisk = true;
  for (const a of actions) if (a.act === 'stop' && !a.reviewStop && !Object.prototype.hasOwnProperty.call(a,'trailPositionRef')) {
    a.ordinaryStop = true;
    a.riskKind = riskKind(a.reason);
    const ref = obs.positionRefs?.[a.market];
    a.riskPositionRef = a.riskKind !== 'breaker' && isPositionRef(ref) ? ref : null;
  }
  for (const a of actions) if (a.act === 'stop' && isGridBasedRisk(a.riskKind)) {
    const g=grids.find(item=>item.market===a.market);
    if (g) a.expectedGrid={range:g.range,direction:g.direction,count:g.count,allocationRaw:g.allocationRaw,status:g.status};
    if (!isPositionRef(a.riskPositionRef)) a.expectedUnboundPosition=observedExposure(a.market);
  }
  // Record grid-only and dead-grid reviews before the browser executor is
  // needed. A lost session must not erase the position-bound review barrier.
  const replacedPreparedCreates=new Set();
  if (process.env.DRYRUN !== '1' && !gridOnlyBlocked) for (const a of actions) {
    const deadGrid=a.riskKind==='dead_grid';
    if (a.act !== 'stop' || a.ordinaryStop !== true || !isGridReviewRisk(a.riskKind)) continue;
    const prior=pending[a.market] ?? null;
    if (prior && createIntentState(prior)!=='prepared') continue;
    const record={kind:'ordinary_stop',stopProtocol:1,stopIntentId:require('node:crypto').randomUUID(),phase:'prepared',
      accountKey:identity.accountKey,at:new Date().toISOString(),reason:a.reason,requiresManual:true,
      manualReason:deadGrid?'dead-grid-review':isPositionRef(a.riskPositionRef)?'grid-risk-review':'unbound-grid-risk',
      ...(isPositionRef(a.riskPositionRef) ? {positionRef:a.riskPositionRef} : {}),
      ...(a.protectionUnconfirmed === true ? {protectionUnconfirmed:true} : {}),...(prior ? {priorStop:prior} : {})};
    const request={op:'mark-grid-review',market:a.market,accountKey:identity.accountKey,expectedPriorHash:hash(prior),record};
    if (pendingCommand(request)) {
      pending[a.market]=record;a.preparedGridReviewId=record.stopIntentId;a.preparedGridReviewHash=hash(record);
      if(prior)replacedPreparedCreates.add(a.market);
      lines.push(`PENDING STOP ${a.market}: grid review durably held before execution`);
    } else {
      a.gridReviewPreflightFailed=true;
      previousFailedMarket=a.market;gridOnlyBlocked=true;
      const guarded=pendingCommand({op:'guard-grid-review',accountKey:identity.accountKey});
      carryGridReviewFailure=!guarded;
      lines.push(`PENDING STOP ${a.market}: could not persist grid review; no grid-only request may be sent`);
      if(carryGridReviewFailure)lines.push('PENDING SAFETY: fallback flag was not durable; manual intervention required');
      // The failed write may have renamed its record before fsync failed, or a
      // concurrent writer may have won. Re-read rather than plan over stale state.
      try {
        const latest=JSON.parse(fs.readFileSync(pendPath,'utf8'));
        if (!pendingStructOk(latest) || Object.values(latest).some(p=>p.accountKey!==identity.accountKey)) throw Error('invalid pending');
        pending=latest;
      } catch (error) {if(error.code==='ENOENT')pending={};else pendCorrupt=true;}
      break;
    }
  }
  for (let i=actions.length-1;i>=0;i--) if (actions[i].act==='clear-prepared-create' && replacedPreparedCreates.has(actions[i].market)) actions.splice(i,1);
  if (gridOnlyBlocked) {
    // A newly detected storage failure may occur after the first risk pass.
    // Do not let a stale grid plan suppress an independent position stop.
    for (const g of grids) {
      if (heldByUser(g.market) || manualCorrupt || cfg.autoExitsEnabled!==true) continue;
      const pos=(obs.positions || []).find(p=>p.market===g.market);
      const threshold=finiteNumber(cfg.positionStopLossPct)?Number(cfg.positionStopLossPct):150;
      if (!pos || !finiteNumber(pos.pnlPct) || Number(pos.pnlPct)>-threshold ||
          actions.some(a=>a.act==='stop' && a.market===g.market && !isGridReviewRisk(a.riskKind || riskKind(a.reason)))) continue;
      const ref=obs.positionRefs?.[g.market], entry=pending[g.market], state=createIntentState(entry);
      const currentRef=isPositionRef(ref)?ref:null;
      const a={act:'stop',market:g.market,range:g.range,reason:`AUTO_SL: position pnl ${Number(pos.pnlPct).toFixed(1)}% <= -${threshold}%`,
        riskKind:'position_sl',riskPositionRef:currentRef};
      if (entry && (isOrdinaryStop(entry) || isOrdinaryTrail(entry) || isStopReview(entry) || state==='unknown'))
        Object.assign(a,{independentRisk:true,reviewStop:true,expectedPendingHash:hash(entry)});
      else {a.ordinaryStop=true;if(state==='prepared')a.independentRisk=true;}
      actions.push(a);
    }
    for (let i=actions.length-1;i>=0;i--) {
      if (actions[i].act==='protect') actions.splice(i,1);
      else if (actions[i].act==='stop' && isGridReviewRisk(actions[i].riskKind || riskKind(actions[i].reason)))
        actions[i].gridReviewPreflightFailed=true;
    }
    if (carryGridReviewFailure && !actions.some(a=>a.gridReviewPreflightFailed===true))
      actions.push({act:'stop',market:previousFailedMarket || '*',reason:'grid review persistence unconfirmed',gridReviewPreflightFailed:true});
  }

  // ---------- plan replacements for freed slots ----------
  const stops = actions.filter((a) => a.act === "stop").map((a) => a.market);
  const remaining = grids.filter((g) => !stops.includes(g.market)).map((g) => g.market);
  const slots = cfg.maxGrids - remaining.length;
  const ecoOf = (perpName) => {
    const base = perpBase(perpName);
    const ecos = cfg.ecosystems && typeof cfg.ecosystems === 'object' && !Array.isArray(cfg.ecosystems) ? cfg.ecosystems : {};
    for (const [eco, list] of Object.entries(ecos)) if (Array.isArray(list) && list.includes(base)) return eco;
    return base; // unknown symbols cluster by themselves
  };
  // analysis cache (used by replacement planning and paper directional tracking)
  const anaPath = path.join(ROOT, "state", "analysis.json");
  let ana = null;
  let anaAgeMin = Infinity;
  try {
    ana = JSON.parse(fs.readFileSync(anaPath, "utf8"));
    anaAgeMin = (Date.now() - new Date(ana.generatedAt).getTime()) / 60000;
    if (ana.schemaVersion !== 2 || ana.configHash !== analysisConfigHash(cfg) || ana.accountKey !== identity.accountKey) ana = null;
    if (!Array.isArray(ana?.top)) ana = null;
    if (!Number.isFinite(anaAgeMin) || anaAgeMin < 0 || anaAgeMin > cfg.analysisMaxAgeMin) ana = null;
  } catch {}
  // whether new grids are allowed at all: breaker states, corrupt risk file, ticker outage,
  // or a queued pending stop (cleanup before new risk) all veto creation
  const corruptFlagExists = fs.existsSync(path.join(ROOT, "state", "pending_corrupt.json"));
  if (orphanPositions.length) lines.push(`ORPHAN POSITIONS (no grid): ${orphanPositions.map((p) => p.market).join(", ")} — new-risk blocked; pending verification still runs`);
  const chainHealth = directionHealth(ROOT, identity.accountKey, cfg);
  if (chainHealth.blocked && chainHealth.reason === 'expired-snapshot') lines.push(`DIRECTION DEGRADED: expired-snapshot — building on manual global directive (chain analysis stale >5h)`);
  else if (chainHealth.blocked) lines.push(`DIRECTION BLOCKED: ${chainHealth.reason} — no new grids; existing risk exits remain active`);
  if (cloudDirectionBlock) lines.push(`DIRECTION BLOCKED: cloud event ${cloudDirectionBlock} — no new grids; existing risk exits remain active`);
  const mayCreate = !manualCorrupt && !manualPauses["*"] && obs.marketDataAvailable !== false && breaker === null && riskWriteOk && !riskCorrupt && !pendCorrupt && !corruptFlagExists && !gridOnlyBlocked && tickersOk
    && Object.keys(pending).length === 0 && orphanPositions.length === 0
    && !(chainHealth.blocked && chainHealth.reason !== 'expired-snapshot') && !cloudDirectionBlock; // 过期回退手动指令（2026-12-04 拍板③），其余 block 原因仍硬拦
  // phase semantics: risk exits must never wait for market analysis. When stops are
  // planned, defer creation to phase 2 (run_round re-observes, then BG_PHASE=creates);
  // when nothing needs to stop, plan creations inline. Phase 2 only creates.
  const repairs = actions.filter(a=>a.act==="protect");
  if (!PHASE2 && (stops.length > 0 || repairs.length > 0) && mayCreate && slots > 0) {
    fs.writeFileSync(path.join(ROOT, "state", "needs_create_plan"), String(Date.now()));
    lines.push(`CREATE PLANNING DEFERRED to phase 2 (${stops.length} risk exit(s) execute first)`);
  }
  // 有风险退出的轮次一律延后创建（两段式）：本阶段只执行退出，下轮 phase 1 无退出时才内联规划
  const planCreatesNow = mayCreate && slots > 0 && stops.length === 0 && repairs.length === 0;
  if (PHASE2 && stops.length > 0) {
    // phase 2 复评发现新的风险退出 → 立即执行，补仓再次顺延（下一轮 phase 1 无退出时内联规划）
    fs.writeFileSync(path.join(ROOT, "state", "needs_create_plan"), String(Date.now()));
    lines.push(`PHASE 2 defer: ${stops.length} risk exit(s) planned — creation deferred to next round`);
  }
  if (planCreatesNow) {
    // remaining risk budget for grid-configured stop-loss amounts (forward-looking):
    // sum over kept grids of allocation*SL% + exit-cost buffer, all within equity*budget
    const eqN = isFinite(eq) ? eq : 0;
    let usedRisk = 0;
    for (const m of remaining) {
      const g = grids.find((x) => x.market === m);
      if (g) {
        // budget premise: use the grid's ACTUAL stored native SL when it is looser than
        // config (protect reconciliation not yet confirmed) — conservative, never optimistic
        const effSl = Math.max(Number(g.nativeSL) || 0, wantSL);
        usedRisk += Number(g.allocationRaw || 0) * (effSl / 100);
      }
    }
    const exitCostBuffer = Number(cfg.exitCostBufferUsd);
    const budget = eqN * (cfg.riskBudgetPct / 100) - exitCostBuffer;
    if (!ana) {
      console.log("analysis stale/missing -> recomputing ...");
      try {
        const { execFileSync } = require("node:child_process");
        const ex = [...remaining, ...stops].map((m) => apiSym(m));
        execFileSync(process.execPath, [path.join(ROOT, "scripts", "analyze.cjs")], {
          env: { ...process.env, EXCLUDE: ex.join(",") }, stdio: "inherit", timeout: 300000,
        });
        ana = JSON.parse(fs.readFileSync(path.join(ROOT, "state", "analysis_replacements.json"), "utf8"));
        if (ana.schemaVersion !== 2 || ana.configHash !== analysisConfigHash(cfg) || ana.accountKey !== identity.accountKey || !Array.isArray(ana.top)) throw Error("analysis contract mismatch");
        anaAgeMin = 0;
      } catch (e) {
        // analysis failure must never discard already-planned stops — only creation is cancelled
        ana = null;
        lines.push(`ANALYZE_FAILED (${String(e.message).slice(0, 80)}) — stops/protects still execute; replacement creation cancelled this round`);
      }
    }
    let created = 0;
    let plannedRisk = 0;
    let plannedMargin = 0;
    const ecoCount = {};
    for (const m of remaining) ecoCount[ecoOf(m)] = (ecoCount[ecoOf(m)] || 0) + 1;
    // 不可行降级表（act 在建格 validate 被确定性拒绝后写入）：降级期内该市场不进候选，
    // 次优候选顶上；期满自动重新入围（可行则建格，仍不可行则再降）。
    const infeasible = loadInfeasible(ROOT, identity.accountKey);
    if (ana) for (const cand of ana.top) {
      if (created >= slots) break;
      const mkt = cand.symbol.replace("_USDC_PERP", "-PERP");
      if (grids.some((g) => g.market === mkt) || remaining.includes(mkt) || stops.includes(mkt)) continue;
      const demoted = infeasible[mkt];
      if (demoted) { lines.push(`PLAN skip ${mkt}: infeasible until ${demoted.until} (${demoted.reason})`); continue; }
      const latestTicker = tmap?.get(cand.symbol);
      if (!finiteNumber(latestTicker?.quoteVolume) || Number(latestTicker.quoteVolume) < cfg.minQvol24h) { lines.push(`PLAN skip ${mkt}: liquidity below configured minimum or unknown`); continue; }
      if (!Number.isFinite(priceOf(mkt))) { lines.push(`PLAN skip ${mkt}: current price unknown`); continue; }
      // quality gate: sorted desc by score — first failing candidate means the rest are worse
      if (!finiteNumber(cand.score)) { lines.push(`PLAN skip ${mkt}: score unavailable`); continue; }
      if (cand.score < cfg.minScore) { lines.push(`PLAN stop: best remaining score ${cand.score} < min ${cfg.minScore} — slot stays empty`); break; }
      const directive = directionDecision(ROOT, identity.accountKey, mkt, cfg);
      if (directive.blocked) {
        lines.push(`PLAN skip ${mkt}: direction blocked (${directive.reason})`);
        continue;
      }
      const dir = directive.direction;
      // 方向强制策略（2026-11-28 用户拍板）：中性格不再建——指令为 Neutral 时槽位
      // 保持空置（观望语义），只有 Long/Short 才建格。config requireDirection=true
      // 开启；存量中性格不受影响（指令只作用于新格）。
      if ((cfg.requireDirection === true || mkt === "XMR-PERP") && dir === "Neutral") {
        lines.push(`PLAN skip ${mkt}: neutral directive + requireDirection — no-direction grids disabled`);
        continue;
      }
      // Short 格费率硬门：空头扎堆的币（深负费率）持仓即持续付费——ADA 11-16 案例
      // （-0.104%/次 × 八轮）实亏。只拦极端值（fundingShortBanPct=-0.05%，常态
      // ~±0.004% 距门 12 倍不误伤）；负费率只伤空头，Long/Neutral 不受限。
      const banPct = Number(cfg.fundingShortBanPct); // 百分数域：-0.05 表示 -0.05%/次
      const fr = Number(cand.fundingRate);           // 小数域：-0.0006 表示 -0.06%
      if (dir === "Short" && Number.isFinite(banPct) && banPct < 0 && Number.isFinite(fr) && fr * 100 < banPct) {
        lines.push(`PLAN skip ${mkt}: funding ${(fr * 100).toFixed(4)}% < Short ban ${(banPct * 100).toFixed(2)}% — short would pay to hold`);
        continue;
      }
      // ecosystem concentration cap (counts include kept grids, same canonical names)
      const eco = ecoOf(cand.symbol);
      if ((ecoCount[eco] || 0) >= (cfg.maxPerEcosystem || 2)) { lines.push(`PLAN skip ${mkt}: ecosystem "${eco}" already at cap ${cfg.maxPerEcosystem}`); continue; }
      // account-level forward-risk invariant: kept risk + this grid's SL amount + buffer <= budget
      // Full size first; if it doesn't fit the remaining risk budget, SHRINK to the
      // largest 50-multiple that does (>=500) instead of abandoning the slot —
      // a smaller compliant grid beats an empty one.
      const isXmr = mkt === 'XMR-PERP';
      const minimumValue = isXmr ? 300 : 500;
      let value = isXmr ? 300 : Number(cfg.gridValueUsd);
      const budgetRoom = budget - usedRisk - plannedRisk;
      const maxByRisk = Math.floor(budgetRoom / (wantSL / 100) / 50) * 50;
      if (maxByRisk < value) {
        if (maxByRisk < minimumValue) {
          lines.push(`PLAN skip ${mkt}: risk budget cannot fit minimum ${minimumValue}`);
          if (isXmr) continue;
          break;
        }
        value = maxByRisk;
        lines.push(`PLAN shrink: full ${cfg.gridValueUsd} exceeds remaining risk budget — creating ${value} instead`);
      }
      const marginCfg={...cfg,leverageCap:Math.min(cfg.leverageCap,Number(obs.accountLeverageLimit)||cfg.leverageCap)};
      let estMargin;try{estMargin=marginEstimate(value,marginCfg,cand.imfFunction);}catch{lines.push(`SKIP create ${mkt}: market IMF unknown`);continue;}
      const numAvail = num(obs.margin.availableEquity);
      // cumulative reservation: N planned grids must not all size against the same balance
      while(value>=minimumValue && numAvail-plannedMargin-marginEstimate(value,marginCfg,cand.imfFunction)<20) value-=50;
      if (value < minimumValue) { lines.push(`SKIP create ${mkt}: available equity ${(numAvail - plannedMargin).toFixed(0)} too low`); break; }
      const sizedGrid = sizeGrid(cand, value);
      if (!sizedGrid) { lines.push(`SKIP create ${mkt}: final allocation cannot support exchange minimum order size`); continue; }
      plannedMargin += marginEstimate(value,marginCfg,cand.imfFunction);
      plannedRisk += value * (wantSL / 100);
      actions.push({
        act: "create", market: mkt, urlSymbol: cand.symbol.replace("_USDC_PERP", "_USD_PERP"),
        lower: sizedGrid.lower, upper: sizedGrid.upper, count: sizedGrid.count, value,
        direction: dir,
        why: `score=${cand.score} chop=${cand.chop} r24=${cand.range24}% qvol=$${Math.round(cand.qvol24 / 1000)}k`,
      });
      remaining.push(mkt);
      ecoCount[eco] = (ecoCount[eco] || 0) + 1;
      created++;
      lines.push(`PLAN create ${mkt} ${cand.grid.lower}~${cand.grid.upper} x${cand.grid.count} $${value} dir=${dir} (score=${cand.score} chop=${cand.chop} qvol=$${Math.round(cand.qvol24 / 1000)}k; risk ${usedRisk.toFixed(0)}+${(value * wantSL / 100).toFixed(0)}/${budget.toFixed(0)})`);
    }
  } else if (slots > 0 && stops.length > 0 && !mayCreate) {
    lines.push(`PLAN hold: new grids blocked (breaker=${breaker || "off"}, riskCorrupt=${riskCorrupt}, tickersOk=${tickersOk}, pendingStops=${Object.keys(pending).length}) — freed slots stay empty this round`);
  }

  // ---------- campaign volume tracking: bind period and official response ----------
  const {parseCampaignConfig,updateCampaign,unknownView}=require('./campaign_core.cjs');
  let camp=unknownView(null);
  try {
    const current=parseCampaignConfig(read('cloudflare/assets/campaign-history.json'));
    camp=unknownView(current);
    const campPath=path.join(ROOT,'state/campaign.json');let previous=null;
    try{previous=JSON.parse(fs.readFileSync(campPath,'utf8'));if(!plainObject(previous))throw Error('invalid campaign state');}catch(e){if(e.code!=='ENOENT')throw Error('CAMPAIGN STATE UNREADABLE — original kept');}
    const next=updateCampaign(previous,current,obs,identity.accountKey);
    if(next.active)writeAtomic(campPath,JSON.stringify(next.state,null,2));
    camp=next.view;
    lines.push(!next.active?'CAMPAIGN inactive':camp.campaignVolume===null?'CAMPAIGN '+camp.campaignId+' pending verification — no cross-period fallback':'CAMPAIGN '+camp.campaignId+' volume '+camp.campaignVolume.toFixed(0)+' / '+camp.tier1+' USD ('+camp.source+') '+(camp.tier1Secured?'TIER1 SECURED':'to tier1'));
  }catch(e){lines.push('CAMPAIGN UNKNOWN: '+String(e.message).slice(0,140)+' — risk actions preserved');}

  // ---------- equity curve: one JSONL line per round ----------
  try {
    const rec = {
      at: obs.at, accountKey: identity.accountKey, dryrun: process.env.DRYRUN === "1", phase: PHASE2 ? "creates" : "risk",
      equity: num(obs.margin.totalEquity),
      available: num(obs.margin.availableEquity),
      ledgerPnl: +grids.reduce((s, g) => s + (Number(g.pnlRaw) || 0), 0).toFixed(2),
      floatingPnl: num(obs.margin.openPnl),
      funding: +(obs.positions || []).reduce((s, p) => s + (Number(p.fundingRaw) || 0), 0).toFixed(2),
      campaignVolume: camp.campaignVolume===null?null:Math.round(camp.campaignVolume),
      campaignId: camp.campaignId, campaignSource: camp.source,
      drawdownPct: +ddPct.toFixed(2),
    };
    fs.appendFileSync(path.join(ROOT, "state", "equity_curve.jsonl"), JSON.stringify(rec) + "\n");
  } catch (e) { lines.push("equity curve append failed: " + e.message); }

  // ---------- paper directional tracking (NO real orders) ----------
  try {
    const paperPath = path.join(ROOT, "state", "directional_paper.json");
    let paper = { open: [], closed: [] };
    try { paper = JSON.parse(fs.readFileSync(paperPath, "utf8")); } catch {}
    const priceOfSym = (sym) => {
      const t = tmap ? tmap.get(sym) : null;
      const n = t && finiteNumber(t.lastPrice) ? Number(t.lastPrice) : NaN; // tmap holds ticker OBJECTS — extract the number
      return isFinite(n) && n > 0 ? n : NaN;
    };
    // mark legacy records polluted by the object-as-price bug (pre-fix entries)
    for (const p of [...paper.open, ...paper.closed]) {
      if (!finiteNumber(p.entry) || Number(p.entry) <= 0) p.invalid = true;
    }
    for (const p of paper.open) {
      if (p.invalid) continue;
      const px = priceOfSym(p.symbol);
      if (!isFinite(px)) continue;
      p.lastPrice = px;
      p.pnlPct = ((px - p.entry) / p.entry) * 100 * (p.dir === "long" ? 1 : -1);
      if (p.pnlPct <= -3 || Date.now() - new Date(p.at).getTime() > 24 * 3600e3) {
        p.closedAt = new Date().toISOString();
        p.reason = p.pnlPct <= -3 ? "adverse 3%" : "24h elapsed";
        paper.closed.push(p);
      }
    }
    // quarantine legacy-invalid opens: keep the record but free the slot/dedup
    const invalidOpen = paper.open.filter((p) => p.invalid);
    if (invalidOpen.length) {
      for (const p of invalidOpen) {
        p.closedAt = p.closedAt || new Date().toISOString();
        p.reason = p.reason || "quarantined: legacy invalid record (pre-fix object entry)";
        paper.closed.push(p);
      }
      paper.open = paper.open.filter((p) => !p.invalid);
      lines.push(`DIR-PAPER quarantined ${invalidOpen.length} legacy-invalid position(s)`);
    }
    paper.open = paper.open.filter((p) => !p.closedAt);
    if (ana && anaAgeMin < 35 && tmap && paper.open.length < 2) {
      for (const c of ana.directional || []) {
        if (paper.open.some((p) => p.symbol === c.symbol)) continue;
        const entry = priceOfSym(c.symbol);
        if (!isFinite(entry) || entry <= 0) continue;
        paper.open.push({ symbol: c.symbol, dir: c.dir, entry, at: new Date().toISOString() });
        lines.push(`DIR-PAPER open ${c.dir} ${c.symbol} @ ${entry} (drift24 ${c.drift24}%) — paper only, no real order`);
        if (paper.open.length >= 2) break;
      }
    }
    const closedValid = paper.closed.filter((p) => !p.invalid);
    const closedPnl = closedValid.reduce((s, p) => s + (p.pnlPct || 0), 0);
    lines.push(`DIR-PAPER open=[${paper.open.filter((p) => !p.invalid).map((p) => `${p.dir}:${p.symbol}:${(p.pnlPct || 0).toFixed(2)}%`).join(", ") || "-"}] closedTotal=${closedPnl.toFixed(2)}% (n=${closedValid.length}${paper.closed.some((p) => p.invalid) ? ", legacy-invalid excluded" : ""})`);
    writeAtomic(paperPath, JSON.stringify(paper, null, 2));
  } catch (e) { lines.push("DIR-PAPER tracking error: " + e.message); }

  // ---------- persist pending stops for the stop actions we just planned ----------
  for (const a of actions.filter((x) => x.act === "stop")) {
    if (a.reason && a.reason.startsWith("circuit breaker")) {
      // breaker stops are latched via risk.json; the act step will persist pending entries
    }
  }
  const { createHash } = require("node:crypto");
  let runContext;
  try { runContext = read("state/run_context.json"); } catch {}
  const runId = runContext?.runId || "manual-" + require("node:crypto").randomUUID();
  if(runContext) assertIdentity(identity, runContext.identity);
  else writeAtomic(path.join(ROOT,"state/run_context.json"),JSON.stringify({runId,identity,startedAt:obs.at,dryrun:process.env.DRYRUN==="1"}));
  const planId = require("node:crypto").randomUUID();
  writeAtomic(path.join(ROOT, "state", "actions_meta.json"), JSON.stringify({ at: obs.at, planId, runId, identity,
    configHash: createHash("sha256").update(JSON.stringify(cfg)).digest("hex"),
    actionsHash: createHash("sha256").update(JSON.stringify(actions)).digest("hex"),
    riskWriteOk, subaccountId: cfg.subaccountId ?? 3 }));
  writeAtomic(path.join(ROOT, "state", "actions.json"), JSON.stringify(actions, null, 2));
  // append log
  const logLine = `[${obs.at}] grids=${grids.length} pnl=${grids.map((g) => `${g.market}:${g.pnlPct}%`).join(" ")} actions=${actions.length ? actions.map((a) => a.act + ":" + (a.market || "")).join(",") : "none"}\n`;
  fs.appendFileSync(path.join(ROOT, "state", "log.md"), logLine);
  console.log(lines.join("\n"));
  console.log(actions.length ? `ACTIONS: ${actions.length}` : "ACTIONS: none");
})().catch((e) => { console.error("DECIDE FAILED:", e.message); process.exit(1); });
