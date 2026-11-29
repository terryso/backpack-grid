'use strict';

// Research-only, pure calculation. This module is deliberately not imported by
// observe/decide/act and cannot authorize a trade. A caller's assertions about
// history completeness and second-boundary semantics are assumptions, not proof.
const fs = require('node:fs');

const EVIDENCE = Object.freeze([
  'accountIdentity', 'positionIdentity', 'positionChanges', 'breakEvenChanges',
  'exposureChanges', 'leverageChanges', 'configHistory', 'markIdentity',
  'markCoverage', 'candleBoundaries', 'eventTimestampPrecision', 'clock',
]);
const REF = /^[a-f0-9]{64}$/;
const SYMBOL = /^[A-Za-z0-9]+_USDC_PERP$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

// Exchange prices and quantities arrive as decimal strings. Keep all ROI
// comparisons rational; binary floating point near a threshold can be wrong.
function decimal(v) {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) return null;
    v = String(v);
  }
  if (typeof v !== 'string' || !DECIMAL.test(v) || v.length > 64) return null;
  const negative = v.startsWith('-'), parts = (negative ? v.slice(1) : v).split('.');
  const fraction = parts[1] || '';
  const n = BigInt(parts[0] + fraction) * (negative ? -1n : 1n);
  return { n, d: 10n ** BigInt(fraction.length), text: v };
}

const cmp = (a,b) => a.n*b.d < b.n*a.d ? -1 : a.n*b.d > b.n*a.d ? 1 : 0;
const abs = a => ({n:a.n < 0n ? -a.n : a.n, d:a.d});

function roiAt(p,s) {
  // 100 * ((p - breakEven) * q) / ((exposure * p) / leverage)
  const difference = p.n*s.be.d - s.be.n*p.d;
  return { n:100n*difference*s.q.n*s.leverage.n*s.exposure.d,
    d:s.be.d*s.q.d*s.leverage.d*s.exposure.n*p.n };
}

function percent2(r) {
  const sign = r.n < 0n ? -1 : 1, n = r.n < 0n ? -r.n : r.n;
  let cents = (n*100n)/r.d;
  if (((n*100n)%r.d)*2n >= r.d) cents++;
  const prefix = sign < 0 && cents !== 0n ? '-' : '';
  return prefix + String(cents/100n) + '.' + String(cents%100n).padStart(2,'0');
}

// Backpack's mark candle timestamps are UTC strings without a suffix. Accept
// only the documented whole-second format and reject Date's rollover coercion.
function utcSecond(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v)) return null;
  const ms = Date.parse(v.replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19).replace('T', ' ') === v ? ms : null;
}

function unknown(reason, detail) {
  return { status: 'unknown', reason, ...(detail ? { detail } : {}), usableForAutoExit: false };
}

