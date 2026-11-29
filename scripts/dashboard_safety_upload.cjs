'use strict';
// Local throttle override: urgent risk-state changes use the existing snapshot
// upload. Checkpoints contain hashes only and advance after confirmed readback.
const fs=require('node:fs'),path=require('node:path');
const {hash,stable,atomic,expectedIdentity}=require('./contracts.cjs');
const {finiteNumber,plainObject}=require('./state_schema.cjs');
const {isPositionRef}=require('./position_ref.cjs');
const root=process.env.BG_ROOT || path.join(__dirname,'..');
const file=name=>path.join(root,'state',name);
const read=name=>JSON.parse(fs.readFileSync(file(name),'utf8'));
const optional=name=>{try{return read(name);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const list=value=>Array.isArray(value)?[...value].sort():null;

function inspect() {
  const cfg=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
  const identity=expectedIdentity(root,cfg),obs=read('observed.json'),snap=read('dashboard.json');
  if(!plainObject(obs)||!plainObject(snap)||!Array.isArray(obs.positions)||!Array.isArray(obs.gridRows)||
      !Array.isArray(snap.positions)||!Array.isArray(snap.grids)||snap.updatedAt!==obs.at||!Number.isFinite(Date.parse(obs.at)) ||
      !plainObject(obs.identity)||obs.identity.accountKey!==identity.accountKey || snap.identityValid!==true)
    throw Error('snapshot identity or observation unavailable');
  if(new Set(obs.positions.map(p=>p?.market)).size!==obs.positions.length ||
      new Set(snap.positions.map(p=>p?.market)).size!==snap.positions.length || snap.positions.length!==obs.positions.length ||
      new Set(obs.gridRows.map(g=>g?.market)).size!==obs.gridRows.length ||
      new Set(snap.grids.map(g=>g?.market)).size!==snap.grids.length || snap.grids.length!==obs.gridRows.length)
    throw Error('snapshot markets ambiguous');
  let missingRef=false;
  const positions=obs.positions.map(p=>{
    if(!plainObject(p)||typeof p.market!=='string'||typeof p.symbol!=='string'||!finiteNumber(p.size)||
        Number(p.size)<0||!['long','short'].includes(p.side)||!finiteNumber(p.breakeven)||Number(p.breakeven)<=0)
      throw Error('position incomplete');
    const shown=snap.positions.find(item=>item?.market===p.market);
    if(!shown || shown.symbol!==p.symbol || shown.side!==p.side || !finiteNumber(shown.size) ||
        !finiteNumber(shown.breakeven) || Number(shown.size)!==Number(p.size) || Number(shown.breakeven)!==Number(p.breakeven))
      throw Error('position snapshot changed');
    const ref=isPositionRef(obs.positionRefs?.[p.market])?obs.positionRefs[p.market]:null;
    if(Number(p.size)!==0 && !ref)missingRef=true;
    return {market:p.market,symbol:p.symbol,side:p.side,size:String(p.size),breakeven:String(p.breakeven),ref};
  }).sort((a,b)=>a.market.localeCompare(b.market));
  const grids=obs.gridRows.map(g=>{
    if(!plainObject(g)||typeof g.market!=='string'||!Array.isArray(g.range)||g.range.length!==2)throw Error('grid incomplete');
    const shown=snap.grids.find(item=>item?.market===g.market);
    if(!shown || shown.status!==g.status || (shown.nativeSL??null)!==(g.nativeSL??null))throw Error('grid snapshot changed');
    return {market:g.market,status:g.status??null,direction:g.direction??null,range:g.range,count:g.count??null,
      allocation:g.allocationRaw??null,nativeTP:g.nativeTP??null,nativeSL:g.nativeSL??null,closeOnStop:g.nativeCloseOnStop??null};
  }).sort((a,b)=>a.market.localeCompare(b.market));
  const pending=optional('pending_stops.json');
  if(pending!==null && (!plainObject(pending)||Object.values(pending).some(p=>!plainObject(p)||p.accountKey!==identity.accountKey)))
    throw Error('pending state unavailable');
  const pendingState=Object.entries(pending || {}).map(([market,p])=>({market,kind:p.kind??null,phase:p.phase??null,
    manual:p.requiresManual===true,reason:p.manualReason??null,protectionUnconfirmed:p.protectionUnconfirmed===true,
    riskStatus:p.riskStop?.status??null,riskPhase:p.riskStop?.phase??null})).sort((a,b)=>a.market.localeCompare(b.market));
  const health={dataValid:snap.dataValid??null,riskStateValid:snap.riskStateValid??null,riskWriteValid:snap.riskWriteValid??null,
    manualPauseValid:snap.manualPauseValid??null,pendingCorrupt:snap.pendingCorrupt??null,riskPaused:snap.riskPaused??null,
    lastRoundStatus:snap.lastRoundStatus??null,marketDataAvailable:snap.marketDataAvailable??null,
    pending:list(snap.pending),orphans:list(snap.orphans),manualPauses:list(snap.manualPauses)};
  const direction={version:snap.direction?.version??null,lastEvent:snap.direction?.lastCloudEvent??null,
    snapshotId:snap.direction?.chainSnapshot?.id??null,snapshotHealth:snap.direction?.snapshotHealth?.reason??null};
  const settings={slPct:snap.slPct??null,tpPct:snap.tpPct??null,autoExits:snap.autoExits??null};
  // Position marks and PnL vary every round; the sentinel fetches live marks.
  // Size, entry, identity, protections, health and direction changes are urgent.
  const digest=hash(stable({positions,grids,pendingState,health,direction,settings}));
  return {version:1,accountHash:hash(identity.accountKey),digest,observedAt:obs.at,
    missingRef,unsafe:snap.dataValid!==true || snap.marketDataAvailable!==true || snap.riskStateValid!==true ||
      snap.riskWriteValid!==true || snap.manualPauseValid!==true || snap.pendingCorrupt!==false};
}

function plan() {
  const view=inspect(),checkpoint=optional('dashboard_safety_checkpoint.json'),last=optional('dashboard_upload.json');
  const valid=checkpoint?.version===1 && typeof checkpoint.accountHash==='string' && typeof checkpoint.digest==='string';
  const force=view.unsafe || view.missingRef || !valid || checkpoint.accountHash!==view.accountHash ||
    checkpoint.digest!==view.digest || last?.ok!==true;
  const payload={...view,startedAt:new Date().toISOString()};
  atomic(file('dashboard_safety_plan.json'),payload);
  return force;
}

function commit() {
  const planned=read('dashboard_safety_plan.json'),status=read('dashboard_upload.json'),current=inspect();
  const start=Date.parse(planned.startedAt),at=Date.parse(status.at);
  if(planned.version!==1 || !Number.isFinite(start) || !Number.isFinite(at) || at<start || status.ok!==true ||
      status.snapshotAt!==planned.observedAt || current.observedAt!==planned.observedAt ||
      current.accountHash!==planned.accountHash || current.digest!==planned.digest) return false;
  atomic(file('dashboard_safety_checkpoint.json'),{version:1,accountHash:planned.accountHash,digest:planned.digest});
  return true;
}

module.exports={inspect,plan,commit};
if(require.main===module){
  try {const mode=process.argv[2];if(mode==='plan')process.exitCode=plan()?0:1;
    else if(mode==='commit')process.exitCode=commit()?0:1;else throw Error('invalid mode');}
  catch {process.exitCode=2;}
}
