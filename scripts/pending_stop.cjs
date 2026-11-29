'use strict';
const { isPositionRef } = require('./position_ref.cjs');
const { createIntentState } = require('./pending_create.cjs');
const { isGridBasedRisk, isGridReviewRisk, riskKind } = require('./live_risk.cjs');

const isStopReview = entry => entry?.kind === 'stop_review';
const isOrdinaryTrail = entry => !!entry && entry.kind !== 'create' && !isStopReview(entry)
  && (Object.prototype.hasOwnProperty.call(entry, 'trailPositionRef') || /AUTO_TRAIL/.test(String(entry.reason || '')));
const isOrdinaryStop = entry => !!entry && (entry.kind !== 'create' || entry.phase === 'acknowledged')
  && !isStopReview(entry) && !isOrdinaryTrail(entry);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const ordinaryStopRecordOk = entry => entry?.kind === 'ordinary_stop' && entry.stopProtocol === 1 && uuid(entry.stopIntentId)
  && typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at)) && typeof entry.reason === 'string' && !!entry.reason.trim()
  && (!Object.prototype.hasOwnProperty.call(entry, 'positionRef') || isPositionRef(entry.positionRef))
  && !Object.prototype.hasOwnProperty.call(entry, 'riskStop') && !Object.prototype.hasOwnProperty.call(entry, 'previousRiskStops');
const hasDurablePreparedStop = entry => ordinaryStopRecordOk(entry) && entry.phase === 'prepared'
  && !Object.prototype.hasOwnProperty.call(entry, 'stopAttemptId');
const hasDurableIssuedStop = entry => ordinaryStopRecordOk(entry) && entry.phase === 'issued' && uuid(entry.stopAttemptId);
const hasDurableAcknowledgedStop = entry => ordinaryStopRecordOk(entry) && entry.phase === 'acknowledged'
  && entry.requiresManual !== true && uuid(entry.stopAttemptId);
// Version 2 durably writes "issued" before sending. Older prepared records
// cannot prove that the issued transition survived a power loss.
const hasDurablePreparedTrail = entry => entry?.trailIntentVersion === 2 && entry.trailPhase === 'prepared'
  && !Object.prototype.hasOwnProperty.call(entry, 'trailAttemptId') && isPositionRef(entry.trailPositionRef);
const trailWasUnsent = entry => isOrdinaryTrail(entry) && hasDurablePreparedTrail(entry);
const validPendingRisk = entry => entry?.status === 'pending' && typeof entry.reason === 'string' && !!entry.reason.trim()
  && typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at))
  && ['prepared','disable-issued','disable-acknowledged','delete-issued','awaiting-grid-review'].includes(entry.phase);

function previousOutcomeNeedsReview(entry) {
  if (!Array.isArray(entry?.previousRiskStops) || !entry.previousRiskStops.length) return true;
  return entry.previousRiskStops.some(record => {
    if (record?.kind === 'trail') return record.outcome !== 'unsent' || !trailWasUnsent(record.entry);
    if (record?.kind === 'ordinary') return !((record.outcome === 'unsent' && hasDurablePreparedStop(record.entry)) ||
      (record.outcome === 'acknowledged' && hasDurableAcknowledgedStop(record.entry)));
    if (record?.kind === 'create-unsent') return record.outcome !== 'unsent' || createIntentState(record.entry) !== 'prepared';
    if (record?.kind === 'risk') return !validPendingRisk(record.entry) || !(
      (record.outcome === 'unsent' && record.entry.phase === 'prepared') ||
      (record.outcome === 'acknowledged' && ['disable-acknowledged','awaiting-grid-review'].includes(record.entry.phase)));
    return true;
  });
}

function ordinaryStopHistory(entry, {acknowledgedSafe=false} = {}) {
  if (entry?.kind !== 'ordinary_stop' || entry.stopProtocol !== 1)
    return [{kind:'legacy-stop',outcome:'unknown',entry}];
  const history=[];
  if (entry.priorStop != null) {
    if (createIntentState(entry.priorStop) === 'prepared') history.push({kind:'create-unsent',outcome:'unsent',entry:entry.priorStop});
    else history.push({kind:'legacy-stop',outcome:'unknown',entry:entry.priorStop});
  }
  const {priorStop,...attempt}=entry;
  const outcome=hasDurablePreparedStop(attempt)?'unsent':acknowledgedSafe && hasDurableAcknowledgedStop(attempt)?'acknowledged':'unknown';
  history.push({kind:'ordinary',outcome,entry:attempt});
  return history;
}