function evaluateWindow(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return unknown('invalid-input');
    const { symbol, positionRef, fromMs, toMs, observedAtMs, dataCompleteThroughMs, candles, segments, evidence, markRequest } = input;
    if (!SYMBOL.test(symbol || '') || !REF.test(positionRef || '')) return unknown('invalid-identity');
    if (![fromMs, toMs, observedAtMs, dataCompleteThroughMs].every(Number.isSafeInteger) || fromMs % 1000 || toMs % 1000 ||
        !Number.isSafeInteger(fromMs * 1000) || !Number.isSafeInteger(toMs * 1000) ||
        toMs - fromMs !== 300000 || dataCompleteThroughMs < toMs || observedAtMs < dataCompleteThroughMs)
      return unknown('invalid-window-or-watermark');
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return unknown('unverified-evidence', EVIDENCE);
    const missing = EVIDENCE.filter(k => evidence[k] !== 'verified');
    if (missing.length) return unknown('unverified-evidence', missing);
    if (input.candleSource !== 'backpack-mark-1s' || input.candleSemantics !== 'utc-start-inclusive-end-exclusive' ||
        !markRequest || markRequest.symbol !== symbol || markRequest.priceType !== 'Mark' || markRequest.interval !== '1s' ||
        markRequest.fromMs !== fromMs || markRequest.toMs !== toMs)
      return unknown('unverified-candle-source-or-semantics');
    if (!Array.isArray(candles) || candles.length !== 300) return unknown('incomplete-mark-candles');
    if (!Array.isArray(segments) || !segments.length) return unknown('incomplete-position-timeline');

    // A segment is a certified interval of fixed position state. If an update
    // occurs within a candle, OHLC does not tell which side of the update the
    // extreme occurred on, so refusing that case is essential.
    const states = [];
    let cursor = fromMs * 1000, side = null;
    for (const s of segments) {
      if (!s || typeof s !== 'object' || Array.isArray(s) || !Number.isSafeInteger(s.fromUs) ||
          !Number.isSafeInteger(s.toUs) || s.fromUs !== cursor || s.toUs <= s.fromUs || s.toUs > toMs * 1000)
        return unknown('incomplete-position-timeline');
      if (s.fromUs % 1000000 || s.toUs % 1000000) return unknown('intrasecond-position-change');
      if (s.positionRef !== positionRef) return unknown('position-changed');
      const q = decimal(s.quantity), exposure = decimal(s.netExposureQuantity), be = decimal(s.breakEvenPrice), leverage = decimal(s.leverage);
      if (!q || q.n === 0n || !exposure || exposure.n <= 0n || cmp(exposure,abs(q)) < 0 ||
          !be || be.n <= 0n || !leverage || cmp(leverage,decimal(1)) < 0 || cmp(leverage,decimal(100)) > 0)
        return unknown('invalid-position-state');
      if (side !== null && (q.n > 0n ? 1 : -1) !== side) return unknown('position-changed');
      side = q.n > 0n ? 1 : -1;
      states.push({ ...s, q, exposure, be, leverage });
      cursor = s.toUs;
    }
    if (cursor !== toMs * 1000) return unknown('incomplete-position-timeline');

    let stateIndex = 0, best = null;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) return unknown('invalid-mark-candle');
      const start = utcSecond(c.start), end = utcSecond(c.end), expected = fromMs + i * 1000;
      if (start !== expected || end !== expected + 1000) return unknown('mark-candle-gap-or-order');
      const high = decimal(c.high), low = decimal(c.low), open = decimal(c.open), close = decimal(c.close);
      if ([high, low, open, close].some(v => !v || v.n <= 0n) || cmp(low,high) > 0 || cmp(open,low) < 0 ||
          cmp(open,high) > 0 || cmp(close,low) < 0 || cmp(close,high) > 0)
        return unknown('invalid-mark-candle');
      while (stateIndex < states.length && start * 1000 >= states[stateIndex].toUs) stateIndex++;
      const s = states[stateIndex];
      if (!s || start * 1000 < s.fromUs || end * 1000 > s.toUs) return unknown('intrasecond-position-change');
      // PnL = (mark - breakEven) * signed quantity. Backpack's exposure
      // notional is exposure quantity * mark; the running bot divides it by
      // account leverage (capped by config) for this displayed ROI.
      const price = s.q.n > 0n ? high : low;
      const roi = roiAt(price,s);
      if (!best || cmp(roi,best.roi) > 0) best = { roi, price, startMs: start, endMs: end };
    }
    return { status: 'conditional', usableForAutoExit: false, peakRoiPct: percent2(best.roi),
      peakMarkPrice: best.price.text, peakSecond: { fromMs: best.startMs, toMs: best.endMs }, dataLagMs: observedAtMs - toMs,
      assumption: 'Caller-provided completeness and candle semantics are not independently proven.' };
  } catch {
    return unknown('invalid-input');
  }
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('usage: node scripts/trail_window_research.cjs <local-fixture.json>');
    console.log(JSON.stringify(evaluateWindow(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))), null, 2));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}

module.exports = { evaluateWindow, utcSecond, EVIDENCE };
