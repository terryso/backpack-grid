'use strict';
const { finiteNumber, positionListOk } = require('./state_schema.cjs');

function riskKind(reason) {
  const text = String(reason || '');
  if (text.startsWith('circuit breaker:')) return 'breaker';
  if (text.startsWith('AUTO_SL:')) return 'position_sl';
  if (text.startsWith('AUTO_TP:')) return 'position_tp';
  if (text.startsWith('AUTO_TRAIL:')) return 'trail_tp'; // trail 专属 kind——确认语义与 position_tp 相反（见 liveRiskConfirmed）
  if (text.startsWith('LIQ_DANGER')) return 'liquidation';
  if (text.startsWith('SL:') || /^backstop fired \(pnl -/.test(text)) return 'grid_sl';
  if (text.startsWith('TP:') || /^backstop fired \(pnl [^\-]/.test(text)) return 'grid_tp';
  if (text.startsWith('OUT_OF_RANGE:')) return 'grid_range';
  if (text.startsWith('AUTO_RANGE_EXIT:')) return 'auto_range';
  if (text.startsWith('DEAD_GRID:')) return 'dead_grid';
  return 'other';
}
const isGridBasedRisk = kind => ['grid_sl','grid_tp','grid_range','auto_range'].includes(kind);
const isGridReviewRisk = kind => isGridBasedRisk(kind) || kind === 'dead_grid';

function sameUnboundPosition(symbol, before, after) {
  if (!positionListOk(before) || !positionListOk(after)) return false;
  const a=before.find(p=>p.symbol===symbol),b=after.find(p=>p.symbol===symbol);
  if (!a || !b) return !a && !b;
  return ['positionId','netQuantity','breakEvenPrice','entryPrice','netExposureNotional'].every(key =>
    (a[key] == null && b[key] == null) || (a[key] != null && b[key] != null && String(a[key]) === String(b[key])));
}

// A fresh grid-loss plan made without a position ID must not silently follow
// an observably different exposure between observe and the live recheck.
// Matching fields are only a continuity check, not an exchange identity.
function matchesObservedExposure(symbol, observed, positions, refFor) {
  if (!observed || !positionListOk(positions)) return false;
  const current=positions.find(p=>p.symbol===symbol);
  if (observed.flat === true) return !current || (finiteNumber(current.netQuantity) && Number(current.netQuantity)===0);
  if (observed.flat !== false || !current || !finiteNumber(observed.size) || Number(observed.size)<=0 ||
      !['long','short'].includes(observed.side) || !finiteNumber(observed.breakeven) || Number(observed.breakeven)<=0 ||
      !finiteNumber(current.netQuantity) || !finiteNumber(current.breakEvenPrice) || typeof refFor !== 'function') return false;
  const qty=Number(current.netQuantity);
  return qty!==0 && Math.abs(qty)===Number(observed.size) && (qty>0?'long':'short')===observed.side &&
    Number(current.breakEvenPrice)===Number(observed.breakeven) && refFor(current)===null;
}

// Recompute the same hard-risk thresholds used by observe/decide using fresh,
// account-verified exchange data. Unknown or incomplete inputs fail closed.
function liveRiskConfirmed(kind, {symbol, positions, account, automation, marks, cfg}) {
  if (!positionListOk(positions)) return false;
  const position = positions.find(p => p.symbol === symbol);
  if (kind === 'trail_tp') {
    // trail 止盈的确认语义与固定阈值止盈相反：触发即意味着利润已回吐、阈值条件
    // 必然不成立——确认目标是"状态一致"，不是"阈值仍达到"。仓位已平/消失 → 纯
    // 清理（禁用可能已消失的 automation），安全放行；仓位仍在 → 由 stop 的
    // closePositionsOnStop 平掉，同样放行。身份绑定由 trailPositionRef 在
    // 首次执行时校验（bound 路径），重试时仓位已平无法做 ID 比对。
    return true;
  }
  if (kind === 'position_sl' || kind === 'position_tp') {
    if (!position || !['netQuantity','markPrice','breakEvenPrice','netExposureNotional'].every(k => finiteNumber(position[k]))
        || !finiteNumber(account?.leverageLimit) || !finiteNumber(cfg?.leverageCap)) return false;
    const qty=Number(position.netQuantity),mark=Number(position.markPrice),breakeven=Number(position.breakEvenPrice);
    const notional=Number(position.netExposureNotional),leverage=Math.min(Number(cfg.leverageCap),Number(account.leverageLimit));
    if (!qty || mark<=0 || breakeven<=0 || notional<=0 || leverage<=0) return false;
    const pct=Number((((mark-breakeven)*qty)/(notional/leverage)*100).toFixed(2));
    const threshold=kind==='position_sl' ? (finiteNumber(cfg.positionStopLossPct) ? Number(cfg.positionStopLossPct) : 150)
      : (cfg.positionTakeProfitPct === undefined ? 150 : Number(cfg.positionTakeProfitPct));
    return Number.isFinite(pct) && Number.isFinite(threshold) && threshold>0 &&
      (kind==='position_sl' ? pct<=-threshold : pct>=threshold);
  }
  if (kind === 'liquidation') {
    if (!position || !['netQuantity','markPrice','estLiquidationPrice'].every(k => finiteNumber(position[k]))) return false;
    const qty=Number(position.netQuantity),mark=Number(position.markPrice),liq=Number(position.estLiquidationPrice);
    return qty!==0 && mark>0 && liq>0 && finiteNumber(cfg?.liqDangerPct) && Math.abs(mark-liq)/mark*100<Number(cfg.liqDangerPct);
  }
  if (kind === 'grid_sl' || kind === 'grid_tp') {
    if (!Array.isArray(automation?.params?.symbols) || !Array.isArray(automation?.snapshot?.symbols)) return false;
    const grids=automation.params.symbols.filter(g => g.symbol===symbol),snapshots=automation.snapshot.symbols.filter(s => s.symbol===symbol);
    if (grids.length!==1 || snapshots.length!==1) return false;
    const grid=grids[0],snap=snapshots[0];
    const ledger=snap?.pnl;
    if (!grid || !ledger || !finiteNumber(grid.allocationUsd) || Number(grid.allocationUsd)<=0 ||
        !['soldValue','boughtValue','netPosition','quoteAssetFees'].every(k => finiteNumber(ledger[k])) ||
        (ledger.baseAssetFees != null && !finiteNumber(ledger.baseAssetFees)) ||
        !finiteNumber(kind==='grid_sl'?cfg?.stopLossPct:cfg?.takeProfitPct)) return false;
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
    return Number.isFinite(pct) && (kind==='grid_sl' ? pct<=-Number(cfg.stopLossPct) : pct>=Number(cfg.takeProfitPct));
  }
  if (kind === 'grid_range' || kind === 'auto_range') {
    if (!Array.isArray(automation?.params?.symbols) || !Array.isArray(marks)) return false;
    const grids=automation.params.symbols.filter(g=>g?.symbol===symbol),prices=marks.filter(m=>m?.symbol===symbol);
    if (grids.length!==1 || prices.length!==1 || !finiteNumber(grids[0].priceLow) || !finiteNumber(grids[0].priceHigh)
        || !finiteNumber(prices[0].markPrice)) return false;
    const lo=Number(grids[0].priceLow),hi=Number(grids[0].priceHigh),price=Number(prices[0].markPrice);
    const buffer=kind==='grid_range' ? cfg.exitBufferPct : (cfg.breachBufferPct === undefined ? 0.5 : cfg.breachBufferPct);
    return lo>0 && hi>lo && price>0 && finiteNumber(buffer) && Number(buffer)>=0 &&
      (price<lo*(1-Number(buffer)/100) || price>hi*(1+Number(buffer)/100));
  }
  return false;
}
module.exports={riskKind,isGridBasedRisk,isGridReviewRisk,sameUnboundPosition,matchesObservedExposure,liveRiskConfirmed};
