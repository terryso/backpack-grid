'use strict';
const { finiteNumber, positionListOk } = require('./state_schema.cjs');

function riskKind(reason) {
  const text = String(reason || '');
  if (text.startsWith('circuit breaker:')) return 'breaker';
  if (text.startsWith('AUTO_SL:')) return 'position_sl';
  if (text.startsWith('LIQ_DANGER:')) return 'liquidation';
  if (text.startsWith('SL:') || /^backstop fired \(pnl -/.test(text)) return 'grid_sl';
  return 'other';
}

function sameUnboundPosition(symbol, before, after) {
  if (!positionListOk(before) || !positionListOk(after)) return false;
  const a=before.find(p=>p.symbol===symbol),b=after.find(p=>p.symbol===symbol);
  if (!a || !b) return !a && !b;
  return ['positionId','netQuantity','breakEvenPrice','entryPrice','netExposureNotional'].every(key =>
    (a[key] == null && b[key] == null) || (a[key] != null && b[key] != null && String(a[key]) === String(b[key])));
}

// Recompute the same hard-risk thresholds used by observe/decide using fresh,
// account-verified exchange data. Unknown or incomplete inputs fail closed.
function liveRiskConfirmed(kind, {symbol, positions, account, automation, cfg}) {
  if (!positionListOk(positions)) return false;
  const position = positions.find(p => p.symbol === symbol);
  if (kind === 'position_sl') {
    if (!position || !['netQuantity','markPrice','breakEvenPrice','netExposureNotional'].every(k => finiteNumber(position[k]))
        || !finiteNumber(account?.leverageLimit) || !finiteNumber(cfg?.leverageCap)) return false;
    const qty=Number(position.netQuantity),mark=Number(position.markPrice),breakeven=Number(position.breakEvenPrice);
    const notional=Number(position.netExposureNotional),leverage=Math.min(Number(cfg.leverageCap),Number(account.leverageLimit));
    if (!qty || mark<=0 || breakeven<=0 || notional<=0 || leverage<=0) return false;
    const pct=Number((((mark-breakeven)*qty)/(notional/leverage)*100).toFixed(2));
    const threshold=finiteNumber(cfg.positionStopLossPct) ? Number(cfg.positionStopLossPct) : 150;
    return Number.isFinite(pct) && pct <= -threshold;
  }
  if (kind === 'liquidation') {
    if (!position || !['netQuantity','markPrice','estLiquidationPrice'].every(k => finiteNumber(position[k]))) return false;
    const qty=Number(position.netQuantity),mark=Number(position.markPrice),liq=Number(position.estLiquidationPrice);
    return qty!==0 && mark>0 && liq>0 && finiteNumber(cfg?.liqDangerPct) && Math.abs(mark-liq)/mark*100<Number(cfg.liqDangerPct);
  }
  if (kind === 'grid_sl') {
    if (!Array.isArray(automation?.params?.symbols) || !Array.isArray(automation?.snapshot?.symbols)) return false;
    const grids=automation.params.symbols.filter(g => g.symbol===symbol),snapshots=automation.snapshot.symbols.filter(s => s.symbol===symbol);
    if (grids.length!==1 || snapshots.length!==1) return false;
    const grid=grids[0],snap=snapshots[0];
    const ledger=snap?.pnl;
    if (!grid || !ledger || !finiteNumber(grid.allocationUsd) || Number(grid.allocationUsd)<=0 ||
        !['soldValue','boughtValue','netPosition','quoteAssetFees'].every(k => finiteNumber(ledger[k])) ||
        (ledger.baseAssetFees != null && !finiteNumber(ledger.baseAssetFees)) || !finiteNumber(cfg?.stopLossPct)) return false;
    const net=Number(ledger.netPosition);
    if (net!==0 && !position) return false;
    if (position && (!finiteNumber(position.netQuantity) || !finiteNumber(position.cumulativeFundingPayment))) return false;
    const live=position && Number(position.netQuantity)!==0;
    if ((live || net!==0) && (!finiteNumber(position?.markPrice) || Number(position.markPrice)<=0)) return false;
    const mark=position && finiteNumber(position.markPrice) && Number(position.markPrice)>0 ? Number(position.markPrice) : 0;
    const fees=Number(ledger.quoteAssetFees)+Number(ledger.baseAssetFees || 0)*mark;
    const pnl=Number(ledger.soldValue)-Number(ledger.boughtValue)+net*mark-fees;
    const funding=position ? Number(position.cumulativeFundingPayment) : 0;
    const pct=(pnl+funding)/Number(grid.allocationUsd)*100;
    return Number.isFinite(pct) && pct<=-Number(cfg.stopLossPct);
  }
  return false;
}
module.exports={riskKind,sameUnboundPosition,liveRiskConfirmed};
