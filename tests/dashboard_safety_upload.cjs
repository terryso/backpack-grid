'use strict';
// Risk and receipt changes may bypass an optional uploader throttle without
// publishing through any new endpoint. All upload I/O here is simulated.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const ROOT=path.join(__dirname,'..'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'bg-snapshot-safety-'));
const put=(name,value)=>fs.writeFileSync(path.join(dir,name),typeof value==='string'?value:JSON.stringify(value));
const read=name=>JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
const check=(name,fn)=>{fn();console.log('PASS '+name);};
try{
  fs.mkdirSync(path.join(dir,'state'));fs.mkdirSync(path.join(dir,'scripts'));
  for(const file of ['dashboard_safety_upload.cjs','direction_ack_due.cjs','grid_direction.cjs','contracts.cjs','state_schema.cjs','position_ref.cjs'])
    fs.copyFileSync(path.join(ROOT,'scripts',file),path.join(dir,'scripts',file));
  const identity={userId:'fixture',subaccountId:3,accountKey:'fixture-3'},at=new Date().toISOString();
  put('config.json',{subaccountId:3});put('state/account_identity.json',identity);put('state/pending_stops.json',{});
  put('state/direction_override.json',{schemaVersion:1,accountKey:identity.accountKey,directions:{},lastCloudEvent:{id:'event-1',status:'applied'}});
  let obs={at,identity,positionRefs:{'SOL-PERP':'a'.repeat(64)},positions:[{market:'SOL-PERP',symbol:'SOL_USDC_PERP',
    side:'short',size:'1',breakeven:'100',mark:'100',liq:'150',pnlPct:0}],gridRows:[{market:'SOL-PERP',status:'Triggered',
    direction:'Short',range:['90','110'],count:20,allocationRaw:1000,nativeTP:10,nativeSL:6,nativeCloseOnStop:true}]};
  let snap={updatedAt:at,identityValid:true,dataValid:true,riskStateValid:true,riskWriteValid:true,manualPauseValid:true,
    pendingCorrupt:false,riskPaused:false,lastRoundStatus:'ok',marketDataAvailable:true,pending:[],orphans:[],manualPauses:[],
    direction:{version:'b'.repeat(64),lastCloudEvent:{id:'event-1',status:'applied'}},slPct:6,tpPct:10,
    autoExits:{enabled:true,posSl:100,posTp:0},positions:[],grids:[]};
  const sync=()=>{snap.updatedAt=obs.at;snap.positions=structuredClone(obs.positions);snap.grids=obs.gridRows.map(g=>({market:g.market,status:g.status,nativeSL:g.nativeSL}));
    put('state/observed.json',obs);put('state/dashboard.json',snap);};
  sync();const previous=process.env.BG_ROOT;process.env.BG_ROOT=dir;
  const policy=require(path.join(dir,'scripts/dashboard_safety_upload.cjs'));
  const ack=(ok=true)=>put('state/dashboard_upload.json',{at:new Date(Date.now()+10).toISOString(),ok,snapshotAt:obs.at});
  const checkpoint=()=>{policy.plan();ack();assert.equal(policy.commit(),true);};
  check('first snapshot and material position changes bypass throttling',()=>{
    assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);assert.equal(policy.plan(),false);
    obs.positions[0].size='2';sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    obs.positions[0].breakeven='101';sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    obs.positionRefs['SOL-PERP']='c'.repeat(64);sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
  });
  check('routine mark and unrealized PnL changes remain throttled',()=>{
    obs.positions[0].mark='103';obs.positions[0].pnlPct=-3;sync();assert.equal(policy.plan(),false);
  });
  check('new and closed positions bypass throttling',()=>{
    obs.positions.push({market:'ETH-PERP',symbol:'ETH_USDC_PERP',side:'long',size:'1',breakeven:'2000'});
    obs.positionRefs['ETH-PERP']='e'.repeat(64);sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    obs.positions.pop();delete obs.positionRefs['ETH-PERP'];sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
  });
  check('grid protections, health and direction changes bypass throttling',()=>{
    obs.gridRows[0].nativeSL=null;sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    snap.pendingCorrupt=true;sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    snap.pendingCorrupt=false;snap.direction.version='d'.repeat(64);sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
  });
  check('an open position without a reference stays on the five-minute cadence',()=>{
    obs.positionRefs={};sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);assert.equal(policy.plan(),true);
    obs.positionRefs={'SOL-PERP':'c'.repeat(64)};sync();checkpoint();
  });
  check('unverified risk state stays on the five-minute cadence until it recovers',()=>{
    snap.riskWriteValid=false;sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    assert.equal(policy.plan(),true);snap.riskWriteValid=true;sync();assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
    assert.equal(policy.plan(),false);
  });
  check('failed or stale upload and changed state never advance the checkpoint',()=>{
    obs.positions[0].size='3';sync();assert.equal(policy.plan(),true);ack(false);assert.equal(policy.commit(),false);
    put('state/dashboard_upload.json',{at:new Date(Date.now()-60000).toISOString(),ok:true,snapshotAt:obs.at});
    assert.equal(policy.commit(),false);assert.equal(policy.plan(),true);ack();obs.positions[0].size='4';sync();
    assert.equal(policy.commit(),false);assert.equal(policy.plan(),true);ack();assert.equal(policy.commit(),true);
  });
  check('inconsistent snapshot and observation fail closed to forced upload',()=>{
    snap.positions[0].size='999';put('state/dashboard.json',snap);assert.throws(()=>policy.plan(),/position snapshot changed/);sync();
  });
  // Exercise the production shell wrapper with a mock 15-minute uploader.
  put('scripts/dashboard_data.cjs',"const fs=require('fs');const s=JSON.parse(fs.readFileSync('state/fixture_snapshot.json'));s.generatedAt=new Date().toISOString();fs.writeFileSync('state/dashboard.json',JSON.stringify(s));\n");
  put('scripts/upload_dashboard.sh',`#!/bin/bash
node scripts/dashboard_data.cjs
if [ "\${DASH_SNAPSHOT_FORCE:-0}" = 1 ]; then
  echo post >> state/mock_posts
  node -e 'const fs=require("fs"),s=JSON.parse(fs.readFileSync("state/dashboard.json"));fs.writeFileSync("state/dashboard_upload.json",JSON.stringify({at:new Date().toISOString(),ok:process.env.MOCK_FAIL!=="1",snapshotAt:s.updatedAt}))'
fi
`);
  const src=fs.readFileSync(path.join(ROOT,'scripts/run_round.sh'),'utf8'),fn=src.match(/^upload_dashboard\(\) \{[\s\S]*?^\}/m);assert(fn);
  const upload=(extra={})=>{put('state/fixture_snapshot.json',snap);const r=spawnSync('/bin/bash',['-c',fn[0]+'\nupload_dashboard'],{
    cwd:dir,env:{...process.env,BG_ROOT:dir,DASH_SNAPSHOT_FORCE:'0',...extra},encoding:'utf8',timeout:15000});assert.equal(r.status,0,r.stderr);};
  const posts=()=>{try{return fs.readFileSync(path.join(dir,'state/mock_posts'),'utf8').trim().split('\n').length;}catch{return 0;}};
  check('wrapper forces material risk changes and retains normal throttle',()=>{
    fs.rmSync(path.join(dir,'state/dashboard_safety_checkpoint.json'),{force:true});upload();assert.equal(posts(),1);
    upload();assert.equal(posts(),1);obs.positions[0].size='5';sync();upload();assert.equal(posts(),2);upload();assert.equal(posts(),2);
  });
  check('wrapper forces pending receipts and returns to throttle after acknowledgment',()=>{
    const {refreshAckDue}=require(path.join(dir,'scripts/direction_ack_due.cjs'));
    refreshAckDue(dir,identity.accountKey,{pending:{id:'event-1'}});upload();assert.equal(posts(),3);
    upload();assert.equal(posts(),4);refreshAckDue(dir,identity.accountKey,{pending:null,lastAcknowledged:{id:'event-1',status:'applied'}});
    upload();assert.equal(posts(),4);
  });
  check('wrapper retries failed safety uploads without advancing checkpoint',()=>{
    obs.positions[0].size='6';sync();upload({MOCK_FAIL:'1'});assert.equal(posts(),5);
    upload();assert.equal(posts(),6);upload();assert.equal(posts(),6);
  });
  if(previous===undefined)delete process.env.BG_ROOT;else process.env.BG_ROOT=previous;
}finally{fs.rmSync(dir,{recursive:true,force:true});}