function canClearPreparedStop(entry) {
  return entry?.requiresManual !== true && hasDurablePreparedStop(entry) &&
    (!isGridReviewRisk(riskKind(entry.reason)) || isPositionRef(entry.positionRef)) &&
    !previousOutcomeNeedsReview({previousRiskStops:ordinaryStopHistory(entry)});
}

// Dead-grid rotation is held before dispatch. It must not suppress independent
// safety checks on the current grid when no older unknown request is nested.
function isUnsentDeadGridReview(entry) {
  return entry?.requiresManual === true && hasDurablePreparedStop(entry) && /^DEAD_GRID:/.test(entry.reason)
    && (!Object.prototype.hasOwnProperty.call(entry, 'positionRef') || isPositionRef(entry.positionRef))
    && !previousOutcomeNeedsReview({previousRiskStops:ordinaryStopHistory(entry)});
}

// An unbound grid-only exit or dead-grid advisory was never dispatched. Keep
// it for review until an absent grid and flat position are verified.
function isUnboundGridReview(entry) {
  return entry?.requiresManual === true && entry.manualReason === 'unbound-grid-risk' && hasDurablePreparedStop(entry)
    && !Object.prototype.hasOwnProperty.call(entry, 'positionRef') && isGridReviewRisk(riskKind(entry.reason))
    && !previousOutcomeNeedsReview({previousRiskStops:ordinaryStopHistory(entry)});
}

// A bound grid-only plan has not been sent; retain its original position
// through executor failures and refuse to transfer it to a replacement.
function isPreparedGridReview(entry) {
  return entry?.requiresManual === true && entry.manualReason === 'grid-risk-review' && hasDurablePreparedStop(entry)
    && isPositionRef(entry.positionRef) && isGridBasedRisk(riskKind(entry.reason))
    && !previousOutcomeNeedsReview({previousRiskStops:ordinaryStopHistory(entry)});
}

// A later risk record does not identify the position to which older grid
// ledger PnL belonged. Every retained origin must bind to the same position.
function gridHistoryMatchesPosition(entry, positionRef) {
  if (!isPositionRef(positionRef) || !Array.isArray(entry?.previousRiskStops) || !entry.previousRiskStops.length) return false;
  return entry.previousRiskStops.every(record => {
    if (!record || !['trail','ordinary','risk'].includes(record.kind) || !record.entry) return false;
    const refs=['positionRef','trailPositionRef'].filter(key=>Object.prototype.hasOwnProperty.call(record.entry,key))
      .map(key=>record.entry[key]);
    return refs.length>0 && refs.every(ref=>isPositionRef(ref) && ref===positionRef);
  });
}

function riskAttemptOutcome(attempt) {
  if (!validPendingRisk(attempt)) return 'unknown';
  if (attempt?.phase === 'prepared') return 'unsent';
  if (['disable-acknowledged','awaiting-grid-review'].includes(attempt?.phase)) return 'acknowledged';
  return 'unknown';
}

function canonicalRiskReason(reason) {
  let text=String(reason || '');const prefix='pending risk stop retry (';
  while (text.startsWith(prefix) && text.endsWith(')')) text=text.slice(prefix.length,-1);
  return text;
}

module.exports = { isStopReview, isOrdinaryTrail, isOrdinaryStop, hasDurablePreparedStop, hasDurableIssuedStop, hasDurableAcknowledgedStop,
  canClearPreparedStop, isUnsentDeadGridReview, isUnboundGridReview, isPreparedGridReview, gridHistoryMatchesPosition, ordinaryStopHistory,
  hasDurablePreparedTrail, trailWasUnsent, validPendingRisk, previousOutcomeNeedsReview, riskAttemptOutcome, canonicalRiskReason };
