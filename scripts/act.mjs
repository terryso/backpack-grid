// act.mjs — runs INSIDE ego-browser (ESM). Executes state/actions.json via the
// session-authenticated automation API (no UI interaction):
//   stop:    PATCH disable (closePositionsOnStop) -> wait position flat -> manual grid review.
//            No symbol-only Delete is sent: a rebuilt grid cannot be identified reliably.
//            Pending state survives restarts and new risk remains blocked until review.
//   create:  POST validate -> PATCH Upsert (with native TP/SL/closeOnStop) -> verify config,
//            verify backstops stored (self-heal once), verify orders placed (kick once).
//            If backstops still fail, the just-created grid is EMERGENCY-STOPPED, not left live.
//   protect: restore native TP/SL/closeOnStop on an existing grid and verify.
// Every step verifies; any failure aborts with non-zero exit for the caller to report.
const fs = await import("node:fs/promises");
const path = await import("node:path");
const ROOT = "__BG_ROOT__"; // placeholder injected by ego_dispatch.sh (ego-browser does not inherit cwd/env)
const { createRequire } = await import("node:module");
const requireLocal = createRequire(path.join(ROOT, "scripts/act.mjs"));
const { expectedIdentity, assertIdentity, collateralFor, validateConfig, positionsRisk, gridConfigConfirmed, gridMatchesObservation, gridConfirmed, forwardRisk, marginEstimate, manualPausesFor, same } = requireLocal("./contracts.cjs");
const { finiteNumber } = requireLocal("./state_schema.cjs");
const { positionRef, isPositionRef } = requireLocal("./position_ref.cjs");
const {verifyLease} = requireLocal("./execution_lease.cjs");
const cfg = JSON.parse(await fs.readFile(path.join(ROOT, "config.json"), "utf8"));
validateConfig(cfg);
const identity = expectedIdentity(ROOT, cfg);
const runContext = JSON.parse(await fs.readFile(path.join(ROOT, "state/run_context.json"), "utf8"));
assertIdentity(identity, runContext.identity);
const SUB = cfg.subaccountId ?? 3;
const API = "https://api.backpack.exchange";
const actionsFile = path.join(ROOT, "state/actions.json");
const actionsStat = await fs.stat(actionsFile);
const ageMin = (Date.now() - actionsStat.mtime.getTime()) / 60000;
if (ageMin > 15) {
  // a stale plan was written by an older decide round (decide failed midway?) — executing
  // it against current state would be blind. Let the next decide round re-plan instead.
  console.log(`STALE ACTIONS: actions.json is ${ageMin.toFixed(1)} min old — refusing to execute; next decide round will re-plan`);
  process.exit(2); // report refused execution, do not mark the round successful
}
const actions = JSON.parse(await fs.readFile(actionsFile, "utf8"));
const { createHash, randomUUID } = await import("node:crypto");
const meta = JSON.parse(await fs.readFile(path.join(ROOT, "state/actions_meta.json"), "utf8"));
assertIdentity(identity, meta.identity);
if(meta.runId !== runContext.runId || typeof meta.planId !== "string") throw Error("plan/run binding failed");
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
if (meta.configHash !== hash(cfg) || meta.actionsHash !== hash(actions) || meta.subaccountId !== SUB
  || !Number.isFinite(Date.parse(meta.at)) || Date.now() - Date.parse(meta.at) > 10 * 60000 || Date.parse(meta.at) > Date.now() + 60000) {
  throw new Error("action plan binding/staleness check failed");
}
const results = [];
const resultEnvelope = (status) => ({ at:new Date().toISOString(),runId:meta.runId,planId:meta.planId,identity,status,results });
async function persistResults(status="executing") { await assertExecutionLease(); const target=path.join(ROOT,"state/act_results.json");const tmp=target+".tmp";await fs.writeFile(tmp,JSON.stringify(resultEnvelope(status),null,2));await fs.rename(tmp,target); }
await persistResults("executing");
if (!actions.length) { console.log("no actions"); process.exit(0); }

// 空间按名解析+自动重建（ego 会回收 agent 空间；登录 cookies 挂 profile，重建免登录）。
// resolveBotPage 保证页面停在资产总览页（会话 origin 就绪），稳态零导航零等待。
const { resolveBotPage } = await import("file://" + "__BG_ROOT__" + "/scripts/ego_space.cjs");
const { page } = await resolveBotPage(ego, taskSpace, cfg.watch.page, (m) => console.log("EGO SPACE:", m));

