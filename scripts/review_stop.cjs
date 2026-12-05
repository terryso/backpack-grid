'use strict';
// Risk exit that supersedes a position-bound trailing stop. The old outcome is
// retained separately, and retries are bound to the new position where known.
const { hash, same, gridMatchesObservation } = require('./contracts.cjs');
const { finiteNumber, plainObject, positionListOk } = require('./state_schema.cjs');
const { isPositionRef } = require('./position_ref.cjs');
const { isStopReview, isOrdinaryTrail, isOrdinaryStop, hasDurableIssuedStop, hasDurableAcknowledgedStop,
  isUnsentDeadGridReview, isUnboundGridReview, isPreparedGridReview, gridHistoryMatchesPosition, ordinaryStopHistory, trailWasUnsent,
  validPendingRisk, previousOutcomeNeedsReview, riskAttemptOutcome, canonicalRiskReason } = require('./pending_stop.cjs');
const { createIntentState } = require('./pending_create.cjs');
const { riskKind, isGridBasedRisk } = require('./live_risk.cjs');

function makeReviewStopGrid(io) {
  return async function reviewStopGrid(market, range, reason, results, options) {
    if (options.independentRisk !== true) throw Error('review stop requires an independent risk plan');
    if (io.assertAccount) await io.assertAccount();
    const symbol = String(market).replace('-PERP', '_USDC_PERP');
    const loaded = await io.loadPending(), pending = loaded.pending, prior = pending[market];
    const unknownCreate = createIntentState(prior) === 'unknown';
    if (loaded.corrupt || !prior || (!isStopReview(prior) && !isOrdinaryTrail(prior) && !isOrdinaryStop(prior) && !unknownCreate) ||
        typeof options.expectedPendingHash !== 'string' || hash(prior) !== options.expectedPendingHash)
      throw Error('pending stop changed after planning');
    const history = isStopReview(prior) || unknownCreate
      ? Array.isArray(prior.previousRiskStops) ? [...prior.previousRiskStops]
        : prior.previousRiskStops == null && unknownCreate ? [] : [{kind:'invalid',outcome:'unknown',entry:prior.previousRiskStops}]
      : isOrdinaryStop(prior) ? ordinaryStopHistory(prior,{acknowledgedSafe:options.verifyOnly === true ||
          (isPositionRef(prior.positionRef) && prior.positionRef === options.riskPositionRef)})
        : [{kind:'trail',outcome:trailWasUnsent(prior) ? 'unsent' : 'unknown',entry:prior}];
    const priorRisk = isStopReview(prior) || unknownCreate ? prior.riskStop : null;
    if (options.retryPendingRisk === true && ((!isStopReview(prior) && !unknownCreate) || !validPendingRisk(priorRisk) ||
        !isPositionRef(priorRisk.positionRef) || priorRisk.positionRef !== options.riskPositionRef))
      throw Error('pending risk retry identity changed');

    const positionsFlat = async () => {
      const rows = await io.jget('/api/v1/position');
      if (!positionListOk(rows)) return false;
      const pos = rows.find(p => p.symbol === symbol);
      return !pos || (finiteNumber(pos.netQuantity) && Number(pos.netQuantity) === 0);
    };
    const save = () => io.savePending(pending, {durable:true});
    const archivePriorRisk = () => {
      if (priorRisk != null && !(priorRisk.status === 'completed' && priorRisk.phase === 'completed')) {
        let outcome = riskAttemptOutcome(priorRisk);
        // An accepted disable may still be settling on the exchange. Its
        // effect is only reconciled automatically against the same position.
        if (outcome === 'acknowledged' && (options.verifyOnly === true
            ? priorRisk.phase !== 'awaiting-grid-review'
            : !isPositionRef(priorRisk.positionRef) || priorRisk.positionRef !== options.riskPositionRef)) outcome = 'unknown';
        const legacyTrail = unknownCreate ? Object.fromEntries(['trailPositionRef','trailPhase','trailIntentVersion','trailAttemptId']
          .filter(key => Object.prototype.hasOwnProperty.call(prior,key)).map(key => [key,prior[key]])) : {};
        history.push({kind:'risk',outcome,entry:{...priorRisk,...legacyTrail}});
      }
    };
    const finish = async () => {
      const review = pending[market];
      review.riskStop = {...review.riskStop, status:'completed', phase:'completed', completedAt:new Date().toISOString()};
      const manualRequired = unknownCreate || previousOutcomeNeedsReview(review);
      if (!manualRequired) delete pending[market];
      await save();
      results.push({act:'stop',market,reason,done:true,
        ...(manualRequired ? {manualRequired:true,unconfirmed:true,note:'risk exit verified; an earlier stop outcome still requires manual review'} : {})});
      return {done:true,manualRequired};
    };

    if (options.verifyOnly === true) {
      const ordinaryVerifiedIntent = hasDurableAcknowledgedStop(prior) || isUnboundGridReview(prior) ||
        isPreparedGridReview(prior) || isUnsentDeadGridReview(prior);
      if (!ordinaryVerifiedIntent && ((!isStopReview(prior) && !unknownCreate) || !validPendingRisk(priorRisk)))
        throw Error('pending risk verification changed');
      const gridAbsent = async () => {
        const auto = await io.getAutomation();
        if (!Array.isArray(auto.params?.symbols) || auto.params.symbols.some(s=>!plainObject(s) ||
            typeof s.symbol!=='string' || !s.symbol.trim()) ||
            new Set(auto.params.symbols.map(s=>s.symbol)).size!==auto.params.symbols.length)
          throw Error('automation response malformed');
        return !auto.params.symbols.some(s => s?.symbol === symbol);
      };
      // Bracket the flat-position read. A grid rebuilt during that read must
      // keep the ledger latched; the exchange has no atomic cross-API snapshot.
      if (!await gridAbsent() || !await positionsFlat()) {
        results.push({act:'stop',market,done:false,skipped:true,error:'grid or position present; verification made no exchange write'});
        return {done:false,skipped:true};
      }
      if (io.assertAccount) await io.assertAccount();
      if (!await gridAbsent() || !await positionsFlat() || !await gridAbsent()) {
        results.push({act:'stop',market,done:false,skipped:true,error:'grid or position appeared during verification; no exchange write'});
        return {done:false,skipped:true};
      }
      if (ordinaryVerifiedIntent) {
        pending[market] = {kind:'stop_review',accountKey:prior.accountKey,at:prior.at,reason:'ordinary stop review verified',
          previousRiskStops:history,riskStop:{at:new Date().toISOString(),reason:prior.reason,status:'pending',
            phase:'awaiting-grid-review',reviewProtocol:1}};
      } else {
        archivePriorRisk();
        pending[market] = {...prior,previousRiskStops:history,riskStop:{...priorRisk}};
      }
      return finish();
    }

    const bound = isPositionRef(options.riskPositionRef);
    const kind = options.riskKind || riskKind(reason);
    const samePriorPosition = bound && !unknownCreate && (
      (isOrdinaryTrail(prior) && prior.trailPositionRef === options.riskPositionRef) ||
      (isOrdinaryStop(prior) && prior.positionRef === options.riskPositionRef &&
        (isUnsentDeadGridReview(prior) || isPreparedGridReview(prior) || hasDurableIssuedStop(prior) || hasDurableAcknowledgedStop(prior))) ||
      (isStopReview(prior) && gridHistoryMatchesPosition(prior,options.riskPositionRef) &&
        (!priorRisk || (validPendingRisk(priorRisk) && priorRisk.phase !== 'awaiting-grid-review' &&
          priorRisk.positionRef === options.riskPositionRef)))
    );
    if (isGridBasedRisk(kind) && !samePriorPosition) {
      const error='grid-based exit cannot bind prior grid risk to this position; manual review required';
      results.push({act:'stop',market,done:false,manualRequired:true,unconfirmed:true,error});
      return {done:false,manualRequired:true};
    }
    const checkLiveRisk = async () => {
      // A position ID does not identify a grid instance. A freshly planned
      // grid-loss exit must still recheck the current grid and its ledger.
      // trail_tp 停格（trailPositionRef 绑定）：确认语义=纯清理（仓位已平或由
      // closeOnStop 平掉），不需要 live risk 复核——重试时仓位已平是常态。
      // 仅 trail_tp 跳过；position_sl 等重规划 kind 仍须复核（仓位可能已被换掉）。
      // verifyOnly（只读核对、零写操作）跳过 live-risk 复核：其目的是记录核对结果
      // （完成/未知）而非门禁写操作——抛错只会让 pending 永久留存重试（12-05 HYPE
      // 卡死 16h+）。write 路径仍按 kind 白名单与 trail_tp 语义把关。
      if (kind === 'breaker' || options.verifyOnly === true || kind === 'trail_tp' || (bound && !['grid_sl','grid_tp','grid_range','auto_range'].includes(kind))) return;
      if (typeof io.confirmCurrentRisk !== 'function' || !await io.confirmCurrentRisk(market, kind, options.expectedUnboundPosition))
        throw Error(`current risk not confirmed (kind=${kind}, src=review); reobserve and review`);
    };
    const positionState = async () => {
      if (!bound || typeof io.getTrailPositionRef !== 'function') return 'unknown';
      const current = await io.getTrailPositionRef(symbol);
      if (current?.state === 'flat') return 'flat';
      if (current?.state === 'known' && isPositionRef(current.ref)) return current.ref === options.riskPositionRef ? 'known' : 'changed';
      return 'unknown';
    };
    if (bound && await positionState() !== 'known') throw Error('risk position changed or unavailable before stop');
    if (options.retryPendingRisk === true && !bound) throw Error('unbound risk stop cannot be retried automatically');
    await checkLiveRisk();
    archivePriorRisk();
    const { trailPositionRef, trailPhase, trailIntentVersion, trailAttemptId, ...retained } = prior;
    pending[market] = {...(isStopReview(prior) || unknownCreate ? retained : {}),
      kind:unknownCreate ? 'create' : 'stop_review',accountKey:prior.accountKey,at:new Date().toISOString(),
      reason:unknownCreate ? prior.reason : 'earlier trailing stop requires verification',previousRiskStops:history,
      riskStop:{at:new Date().toISOString(),reason:options.retryPendingRisk === true ? canonicalRiskReason(priorRisk.reason) : reason,status:'pending',phase:'prepared',
        reviewProtocol:1,...(bound ? {positionRef:options.riskPositionRef} : {})}};
    await save();

    const auto = await io.getAutomation();
    if (!Array.isArray(auto.params?.symbols)) throw Error('automation response malformed; risk intent retained');
    const matches = auto.params.symbols.filter(s => s?.symbol === symbol);
    if (matches.length > 1) throw Error('duplicate grid identity; manual review required');
    const entry = matches[0];
    if (!entry) {
      results.push({act:'stop',market,done:false,unconfirmed:true,manualRequired:true,error:'grid absent; reobserve before verification'});
      return {done:false};
    }
    if (['grid_sl','grid_tp','grid_range','auto_range'].includes(kind) &&
        (!Array.isArray(range) || range.length!==2 || !range.every(finiteNumber) ||
          !finiteNumber(entry.priceLow) || !finiteNumber(entry.priceHigh) ||
          Number(range[0])!==Number(entry.priceLow) || Number(range[1])!==Number(entry.priceHigh)))
      throw Error('planned grid range changed or unavailable before risk stop');
    if (options.expectedGrid != null && !gridMatchesObservation(entry,options.expectedGrid))
      throw Error('planned grid configuration changed before risk stop');
    const beforeDisable = async () => {
      pending[market].riskStop.phase = 'disable-issued';
      await save();
      try {
        if (bound && await positionState() !== 'known') throw Error('risk position changed before disable');
        await checkLiveRisk();
        const latest = await io.getAutomation();
        const current = Array.isArray(latest.params?.symbols) ? latest.params.symbols.filter(s=>s?.symbol===symbol) : [];
        if (current.length!==1 || !same(entry,current[0]))
          throw Error('grid configuration changed before disable');
      }
      catch (error) { pending[market].riskStop.phase = 'prepared'; await save(); throw error; }
    };
    const disabled = await io.jpatch('/wapi/v1/subaccount/automation', {
      active:true,params:{strategyType:'Grid',symbols:[{...entry,enabled:false,closePositionsOnStop:true,operation:'Upsert'}]},
    }, beforeDisable);
    if (disabled.status !== 200) throw Error(`stop ${market}: disable failed ${disabled.status}`);
    pending[market].riskStop.phase = 'disable-acknowledged';
    await save();
    let flat = false;
    try { flat = await io.waitFor(positionsFlat, 20000); } catch {}
    if (!flat) {
      results.push({act:'stop',market,done:false,timedOut:true});
      return {done:false};
    }
    // The automation endpoint exposes no verified grid-instance identity or
    // conditional Delete. A replacement can be flat and indistinguishable, so
    // never issue a symbol-only Delete here; keep cleanup for manual review.
    pending[market].riskStop.phase = 'awaiting-grid-review';
    await save();
    const error = 'position flat; grid instance cannot be verified for automatic deletion';
    results.push({act:'stop',market,done:false,manualRequired:true,unconfirmed:true,error});
    return {done:false,manualRequired:true};
  };
}
module.exports = {makeReviewStopGrid};
