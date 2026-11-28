// act_core.cjs — production control flow for grid stop/create gating, with injected I/O
// so the REAL logic can be executed under Node with mocked exchange access (regression
// suite). act.mjs wires the live io (page.fetch based) into makeStopGrid().
"use strict";

const { pendingStructOk, finiteNumber, plainObject, positionListOk } = require("./state_schema.cjs");
const { isPositionRef } = require("./position_ref.cjs");
const { createIntentState } = require("./pending_create.cjs");
const { isStopReview, isOrdinaryTrail, isOrdinaryStop, hasDurablePreparedTrail, hasDurablePreparedStop, canClearPreparedStop,
  ordinaryStopHistory, previousOutcomeNeedsReview } = require('./pending_stop.cjs');
const { makeReviewStopGrid } = require('./review_stop.cjs');
const { randomUUID } = require('node:crypto');
const { same, gridMatchesObservation } = require('./contracts.cjs');
const { riskKind } = require('./live_risk.cjs');

// io: {
//   jget(pathname), jpatch(pathname, body),      — session-authenticated exchange access
//   getAutomation(),                             — GET automation config
//   sleep(ms), waitFor(cond, ms),                — timing
//   loadPending(), savePending(pending),         — pending ledger (corrupt handling in wrapper)
// }
function makeStopGrid(io) {
  const reviewStopGrid = makeReviewStopGrid(io);
  return async function stopGrid(market, range, reason, results, options = {}) {
    if (options.reviewStop === true) return reviewStopGrid(market, range, reason, results, options);
    if(io.assertAccount) await io.assertAccount();
    const symbol = String(market).replace("-PERP", "_USDC_PERP");
    const loaded = await io.loadPending();
    const pending = loaded.pending;
    const existing = pending[market];
    if (isStopReview(existing)) {
      results.push({act:'hold-unknown-stop',market,done:false,manualRequired:true,unconfirmed:true,
        error:'stop outcome requires review; stale stop plan refused'});
      return {done:false,manualRequired:true};
    }
    if (isOrdinaryStop(existing) && !options.emergency) {
      if (canClearPreparedStop(existing)) {
        delete pending[market];await io.savePending(pending,{durable:true});
        results.push({act:'clear-prepared-stop',market,done:true,reason:'unissued stop cleared locally'});
        return {done:true};
      }
      results.push({act:'hold-unknown-stop',market,done:false,manualRequired:true,unconfirmed:true,
        error:'ordinary stop outcome requires review; stale stop plan refused'});
      return {done:false,manualRequired:true};
    }
    const createState = createIntentState(existing);
    if (createState === 'unknown' && existing?.riskStop?.reviewProtocol === 1) {
      results.push({act:'hold-unknown-create',market,done:false,manualRequired:true,unconfirmed:true,
        error:'stale stop plan cannot bypass the position-bound risk review'});
      return {done:false,manualRequired:true};
    }
    if (createState && options.independentRisk !== true) {
      if (createState === 'prepared') {
        delete pending[market];
        await io.savePending(pending);
        results.push({ act:'clear-prepared-create', market, done:true, note:'unissued create intent cleared without exchange write' });
        return { done:true };
      }
      results.push({ act:'hold-unknown-create', market, done:false, unconfirmed:true, manualRequired:true,
        error:'create outcome unknown; no automatic stop without an independent risk exit' });
      return { done:false };
    }
    const unknownCreate = createState === 'unknown';
    const retryingRisk = options.retryPendingRisk === true || /^pending risk stop retry \(/.test(String(reason || ''));
    const supersedingRisk = unknownCreate && existing?.riskStop?.status === 'pending' && !retryingRisk;
    const isTrail = Object.prototype.hasOwnProperty.call(options, 'trailPositionRef') || /AUTO_TRAIL/.test(String(reason || ''));
    if (isOrdinaryTrail(existing) && !isTrail) {
      results.push({act:'hold-unknown-stop',market,done:false,manualRequired:true,unconfirmed:true,
        error:'legacy stop plan requires grid-safe replanning'});
      return {done:false,manualRequired:true};
    }
    if (unknownCreate && !isTrail) {
      results.push({act:'hold-unknown-create',market,done:false,manualRequired:true,unconfirmed:true,
        error:'unbound legacy risk stop requires replanning'});
      return {done:false};
    }
    let trailRef = null;
    if (isTrail) {
      const requested = options.trailPositionRef;
      const stored = supersedingRisk ? null : existing?.trailPositionRef;
      if ((requested != null && !isPositionRef(requested)) || (stored != null && !isPositionRef(stored))
          || (requested && stored && requested !== stored)) throw new Error('trail position identity invalid');
      trailRef = requested || stored;
      if (!isPositionRef(trailRef) || typeof io.getTrailPositionRef !== 'function') throw new Error('trail position identity unavailable');
      if (!supersedingRisk && existing?.trailPhase != null && !['prepared', 'issued'].includes(existing.trailPhase)) throw new Error('trail position phase invalid');
    }
    const trailState = async () => {
      const current = await io.getTrailPositionRef(symbol);
      if (current?.state === 'flat') return 'flat';
      if (current?.state === 'known' && isPositionRef(current.ref)) return current.ref === trailRef ? 'known' : 'changed';
      return 'unknown';
    };
    const skipPrepared = async message => {
      // A newly planned trail that is already stale cannot cancel an older,
      // possibly issued risk stop before its replacement is persisted.
      if (pending[market] && !supersedingRisk) {
        if (unknownCreate) {
          const { trailPositionRef, trailPhase, trailIntentVersion, trailAttemptId, ...create } = pending[market];
          pending[market] = { ...create, riskStop:{ at:new Date().toISOString(), reason:message, status:'cancelled' } };
        }
        else delete pending[market];
        await io.savePending(pending, {durable:true});
      }
      results.push({ act: 'stop', market, done: false, skipped: true, error: message });
      return { done: false, skipped: true };
    };
    if (isTrail) {
      const current = await trailState();
      if (current === 'unknown') throw new Error('trail position identity unavailable');
      const priorTrailPhase = supersedingRisk ? null : existing?.trailPhase;
      const knownUnsent = !supersedingRisk && hasDurablePreparedTrail(existing);
      if ((current === 'flat' || current === 'changed') && knownUnsent)
        return await skipPrepared('trailing position changed before any exchange request');
      if (current === 'flat' && priorTrailPhase === 'prepared' && !knownUnsent)
        throw new Error('legacy trailing outcome unknown; manual review required');
      if (current === 'flat' && priorTrailPhase === 'issued') {
        results.push({act:'hold-unknown-stop',market,done:false,manualRequired:true,unconfirmed:true,
          error:'prior trailing outcome unknown; flat position cannot identify the current grid'});
        return {done:false,manualRequired:true};
      }
      if (current === 'flat' && (!existing || (createState && priorTrailPhase !== 'issued'))) return await skipPrepared('trailing position already flat');
      if (current === 'changed') throw new Error('trail position identity changed');
    }
    // WRITE-AHEAD: persist the stop intent BEFORE any exchange write, so a lost response
    // can never leave the grid stopped on-exchange with an empty pending ledger
    if (!isTrail && !unknownCreate) {
      pending[market] = {kind:'ordinary_stop',stopProtocol:1,stopIntentId:randomUUID(),phase:'prepared',
        at:new Date().toISOString(),reason,...(existing ? {priorStop:existing} : {}),
        ...(isPositionRef(options.riskPositionRef) ? {positionRef:options.riskPositionRef} : {})};
      await io.savePending(pending, {durable:true});
    } else if (createState === 'prepared') {
      // An independent risk exit may replace a definitely-unsent create, but
      // only after its own stop intent has been persisted.
      pending[market] = { at:new Date().toISOString(), reason,
        ...(isTrail ? { trailPositionRef:trailRef, trailPhase:'prepared', trailIntentVersion:2 } : {}) };
      await io.savePending(pending, isTrail ? {durable:true} : undefined);
    } else if (unknownCreate) {
      // Do not discard an unknown create outcome when independently managing risk.
      let retained = existing;
      const reuseTrail = isTrail && !supersedingRisk && existing?.trailPositionRef === trailRef && existing?.trailPhase != null;
      if (supersedingRisk) {
        const { trailPositionRef, trailPhase, trailIntentVersion, trailAttemptId, ...create } = existing;
        const history = Array.isArray(existing.previousRiskStops) ? existing.previousRiskStops
          : existing.previousRiskStops == null ? [] : [{ unrecognizedHistory:existing.previousRiskStops }];
        retained = { ...create, previousRiskStops:[...history,
          { ...existing.riskStop, ...(trailPositionRef != null ? { trailPositionRef } : {}),
            ...(trailPhase != null ? { trailPhase } : {}),
            ...(trailIntentVersion != null ? { trailIntentVersion } : {}),
            ...(trailAttemptId != null ? { trailAttemptId } : {}), supersededAt:new Date().toISOString() }] };
      }
      pending[market] = { ...retained, riskStop:{ at:new Date().toISOString(), reason, status:'pending' },
        ...(isTrail ? { trailPositionRef:trailRef,
          trailPhase:reuseTrail ? existing.trailPhase : 'prepared',
          ...(reuseTrail ? (existing.trailIntentVersion === 2 ? {trailIntentVersion:2} : {}) : {trailIntentVersion:2}) } : {}) };
      await io.savePending(pending, isTrail ? {durable:true} : undefined);
    } else if (!pending[market]) {
      pending[market] = { at: new Date().toISOString(), reason,
        ...(isTrail ? { trailPositionRef: trailRef, trailPhase: 'prepared', trailIntentVersion:2 } : {}) };
      await io.savePending(pending, isTrail ? {durable:true} : undefined);
    }
    const updatePending = nextReason => {
      const prior = pending[market] || {};
      pending[market] = unknownCreate
        ? { ...prior, riskStop:{ at:new Date().toISOString(), reason:nextReason, status:'pending' } }
        : !isTrail ? { ...prior, at:new Date().toISOString(), reason:nextReason }
        : { at: new Date().toISOString(), reason: nextReason,
          ...(isPositionRef(prior.trailPositionRef) ? { trailPositionRef: prior.trailPositionRef, trailPhase: prior.trailPhase || 'issued',
            ...(prior.trailIntentVersion === 2 ? {trailIntentVersion:2} : {}),
            ...(typeof prior.trailAttemptId === 'string' ? {trailAttemptId:prior.trailAttemptId} : {}) } : {}) };
    };
    const trailBeforeAttempt = isTrail ? { ...pending[market] } : null;
    const ordinaryBeforeAttempt = !isTrail ? { ...pending[market] } : null;
    const retainTrailForGridReview = async message => {
      const current = pending[market];
      const prior = trailBeforeAttempt || current;
      const evidence = {accountKey:prior.accountKey,reason:prior.riskStop?.reason || prior.reason || reason,
        trailPositionRef:prior.trailPositionRef,trailPhase:prior.trailPhase,
        ...(prior.trailIntentVersion != null ? {trailIntentVersion:prior.trailIntentVersion} : {}),
        ...(prior.trailAttemptId != null ? {trailAttemptId:prior.trailAttemptId} : {}),
        ...(prior.riskStop ? {riskStop:prior.riskStop} : {})};
      const history = Array.isArray(current.previousRiskStops) ? [...current.previousRiskStops]
        : current.previousRiskStops == null ? [] : [{kind:'invalid',outcome:'unknown',entry:current.previousRiskStops}];
      history.push({kind:'trail',outcome:hasDurablePreparedTrail(prior) ? 'unsent' : 'unknown',entry:evidence});
      const {trailPositionRef,trailPhase,trailIntentVersion,trailAttemptId,...retained} = current;
      pending[market] = { ...(unknownCreate ? retained : {}), kind:unknownCreate ? 'create' : 'stop_review',
        accountKey:current.accountKey,at:new Date().toISOString(),
        reason:unknownCreate ? current.reason : 'trailing stop requires grid review',previousRiskStops:history,
        riskStop:{at:new Date().toISOString(),reason,status:'pending',phase:'awaiting-grid-review',
          positionRef:trailRef,reviewProtocol:1,...(typeof trailAttemptId==='string'?{attemptId:trailAttemptId}:{})} };
      await io.savePending(pending, {durable:true});
      results.push({act:'stop',market,done:false,manualRequired:true,unconfirmed:true,error:message});
      return {done:false,manualRequired:true};
    };
    const retainOrdinaryForGridReview = async message => {
      const current=pending[market],history=ordinaryStopHistory(ordinaryBeforeAttempt);
      pending[market]={kind:'stop_review',accountKey:current.accountKey,at:new Date().toISOString(),
        reason:'ordinary stop requires grid review',previousRiskStops:history,
        riskStop:{at:new Date().toISOString(),reason,status:'pending',phase:'awaiting-grid-review',reviewProtocol:1,
          ...(isPositionRef(current.positionRef)?{positionRef:current.positionRef}:{}),
          ...(typeof current.stopAttemptId==='string'?{attemptId:current.stopAttemptId}:{})}};
      await io.savePending(pending,{durable:true});
      results.push({act:'stop',market,done:false,manualRequired:true,unconfirmed:true,error:message});
      return {done:false,manualRequired:true};
    };
    const auto1 = await io.getAutomation();
    if (!Array.isArray(auto1.params?.symbols)) throw new Error("automation response malformed; intent retained");
    const matchingEntries=auto1.params.symbols.filter(s=>s?.symbol===symbol);
    if (matchingEntries.length>1) throw Error('duplicate grid identity; manual review required');
    const entry = matchingEntries[0];
    if (!entry) {
      if (unknownCreate) {
        results.push({act:"stop",market,done:false,unconfirmed:true,manualRequired:true});
        console.log(`STOP ${market}: creation response unknown and config absent; intent remains latched until an applied grid or authoritative rejection is confirmed`);
        return {done:false};
      }
      // grid gone from config — cleanup may still be needed if residue exists.
      // A malformed position response is UNKNOWN, not flat: keep the intent, retry later.
      const pos = await io.jget(`/api/v1/position`);
      if (!positionListOk(pos)) {
        updatePending(reason + " (position response malformed)");
        await io.savePending(pending);
        results.push({ act: "stop", market, done: false, unconfirmed: true });
        console.log(`STOP ${market}: position response malformed — cannot confirm flat; intent kept, retry next round`);
        return { done: false };
      }
      const p = pos.find((x) => x.symbol === symbol);
      if (p) {
        const raw = p.netQuantity;
        // 平仓判定只接受明确的数值 0：先限类型（拒绝 null/布尔/对象/数组），再限数值
        const nqKnown = finiteNumber(raw);
        const nq = nqKnown ? Number(raw) : NaN;
        if (!nqKnown) {
          updatePending(reason + " (netQuantity unreadable)");
          await io.savePending(pending);
          results.push({ act: "stop", market, done: false, unconfirmed: true });
          console.log(`STOP ${market}: netQuantity unreadable — treated as unknown, intent kept, retry next round`);
          return { done: false };
        }
        if (nq !== 0) throw new Error(`stop ${market}: grid gone but position ${nq} remains — manual intervention`);
      }
      if (isTrail) return await retainTrailForGridReview('grid absent and position flat; prior trailing outcome requires review');
      if (previousOutcomeNeedsReview({previousRiskStops:ordinaryStopHistory(ordinaryBeforeAttempt)}))
        return await retainOrdinaryForGridReview('grid absent and position flat; prior stop outcome requires review');
      delete pending[market];
      await io.savePending(pending,{durable:true});
      results.push({ act: "stop", market, done: true, note: "already deleted" });
      return { done: true };
    }
    // 1) ensure disabled with close-positions-on-stop
    const beforeDisableTrail = isTrail ? async () => {
      const wasPrepared = pending[market]?.trailPhase === 'prepared';
      const knownUnsent = hasDurablePreparedTrail(pending[market]);
      // Every dispatch, including retries of an issued trail, changes the
      // ledger. A concurrent earlier attempt cannot then restore prepared.
      pending[market].trailPhase = 'issued';
      pending[market].trailAttemptId = randomUUID();
      await io.savePending(pending, {durable:true});
      try {
        const current = await trailState();
        if (current !== 'known')
          throw new Error('trail position changed or unavailable before disable');
        const latest = await io.getAutomation();
        const matches=Array.isArray(latest.params?.symbols) ? latest.params.symbols.filter(s=>s?.symbol===symbol) : [];
        if (matches.length!==1 || !same(entry,matches[0]))
          throw Error('grid configuration changed before disable');
      } catch (e) {
        // This callback has not returned to jpatch, so no exchange request was
        // sent by this attempt; keep a prepared intent if that state can be saved.
        if (wasPrepared && knownUnsent) {
          pending[market].trailPhase = 'prepared'; delete pending[market].trailAttemptId;
          await io.savePending(pending, {durable:true});
        }
        throw e;
      }
    } : null;
    const beforeDisableOrdinary = !isTrail ? async () => {
      const wasPrepared=hasDurablePreparedStop(pending[market]);
      pending[market].phase='issued';pending[market].stopAttemptId=randomUUID();
      await io.savePending(pending,{durable:true});
      try {
        const kind=options.riskKind || riskKind(reason),bound=kind!=='breaker' && !options.emergency && isPositionRef(options.riskPositionRef);
        if (!options.emergency) {
          const positions=await io.jget('/api/v1/position');
          if (!positionListOk(positions) || positions.some(p=>!finiteNumber(p.netQuantity)))
            throw Error('position identity or quantity unavailable before stop');
        }
        if (kind==='dead_grid' && !options.emergency) {
          pending[market].requiresManual=true;
          throw Error('dead-grid instance cannot be verified; manual review required');
        }
        if (bound) {
          if (typeof io.getTrailPositionRef !== 'function') throw Error('stop position identity unavailable');
          const current=await io.getTrailPositionRef(symbol);
          if (current?.state!=='known' || current.ref!==options.riskPositionRef) throw Error('stop position changed before disable');
        }
        const gridKind=['grid_sl','grid_tp','grid_range','auto_range'].includes(kind);
        if (gridKind && options.expectedGrid != null && !gridMatchesObservation(entry,options.expectedGrid))
          throw Error('planned grid configuration changed before disable');
        if (!options.emergency && kind!=='breaker' && (!bound || gridKind)) {
          if (typeof io.confirmCurrentRisk !== 'function' || !await io.confirmCurrentRisk(market,kind))
            throw Error('current risk not confirmed; reobserve and review');
        }
        if (Array.isArray(range) && range.length===2 && kind!=='breaker' && !options.emergency &&
            (!finiteNumber(range[0]) || !finiteNumber(range[1]) || !finiteNumber(entry.priceLow) || !finiteNumber(entry.priceHigh)
              || Number(range[0])!==Number(entry.priceLow) || Number(range[1])!==Number(entry.priceHigh)))
          throw Error('grid range changed or unavailable before disable');
        const latest=await io.getAutomation();
        const matches=Array.isArray(latest.params?.symbols) ? latest.params.symbols.filter(s=>s?.symbol===symbol) : [];
        if (matches.length!==1 || !same(entry,matches[0]))
          throw Error('grid configuration changed before disable');
      } catch (error) {
        if (wasPrepared) {pending[market].phase='prepared';delete pending[market].stopAttemptId;await io.savePending(pending,{durable:true});}
        throw error;
      }
    } : null;
    const r1 = await io.jpatch(`/wapi/v1/subaccount/automation`, {
      active: true,
      params: { strategyType: "Grid", symbols: [{ ...entry, enabled: false, closePositionsOnStop: true, operation: "Upsert" }] },
    }, beforeDisableTrail || beforeDisableOrdinary);
    if (r1.status !== 200) throw new Error(`stop ${market}: disable failed ${r1.status} ${r1.body}`);
    if (!isTrail) { pending[market].phase='acknowledged'; await io.savePending(pending,{durable:true}); }
    // 2) wait for the bot position to close — HARD GATE. Polling errors count as
    //    "unconfirmed" (pending intent is already persisted; retry happens next round)
    let posGone = false;
    try {
      posGone = await io.waitFor(async () => {
        const pos = await io.jget(`/api/v1/position`);
        if (!positionListOk(pos)) return false; // malformed = unknown, never "flat"
        const p = pos.find((x) => x.symbol === symbol);
        if (!p) return true; // 条目消失 = 无持仓
        const raw = p.netQuantity;
        const typeOk = finiteNumber(raw);
        if (!typeOk) return false; // 未知 ≠ 已平仓
        const nq = Number(raw);
        return nq === 0;
      }, 20000);
    } catch { posGone = false; }
    if (!posGone) {
      updatePending(reason);
      await io.savePending(pending);
      results.push({ act: "stop", market, done: false, timedOut: true });
      console.log(`STOP ${market}: position still open after timeout — pending retained for ${isTrail ? 'position-bound retry' : 'review and fresh risk evaluation'} (no delete/create this round)`);
      return { done: false };
    }
    if (isTrail) return await retainTrailForGridReview('position flat; grid instance cannot be verified for automatic deletion');
    return await retainOrdinaryForGridReview('position flat; grid instance cannot be verified for automatic deletion');
  };
}

// create gate: unified veto policy. flags: {stopIncomplete, protectIncomplete,
// unresolvedCleanup}; pendingKeys: live ledger market names; corruptFlag: persistent
// corrupt-ledger flag file presence (decide/act block new risk while it exists).
function evaluateCreateGate(flags, pendingKeys, corruptFlag) {
  if (flags.riskChanged) return { blocked:true,why:"live risk changed; reobserve and replan" };
  if (flags.stopIncomplete) return { blocked: true, why: "unresolved stop" };
  if (flags.unresolvedCleanup) return { blocked: true, why: "unresolved emergency cleanup" };
  if (flags.protectIncomplete) return { blocked: true, why: "unresolved protect repair (budget premise unverified)" };
  if (corruptFlag) return { blocked: true, why: "corrupt pending ledger flag present" };
  if (pendingKeys.length > 0) return { blocked: true, why: `pending ledger not empty (${pendingKeys.join(", ")})` };
  return { blocked: false, why: null };
}

module.exports = { pendingStructOk, makeStopGrid, evaluateCreateGate };