async function jget(pathname) {
  const r = await page.fetch(API + pathname, { credentials: "include", timeout: 15000 });
  if (r.status !== 200) throw new Error(`GET ${pathname} -> ${r.status}`);
  return JSON.parse(r.body);
}
async function jpatch(pathname, body, beforeSend, finalGuard, onDispatch) {
  await assertExecutionLease();
  await accountCheck();
  if (beforeSend) await beforeSend();
  await assertExecutionLease();
  if (finalGuard) finalGuard(); // synchronous: no other await before dispatch
  if (onDispatch) onDispatch();
  const r = await page.fetch(API + pathname, {
    method: "PATCH", credentials: "include", timeout: 15000,
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  // 响应体不截断：validate 的 errorField 可能排在 gridStep/orders 等 echo 字段之后，
  // 截断会产生残缺 JSON——UNI 事件：合法建格被误判 unreadable、每轮失败且永不降级。
  // 限长在各打印点完成。
  return { status: r.status, body: String(r.body) };
}
async function jpost(pathname, body) {
  await assertExecutionLease();
  await accountCheck();
  await assertExecutionLease();
  const r = await page.fetch(API + pathname, {
    method: "POST", credentials: "include", timeout: 15000,
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  // 响应体不截断：validate 的 errorField 可能排在 gridStep/orders 等 echo 字段之后，
  // 截断会产生残缺 JSON——UNI 事件：合法建格被误判 unreadable、每轮失败且永不降级。
  // 限长在各打印点完成。
  return { status: r.status, body: String(r.body) };
}
const getAutomation = () => jget(`/wapi/v1/subaccount/${SUB}/automation`);
const symOf = (market) => market.replace("-PERP", "_USDC_PERP");
// production control flow lives in act_core.cjs (CJS) with injected io so the REAL
// stop/create-gate logic is executable under Node with mocked exchange access
// import.meta.url is an eval artifact under the ego-browser runner — anchor the require
// base to the real file location (round-7 #1: MODULE_NOT_FOUND before any action)
const { makeStopGrid, evaluateCreateGate, pendingStructOk } = createRequire(path.join(ROOT, "scripts/act.mjs"))("./act_core.cjs");
const { writeDemotion } = createRequire(path.join(ROOT, "scripts/act.mjs"))("./infeasible.cjs");
const { directionDecision } = createRequire(path.join(ROOT, "scripts/act.mjs"))("./grid_direction.cjs");
const { createIntentState, samePreparedCreate } = requireLocal("./pending_create.cjs");
const { isStopReview, isOrdinaryStop, canClearPreparedStop, isUnsentDeadGridReview } = requireLocal("./pending_stop.cjs");
const { isGridReviewRisk, sameUnboundPosition, matchesObservedExposure, liveRiskConfirmed } = requireLocal("./live_risk.cjs");
const nodeProcess = requireLocal("node:process");
const { spawnSync } = requireLocal("node:child_process");
const pendingVersions = new WeakMap();
const pendingVersion = raw => raw === null ? 'missing' : createHash('sha256').update(raw).digest('hex');
const PY = "__PY_BIN__";
// ego's process.execPath is an Electron helper, not the standalone Node CLI.
const NODE = "__NODE_BIN__";

// All ledger mutations share a kernel lock and compare their original file
// version before writing. A dead writer releases the lock automatically.
function pendingTransaction(request) {
  if (PY.startsWith('__') || NODE.startsWith('__')) throw Error('interpreter path not injected');
  const child = spawnSync(PY, [path.join(ROOT, 'scripts/with_lock.py'), '--name', 'pending', '--wait', '5',
    NODE, path.join(ROOT, 'scripts/pending_store.cjs')], {
    input:JSON.stringify(request), encoding:'utf8', timeout:9000, env:{...nodeProcess.env, BG_ROOT:ROOT},
  });
  let result;
  try { result = JSON.parse(child.stdout); } catch {}
  if (child.error || child.status !== 0 || !result?.ok) {
    const code = result?.code || (child.status === 3 ? 'PENDING_LOCK_BUSY' : child.error?.code) || 'PENDING_ERROR';
    throw Object.assign(new Error('pending transaction failed'), { code });
  }
  return result;
}

function requirePlannedDirection(action) {
  if (action.market === 'XMR-PERP' && (cfg.xmrAutoGrid !== true || Number(action.value) !== 300)) {
    const error = new Error('XMR auto grid requires explicit enable and 300 USD allocation');
    error.code = 'DIRECTION_REPLAN';
    throw error;
  }
  const current = directionDecision(ROOT, identity.accountKey, action.market, cfg);
  if (current.blocked || ((cfg.requireDirection === true || action.market === "XMR-PERP") && current.direction === "Neutral") || current.direction !== action.direction) {
    const error = new Error(`direction changed after planning or is Neutral${current.reason ? ': ' + current.reason : ''}; create must be replanned`);
    error.code = 'DIRECTION_REPLAN';
    throw error;
  }
}

// Persist the issued transition durably with no asynchronous gap before the
// exchange dispatch. If it fails after rename, the outcome remains uncertain;
// recovery never treats an uncertain create as authority to stop another grid.
function issuePreparedCreateIntent(action, expected) {
  try {
    requirePlannedDirection(action);
    pendingTransaction({ op:'issue', market:action.market, expected, accountKey:identity.accountKey });
    requirePlannedDirection(action);
  } catch (error) {
    if (error?.code === 'DIRECTION_REPLAN') throw error;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : 'unknown';
    const wrapped = new Error(`create intent transition failed (${code})`);
    wrapped.code = 'INTENT_TRANSITION_FAILED';
    throw wrapped;
  }
}

async function currentMark(symbol) {
  const marks = await jget("/api/v1/markPrices");
  const m = marks.find((x) => x.symbol === symbol);
  return m ? String(m.markPrice) : null;
}

async function waitFor(cond, ms, step = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await page.waitForTimeout(step);
  }
  return false;
}

// io adapters: act_core.cjs executes the REAL control flow with these injected
async function loadPending() {
  const p = path.join(ROOT, "state/pending_stops.json");
  let raw = null;
  try {
    raw = await fs.readFile(p);
    const parsed = JSON.parse(raw.toString('utf8'));
    if (pendingStructOk(parsed) && Object.values(parsed).some(e=>e.accountKey!==identity.accountKey)) throw Error("pending account mismatch");
    const structOk = pendingStructOk(parsed);
    if (!structOk) throw Object.assign(new Error("invalid pending ledger structure"), { code: "EBADSTRUCT" });
    pendingVersions.set(parsed, pendingVersion(raw));
    return { pending: parsed, corrupt: false };
  } catch (e) {
    if (e.message === "pending account mismatch") throw e;
    if (e.code === "ENOENT") { const pending={}; pendingVersions.set(pending, pendingVersion(null)); return { pending, corrupt: false }; }
    // corrupt or malformed ledger: archive the evidence and leave a persistent block flag —
    // it must never be silently treated as empty (unknown unresolved cleanups)
    // pending_stops.corrupt- archives are also made under the lock: never move
    // a file another writer replaced after our read.
    try { pendingTransaction({op:'quarantine', version:pendingVersion(raw)}); } catch {}
    console.log("WARNING: pending_stops.json was corrupt or changed — new-risk blocked");
    return { pending: {}, corrupt: true };
  }
}
async function savePending(p, options = {}) {
  await assertExecutionLease();
  for(const entry of Object.values(p)) entry.accountKey=identity.accountKey;
  const version = pendingVersions.get(p);
  if (version === undefined) throw Error('pending ledger has no read version');
  const saved = pendingTransaction({op:'save', version, pending:p, accountKey:identity.accountKey, durable:options.durable === true});
  pendingVersions.set(p, saved.version);
}
async function assertExecutionLease() { verifyLease(ROOT,meta,identity); }
async function accountCheck() { const all = await jget("/wapi/v1/portfolio/collateral"); return collateralFor(all, identity); }
const io = {
  autoCleanupTrail: cfg.trailAutoCleanup === true,
  assertAccount: accountCheck,
  jget: async (pathname) => {
    const real = pathname === "/api/v1/position" ? `/api/v1/position?subaccountId=${SUB}` :
      pathname === "/api/v1/orders" ? `/api/v1/orders?subaccountId=${SUB}` : pathname;
    const data = await jget(real);
    if (pathname === "/api/v1/position") {
      // A zero quantity from a conflicting account cannot confirm this account is flat.
      // Reuse the owner/shape checks, without a liquidation-distance veto: stopping must
      // still proceed when another position is near liquidation.
      const verified = positionsRisk(data, { liqDangerPct: 0 }, identity);
      if (verified.blocked) throw new Error("stop position verification refused: " + verified.reason);
    }
    return data;
  },
  jpatch: async (pathname, body, beforeSend) => {
    const real = pathname === "/wapi/v1/subaccount/automation" ? `/wapi/v1/subaccount/${SUB}/automation` : pathname;
    return jpatch(real, body, beforeSend);
  },
  getTrailPositionRef: async symbol => {
    const rows = await io.jget('/api/v1/position');
    const position = rows.find(p => p.symbol === symbol);
    if (!position) return { state: 'flat' };
    if (!finiteNumber(position.netQuantity)) return { state: 'unknown' };
    if (Number(position.netQuantity) === 0) return { state: 'flat' };
    const ref = positionRef(identity, position);
    return ref ? { state: 'known', ref } : { state: 'unknown' };
  },
  confirmCurrentRisk: async (market, kind, expectedUnboundPosition) => {
    if (!['position_sl','position_tp','trail_tp','grid_sl','grid_tp','grid_range','auto_range','liquidation'].includes(kind)) return false;
    const before = await io.jget('/api/v1/position');
    const positionKind = kind === 'position_sl' || kind === 'position_tp';
    const gridKind = ['grid_sl','grid_tp','grid_range','auto_range'].includes(kind);
    const firstAccount = positionKind ? await jget(`/api/v1/account?subaccountId=${SUB}`) : null;
    const firstAutomation = gridKind ? await getAutomation() : null;
    const middle = await io.jget('/api/v1/position');
    const account = positionKind ? await jget(`/api/v1/account?subaccountId=${SUB}`) : null;
    const automation = gridKind ? await getAutomation() : null;
    const marks = ['grid_range','auto_range'].includes(kind) ? await jget('/api/v1/markPrices') : null;
    const positions = await io.jget('/api/v1/position');
    const symbol = symOf(market);
    if (!sameUnboundPosition(symbol, before, middle) || !sameUnboundPosition(symbol, middle, positions)) return false;
    if (expectedUnboundPosition && !matchesObservedExposure(symbol,expectedUnboundPosition,positions,p=>positionRef(identity,p))) return false;
    const accountOk = a => a && (a.userId == null || String(a.userId) === identity.userId)
      && (a.subaccountId == null || Number(a.subaccountId) === identity.subaccountId)
      && finiteNumber(a.leverageLimit) && Number(a.leverageLimit) > 0;
    if (positionKind && (!accountOk(firstAccount) || !accountOk(account)
        || Number(firstAccount.leverageLimit) !== Number(account.leverageLimit))) return false;
    if (gridKind) {
      const first = firstAutomation?.params?.symbols, current = automation?.params?.symbols;
      if (!Array.isArray(first) || !Array.isArray(current) || first.filter(g=>g.symbol===symbol).length!==1
          || current.filter(g=>g.symbol===symbol).length!==1 || !same(first.find(g=>g.symbol===symbol), current.find(g=>g.symbol===symbol))) return false;
    }
    return liveRiskConfirmed(kind, {symbol:symOf(market),positions,account,automation,marks,cfg});
  },
  getAutomation: () => jget(`/wapi/v1/subaccount/${SUB}/automation`),
  sleep: (ms) => page.waitForTimeout(ms),
  waitFor,
  loadPending,
  savePending,
};
const stopGrid = makeStopGrid(io);

// execution phases: all stops first (risk exits), then protects, then creates.
// An incomplete stop blocks ALL creates in this run; per-action failures are recorded
// and do not abort the remaining actions.
const PHASE = { stop: 0, protect: 1, 'clear-prepared-create': 2, 'clear-prepared-stop': 2, 'hold-unknown-create': 2, 'hold-unknown-stop': 2, create: 3 };
actions.sort((x, y) => (PHASE[x.act] ?? 3) - (PHASE[y.act] ?? 3));
let stopIncomplete = false;
let protectIncomplete = false;
let unresolvedCleanup = false; // emergency stop did not complete — grid may be live unprotected
let anyFailure = false;
let riskChanged = false;
for (const a of actions) {
  const result = await (async () => {
    try {
      if (a.act === 'clear-prepared-create' || a.act === 'clear-prepared-stop' || a.act === 'hold-unknown-create' || a.act === 'hold-unknown-stop') {
        const ledger = await loadPending(), entry = ledger.pending[a.market];
        if (ledger.corrupt) throw Error('pending ledger unavailable');
        if (!entry) {
          results.push({ act:a.act, market:a.market, done:true, note:'intent already resolved' });
          return { done:true };
        }
        if (a.act === 'clear-prepared-stop') {
          if (!canClearPreparedStop(entry) || hash(entry) !== a.expectedPendingHash) {
            results.push({act:a.act,market:a.market,done:false,skipped:true,error:'intent changed; preserved for next round'});
            return {done:false,skipped:true};
          }
          delete ledger.pending[a.market];await savePending(ledger.pending,{durable:true});
          results.push({act:a.act,market:a.market,done:true,reason:'unissued stop cleared locally'});
          return {done:true};
        }
        if (a.act === 'clear-prepared-create') {
          if (!samePreparedCreate(entry, a.intent, identity.accountKey)) {
            results.push({ act:a.act, market:a.market, done:false, skipped:true, error:'intent changed; preserved for next round' });
            return { done:false, skipped:true };
          }
          delete ledger.pending[a.market];
          try { await savePending(ledger.pending); }
          catch (error) {
            const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : 'unknown';
            throw Error(`unissued create cleanup failed (${code})`);
          }
          results.push({ act:a.act, market:a.market, done:true, reason:'unissued create cleared locally' });
          return { done:true };
        }
        if (a.act === 'hold-unknown-stop') {
          if (!isStopReview(entry) && !isOrdinaryStop(entry)) {
            results.push({act:a.act,market:a.market,done:false,skipped:true,error:'intent changed; preserved for next round'});
            return {done:false,skipped:true};
          }
          const reason = 'stop outcome unknown or pending; manual review required; no automatic stop without current risk or a matching position' +
            (entry.protectionUnconfirmed === true ? '; native grid protection is also unconfirmed' : '');
          results.push({act:a.act,market:a.market,done:false,manualRequired:true,unconfirmed:true,reason,error:reason});
          anyFailure = true;
          return {done:false};
        }
        if (createIntentState(entry) !== 'unknown') {
          results.push({ act:a.act, market:a.market, done:false, skipped:true, error:'intent changed; preserved for next round' });
          return { done:false, skipped:true };
        }
        const reason = 'create outcome unknown; manual review required; no automatic stop';
        results.push({ act:a.act, market:a.market, done:false, manualRequired:true, unconfirmed:true, reason, error:reason });
        anyFailure = true;
        return { done:false };
      }
      if (a.act === 'stop' && a.gridReviewPreflightFailed === true) {
        const error='grid review was not confirmed durable; manual intervention required' +
          (a.protectionUnconfirmed === true ? '; native grid protection is also unconfirmed' : '');
        results.push({act:'stop',market:a.market,done:false,manualRequired:true,unconfirmed:true,error});
        anyFailure=true;stopIncomplete=true;return {done:false};
      }
      // An unbound grid-only plan writes a local hold and cannot dispatch; it
      // must be recorded even if the account endpoint is unavailable.
      const localOnlyUnbound=a.act === 'stop' && a.ordinaryStop === true && isGridReviewRisk(a.riskKind) &&
        (a.riskKind==='dead_grid' || (!isPositionRef(a.riskPositionRef) && a.expectedUnboundPosition?.flat !== true));
      if (!localOnlyUnbound) await accountCheck();
      if (a.act === "stop") {
        // riskKind 必须透传：pending 重试的 verify 阶段 reason 已改写，decide 在
        // action 上携带原始停格的 kind；缺失时 confirmCurrentRisk 白名单拒绝 'other'
        const options = { ...(Object.prototype.hasOwnProperty.call(a, 'trailPositionRef') ? { trailPositionRef:a.trailPositionRef } : {}),
          ...(Object.prototype.hasOwnProperty.call(a, 'riskKind') ? { riskKind:a.riskKind } : {}),
          ...(a.independentRisk === true ? { independentRisk:true } : {}),
          ...(a.retryPendingRisk === true ? { retryPendingRisk:true } : {}),
          ...(a.ordinaryStop === true ? {ordinaryStop:true,riskPositionRef:a.riskPositionRef,riskKind:a.riskKind,
            expectedGrid:a.expectedGrid,protectionUnconfirmed:a.protectionUnconfirmed === true,
            ...(a.preparedGridReviewId ? {preparedGridReviewId:a.preparedGridReviewId,preparedGridReviewHash:a.preparedGridReviewHash} : {}),
            ...(a.expectedUnboundPosition ? {expectedUnboundPosition:a.expectedUnboundPosition} : {})} : {}),
          ...(a.reviewStop === true ? {reviewStop:true,expectedPendingHash:a.expectedPendingHash,
            riskPositionRef:a.riskPositionRef,riskKind:a.riskKind,expectedGrid:a.expectedGrid,verifyOnly:a.verifyOnly === true,
            ...(a.expectedUnboundPosition ? {expectedUnboundPosition:a.expectedUnboundPosition} : {})} : {}) };
        const r = await stopGrid(a.market, a.range, a.reason, results, options);
        if (!r || r.done !== true) stopIncomplete = true;
        if (r?.manualRequired === true) anyFailure = true;
        return { done: true };
      }
      if (a.act === "protect") {
        const held=manualPausesFor(ROOT,identity);
        if(held['*']||held[a.market])throw Error('manual hold: protection edit skipped');
        const symbol = symOf(a.market);
        const auto1 = await getAutomation();
        const matches = Array.isArray(auto1.params?.symbols) ? auto1.params.symbols.filter(s=>s?.symbol===symbol) : [];
        if (matches.length !== 1) throw new Error(`protect ${a.market}: grid missing or ambiguous`);
        const entry = matches[0];
        const guardDeadGridReview = async () => {
          if (!a.expectedPendingHash) return;
          const ledger=await loadPending(), prior=ledger.pending[a.market], planned=a.expectedGrid;
          if (ledger.corrupt || !isUnsentDeadGridReview(prior) || hash(prior)!==a.expectedPendingHash)
            throw Error('dead-grid review changed before protection');
          if (isPositionRef(prior.positionRef)) {
            const current=await io.getTrailPositionRef(symbol);
            if (current?.state!=='known' || current.ref!==prior.positionRef) throw Error('dead-grid position changed before protection');
          }
          if (isPositionRef(planned?.positionRef)) {
            const current=await io.getTrailPositionRef(symbol);
            if (current?.state!=='known' || current.ref!==planned.positionRef) throw Error('planned position changed before protection');
          } else if (!matchesObservedExposure(symbol,planned?.unboundPosition,await io.jget('/api/v1/position'),p=>positionRef(identity,p))) {
            throw Error('unbound position changed or unavailable before protection');
          }
          const nullableNumber = value => value == null ? null : finiteNumber(value) ? Number(value) : NaN;
          if (!gridMatchesObservation(entry,planned) ||
              nullableNumber(planned.nativeTP)!==nullableNumber(entry.takeProfitPercentage) ||
              nullableNumber(planned.nativeSL)!==nullableNumber(entry.stopLossPercentage) ||
              planned.nativeCloseOnStop!==(entry.closePositionsOnStop===true)) throw Error('planned grid changed before protection');
          const currentHold=manualPausesFor(ROOT,identity);
          if(currentHold['*']||currentHold[a.market])throw Error('manual hold: protection edit skipped');
          const latest=await getAutomation();
          const current=Array.isArray(latest.params?.symbols)?latest.params.symbols.filter(s=>s?.symbol===symbol):[];
          if(current.length!==1 || !same(entry,current[0]))throw Error('grid changed before protection');
        };
        const r = await jpatch(`/wapi/v1/subaccount/${SUB}/automation`, {
          active: true,
          params: { strategyType: "Grid", symbols: [{ ...entry, takeProfitPercentage: a.tp, stopLossPercentage: a.sl, closePositionsOnStop: a.closeOnStop, operation: "Upsert" }] },
        }, guardDeadGridReview);
        if (r.status !== 200) throw new Error(`protect ${a.market}: patch failed ${r.status} ${r.body}`);
        const ok = await waitFor(async () => {
          const a2 = await getAutomation();
          const e = (a2.params?.symbols || []).find((s) => s.symbol === symbol);
          return !!e && Number(e.takeProfitPercentage) === Number(a.tp)
            && Number(e.stopLossPercentage) === Number(a.sl)
            && e.closePositionsOnStop === a.closeOnStop;
        }, 8000);
        if (!ok) throw new Error(`protect ${a.market}: backstops not confirmed after patch`);
        results.push({ ...a, done: true });
        console.log(`PROTECTED ${a.market}: TP=${a.tp} SL=${a.sl} closeOnStop=${a.closeOnStop} verified`);
        return { done: true };
      }
      if (a.act === "create") {
        const held=manualPausesFor(ROOT,identity);
        if(held['*']||held[a.market])throw Error('manual hold: creation blocked');
        // HARD GATE, re-verified per create: no unresolved stop/protect/emergency cleanup,
        // and the live pending ledger (re-read, not the run-start snapshot) must be empty
        const live = await loadPending();
        const corruptFlag = await fs.readFile(path.join(ROOT, "state/pending_corrupt.json"), "utf8").then(() => true).catch(() => false);
        const gate = evaluateCreateGate(
          { stopIncomplete, protectIncomplete, unresolvedCleanup, riskChanged },
          Object.keys(live.pending), corruptFlag || live.corrupt);
        if (gate.blocked) {
          console.log(`SKIPPED create ${a.market}: ${gate.why} — no new grids this run`);
          results.push({ act: "create", market: a.market, done: false, skipped: true, error: `skipped: ${gate.why}` });
          anyFailure = true;
          return { done: false, skipped: true, error: `skipped: ${gate.why}` };
        }
        if (!meta.riskWriteOk) throw new Error("risk state write unconfirmed");
        const { riskStructOk } = createRequire(path.join(ROOT, "scripts/act.mjs"))("./state_schema.cjs");
        const risk = JSON.parse(await fs.readFile(path.join(ROOT, "state/risk.json"), "utf8"));
        if (!riskStructOk(risk) || risk.paused) throw new Error("risk state invalid or paused");
        const symbol = symOf(a.market);
        const auto1 = await getAutomation();
        if (!Array.isArray(auto1.params?.symbols)) throw new Error("invalid automation config");
        if ((auto1.params?.symbols || []).some((s) => s.symbol === symbol))
          throw new Error(`create ${a.market}: already configured — refusing to overwrite`);
        if (auto1.params.symbols.length >= cfg.maxGrids) throw new Error("live grid slot cap reached");
        const livePositions = await jget(`/api/v1/position?subaccountId=${SUB}`);
        if (!Array.isArray(livePositions) || livePositions.some((p) => !auto1.params.symbols.some((g) => g.symbol === p.symbol))) throw new Error("live orphan/unknown positions: new risk blocked");
        const latestRisk = positionsRisk(livePositions, cfg, identity);
        if (latestRisk.blocked) {
          riskChanged = true;
          if (latestRisk.market) await stopGrid(latestRisk.market, null, latestRisk.reason, results, { independentRisk:true });
          throw Error("new risk veto: " + latestRisk.reason);
        }
        const colAll = await jget("/wapi/v1/portfolio/collateral");
        const col = collateralFor(colAll, identity);
        const { finiteNumber } = createRequire(path.join(ROOT, "scripts/act.mjs"))("./state_schema.cjs");
        if (!finiteNumber(col?.netEquity)) throw new Error("account equity unknown");
        const eq = Number(col.netEquity);
        const dd = Number(risk.peakEquity) > 0 ? (Number(risk.peakEquity) - eq) / Number(risk.peakEquity) * 100 : 0;
        if (dd >= cfg.warnDrawdownPct) throw new Error("account drawdown warning: new risk blocked");
        let existingRisk = 0;
        for (const g of auto1.params.symbols) {
          if (!finiteNumber(g.allocationUsd) || Number(g.allocationUsd)<=0 || !finiteNumber(g.stopLossPercentage) || Number(g.stopLossPercentage)<=0 || g.closePositionsOnStop !== true) throw new Error("existing grid risk premise unconfirmed");
          existingRisk += Number(g.allocationUsd) * Math.max(Number(g.stopLossPercentage), cfg.stopLossPct) / 100;
        }
        if (!finiteNumber(a.value) || Number(a.value) <= 0 || existingRisk + Number(a.value) * cfg.stopLossPct / 100 + cfg.exitCostBufferUsd > eq * cfg.riskBudgetPct / 100) throw new Error("live forward-risk budget exceeded");
        const liveAccount=await jget(`/api/v1/account?subaccountId=${SUB}`);
        if(typeof liveAccount.liquidating!=="boolean") {riskChanged=true;throw Error("account liquidation status unknown: new risk blocked");}
        if(liveAccount.liquidating===true) {riskChanged=true;throw Error("account liquidating: new risk blocked");}
        if(!finiteNumber(liveAccount.leverageLimit)||Number(liveAccount.leverageLimit)<=0||!finiteNumber(col.netEquityAvailable)) throw Error("available margin/leverage unknown");
        const markets=await jget("/api/v1/markets");const marketInfo=Array.isArray(markets)?markets.find(m=>m.symbol===symbol):null;
        if(!marketInfo?.imfFunction)throw Error("market margin constraints unknown");
        const marginCfg={...cfg,leverageCap:Math.min(cfg.leverageCap,Number(liveAccount.leverageLimit))};
        if(marginEstimate(a.value,marginCfg,marketInfo.imfFunction)+20>Number(col.netEquityAvailable))throw Error("live margin reservation insufficient");
        const mark = await currentMark(symbol);
        if (!Number.isFinite(Number(mark)) || Number(mark) <= 0) throw new Error(`create ${a.market}: no mark price`);
        if(Number(mark)<Number(a.lower)||Number(mark)>Number(a.upper))throw Error("current mark outside proposed grid range");
        // Recheck the same inherited direction used when planning. A changed
        // direction must be replanned, including direction-dependent risk gates.
        requirePlannedDirection(a);
        const base = {
          strategyType: "Grid", symbol,
          priceLow: String(a.lower), priceHigh: String(a.upper),
          levels: Number(a.count), allocationUsd: String(a.value),
          closePositionsOnStop: true, direction: a.direction,
          // exchange-side backstops must be set AT creation, not patched afterwards
          takeProfitPercentage: cfg.takeProfitPct, stopLossPercentage: cfg.stopLossPct,
        };
        // validate is side-effect-free: explicit rejections here must NOT leave a
        // create intent behind (it would make the next round delete an existing grid).
        // 确定性拒绝分两种，都视为市场不可行并写入降级表（decide 24h 内跳过，期满自动重试）：
        // 422 不透明拒绝（网格参数被拒）/ 200+errorField 结构化错误——200 不代表通过
        // （kPEPE minAllocation 墙就是这种形态）。网络/5xx 类失败不降级：偶发故障不是不可行。
        const v = await jpost(`/wapi/v1/subaccount/${SUB}/automation/validate`, { params: { ...base, enabled: true } });
        let vErr = null;
        if (v.status !== 200) vErr = `validate rejected ${v.status} ${String(v.body).slice(0, 120)}`;
        else {
          let vb = null;
          try { vb = JSON.parse(v.body); } catch {}
          if (!vb || typeof vb !== "object") throw new Error(`create ${a.market}: validate response unreadable: ${String(v.body).slice(0, 80)}`);
          if (vb.errorField) vErr = `infeasible: ${vb.errorField}: ${vb.errorMessage}`;
        }
        if (vErr) {
          writeDemotion(ROOT, identity.accountKey, a.market, vErr);
          throw new Error(`create ${a.market}: ${vErr} — market demoted for 24h`);
        }
        // WRITE-AHEAD create intent is persisted after account/lease checks, immediately before
        // the write. Unknown write outcomes still retain the write-ahead record.
        let r, intentWritten = false, requestDispatched = false;
        const expectedIntent = { intentId:randomUUID(), planId:meta.planId, runId:meta.runId };
        try {
          r = await jpatch(`/wapi/v1/subaccount/${SUB}/automation`, {
            params: { strategyType: "Grid", symbols: [{ operation: "Upsert", ...base, enabled: true, initialPrice: mark }] },
          }, async () => {
            requirePlannedDirection(a);
            const intent = await loadPending();
            if (intent.corrupt || Object.keys(intent.pending).length) throw Error("pending changed before create");
            intent.pending[a.market] = { kind:"create",phase:"prepared",accountKey:identity.accountKey, ...expectedIntent,
              at:new Date().toISOString(), reason:"create intent (not yet sent)" };
            await savePending(intent.pending);
            intentWritten = true;
          }, () => {
            issuePreparedCreateIntent(a, expectedIntent);
            // Persistence and lock acquisition can outlast the lease or change
            // the plan's configuration. Recheck after both and before dispatch.
            verifyLease(ROOT, meta, identity);
            requirePlannedDirection(a);
          }, () => { requestDispatched = true; });
        } catch (error) {
          if (!requestDispatched && intentWritten) {
            // No Upsert was dispatched. A failed cleanup retains prepared state
            // or an uncertain issued state, neither of which authorizes a stop.
            // Remove only this run's own unissued intent; never clear others.
            try {
              const ledger = await loadPending(), entry = ledger.pending[a.market];
              if (ledger.corrupt || !entry || entry.kind !== 'create' || !['prepared','issued'].includes(entry.phase) ||
                  entry.accountKey !== identity.accountKey || entry.intentId !== expectedIntent.intentId ||
                  entry.planId !== expectedIntent.planId || entry.runId !== expectedIntent.runId) {
                throw Error('create intent ownership changed');
              }
              delete ledger.pending[a.market];
              await savePending(ledger.pending);
            } catch (cleanupError) {
              unresolvedCleanup = true; stopIncomplete = true;
              const code = typeof cleanupError.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(cleanupError.code) ? cleanupError.code : 'unknown';
              throw Error(`create was not sent; intent cleanup failed (${code})`);
            }
          }
          throw error;
        }
        if (r.status !== 200) throw new Error(`create ${a.market}: upsert failed ${r.status} ${r.body}`);
        const acknowledged=await loadPending();
        const sent=acknowledged.pending[a.market];
        if (acknowledged.corrupt || !sent || sent.kind !== 'create' || sent.phase !== 'issued' ||
            sent.intentId !== expectedIntent.intentId || sent.planId !== expectedIntent.planId || sent.runId !== expectedIntent.runId) {
          throw Error('issued create intent ownership changed');
        }
        sent.phase="acknowledged";await savePending(acknowledged.pending);
        const ok = await waitFor(async () => {
          const auto2 = await getAutomation();
          const e = (auto2.params?.symbols || []).find((s) => s.symbol === symbol);
          return gridConfigConfirmed(e, a);
        }, 10000);
        if (!ok) {
          let cleaned=false;
          try { const stopped=await stopGrid(a.market,null,"emergency: stored grid parameters not confirmed",results,{emergency:true}); cleaned=stopped?.done===true; } catch {}
          if(!cleaned) { unresolvedCleanup=true;stopIncomplete=true; }
          throw Error("create parameters unconfirmed" + (cleaned ? "; emergency cleanup verified" : "; MANUAL INTERVENTION REQUIRED"));
        }
        // verify backstops actually stored; self-heal once if not. ANY error in this stage
        // (timeout / lost response / read failure) leaves protection UNCONFIRMED — the grid
        // may be live unpatched — so the whole stage funnels into the emergency cleanup flow.
        const backstopsOk = async () => {
          const a3 = await getAutomation();
          const e3 = (a3.params?.symbols || []).find((s) => s.symbol === symbol);
          return !!e3 && Number(e3.stopLossPercentage) === Number(cfg.stopLossPct)
            && Number(e3.takeProfitPercentage) === Number(cfg.takeProfitPct)
            && e3.closePositionsOnStop === true;
        };
        let protectionConfirmed = false;
        try {
          if (!(await backstopsOk())) {
            const a3 = await getAutomation();
            const e3 = (a3.params?.symbols || []).find((s) => s.symbol === symbol);
            if (!e3) throw new Error(`create ${a.market}: config vanished during backstop check`);
            await jpatch(`/wapi/v1/subaccount/${SUB}/automation`, {
              active: true, params: { strategyType: "Grid", symbols: [{ ...e3, takeProfitPercentage: cfg.takeProfitPct, stopLossPercentage: cfg.stopLossPct, closePositionsOnStop: true, operation: "Upsert" }] },
            });
            await page.waitForTimeout(1000);
          }
          protectionConfirmed = await backstopsOk();
        } catch (eVerify) {
          console.log(`create ${a.market}: protection verification error (${eVerify.message}) — protection UNCONFIRMED, entering cleanup flow`);
          protectionConfirmed = false;
        }
        if (!protectionConfirmed) {
          // EMERGENCY: the grid may be live WITHOUT protection — stop it before reporting
          // failure, and verify the stop actually completed; an incomplete emergency stop is
          // MANUAL INTERVENTION
          console.log(`create ${a.market}: protection unconfirmed — emergency-stopping`);
          const resultsSink = [];
          let emergencyDone = false;
          try {
            const r = await stopGrid(a.market, null, "emergency: created without confirmed protection", resultsSink, {emergency:true});
            emergencyDone = !!(r && r.done === true);
          } catch (e2) { emergencyDone = false; }
          if (!emergencyDone) {
            unresolvedCleanup = true;
            stopIncomplete = true; // an unresolved emergency cleanup must block later creates too
            throw new Error(`create ${a.market}: protection unconfirmed AND emergency stop did not complete — grid possibly live WITHOUT protection — MANUAL INTERVENTION REQUIRED`);
          }
          stopIncomplete = false; // emergency cleanup fully verified: it must not block later creates
          throw new Error(`create ${a.market}: protection unconfirmed even after self-heal — grid was emergency-stopped`);
        }
        // verify orders actually placed; known engine quirk: recreate-after-delete on the
        // same symbol can leave the grid enabled with zero orders — a disable/enable cycle kicks it
        const ordersUp = () => jget(`/api/v1/orders?subaccountId=${SUB}`)
          .then((os) => os.filter((o) => o.symbol === symbol).length >= Math.floor(Number(a.count) * 0.8))
          .catch(() => false);
        let placed = await waitFor(ordersUp, 12000);
        if (!placed) {
          const auto3 = await getAutomation();
          const e3 = (auto3.params?.symbols || []).find((s) => s.symbol === symbol);
          if (!e3) throw new Error(`create ${a.market}: config vanished during order check`);
          await jpatch(`/wapi/v1/subaccount/${SUB}/automation`, { active: true, params: { strategyType: "Grid", symbols: [{ ...e3, enabled: false, operation: "Upsert" }] } });
          await page.waitForTimeout(5000);
          const auto4 = await getAutomation();
          const e4 = (auto4.params?.symbols || []).find((s) => s.symbol === symbol);
          if (!e4) throw new Error(`create ${a.market}: config vanished during kick`);
          await jpatch(`/wapi/v1/subaccount/${SUB}/automation`, { active: true, params: { strategyType: "Grid", symbols: [{ ...e4, enabled: true, operation: "Upsert" }] } });
          placed = await waitFor(ordersUp, 15000);
        }
        if (!placed) throw new Error(`create ${a.market}: orders not placed even after disable/enable kick`);
        const finalAuto = await getAutomation();
        const finalEntry = finalAuto.params?.symbols?.find(e=>e.symbol===symbol);
        const finalCol = await accountCheck();
        const finalPositions=await jget(`/api/v1/position?subaccountId=${SUB}`);
        const finalAccount=await jget(`/api/v1/account?subaccountId=${SUB}`);
        const finalRisk=positionsRisk(finalPositions,cfg,identity);
        let finalBudgetOk=false;try{finalBudgetOk=forwardRisk(finalAuto.params?.symbols,finalCol.netEquity,cfg);}catch{}
        const finalDD=Number(risk.peakEquity)>0?(Number(risk.peakEquity)-Number(finalCol.netEquity))/Number(risk.peakEquity)*100:0;
        const finalOrphan=!Array.isArray(finalPositions)||finalPositions.some(p=>!finalAuto.params?.symbols?.some(g=>g.symbol===p.symbol));
        if(finalAccount.liquidating!==false || !finalBudgetOk || finalRisk.blocked || finalOrphan || finalDD>=cfg.warnDrawdownPct)riskChanged=true;
        if(finalAccount.liquidating!==false || !gridConfirmed(finalEntry,a,cfg) || !finalBudgetOk || finalRisk.blocked || finalOrphan || finalDD>=cfg.warnDrawdownPct) {
          let cleaned=false;try { const r=await stopGrid(a.market,null,"emergency: final grid/risk reconciliation failed",results,{emergency:true});cleaned=r?.done===true; } catch {}
          if(!cleaned){unresolvedCleanup=true;stopIncomplete=true;}
          throw Error("final grid reconciliation failed"+(cleaned?"; cleanup verified":"; MANUAL INTERVENTION REQUIRED"));
        }
        console.log(`CREATED ${a.market} ${a.lower}~${a.upper} x${a.count} $${a.value} (mark ${mark}, backstops TP=${cfg.takeProfitPct}/SL=${cfg.stopLossPct}, orders verified)`);
        // fully confirmed — release the create intent
        const rel = await loadPending();
        if(rel.pending[a.market]?.planId!==meta.planId) throw Error("creation intent ownership lost");
        delete rel.pending[a.market];
        await savePending(rel.pending);
        results.push({ ...a, done: true });
        return { done: true };
      }
      return { done: true };
    } catch (e) {
      // per-action failure: record and CONTINUE — one market's failed protect/stop/create
      // must never block another market's already-decided risk exit
      results.push({ ...(a.market ? { market: a.market } : {}), act: a.act, done: false, error: String(e.message || e) });
      console.log(`FAILED ${a.act} ${a.market || ""}: ${e.message}`);
      if (a.act === "stop") stopIncomplete = true;
      if (a.act === "protect") protectIncomplete = true; // budget premise (config SL) unverified
      anyFailure = true;
      return { done: false, error: String(e.message || e) };
    }
  })();
  if (result.done === false && result.skipped) anyFailure = true;
  await persistResults();
}
await persistResults(anyFailure || stopIncomplete ? "failed" : "complete");
if (anyFailure || stopIncomplete) {
  console.log("COMPLETED_WITH_FAILURES — see state/act_results.json" + (stopIncomplete ? " (pending stops require reobservation or manual review; creations stay blocked until resolved)" : ""));
  process.exit(2);
}
console.log("ALL_DONE " + results.length + " actions");
