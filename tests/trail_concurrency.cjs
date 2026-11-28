'use strict';
// Two real act.mjs executions share a live plan. Exchange calls are local mocks.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const root=path.join(__dirname,'..'),{dispatchSource,mockEgo,fixtureTask}=require('./ego_fixture.cjs');
const {hash}=require('../scripts/contracts.cjs'),{positionRef}=require('../scripts/position_ref.cjs');
const {ownerStart}=require('../scripts/execution_lease.cjs'),{fixture}=require('./pending_create_recovery.cjs');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const d=fs.mkdtempSync(path.join(os.tmpdir(),'dual-trail-actor-'));fs.mkdirSync(path.join(d,'state'));
fs.cpSync(path.join(root,'scripts'),path.join(d,'scripts'),{recursive:true});
const cfg=JSON.parse(fs.readFileSync(path.join(root,'config.example.json'))),identity={userId:'fixture',subaccountId:3,accountKey:'fixture-3'};
cfg.watch={spaceId:7,page:'p1'};
const market='UNI-PERP',symbol='UNI_USDC_PERP',A={symbol,positionId:'A',netQuantity:'-1',markPrice:'100',estLiquidationPrice:'150',userId:'fixture',subaccountId:3},B={...A,positionId:'B'};
const ref=positionRef(identity,A),at=new Date().toISOString(),runId='same-live-round';
const action={act:'stop',market,range:[90,110],reason:'AUTO_TRAIL: fixture',trailPositionRef:ref};
const put=(name,v)=>fs.writeFileSync(path.join(d,name),typeof v==='string'?v:JSON.stringify(v));
put('config.json',cfg);put('state/account_identity.json',identity);put('state/last_round_status','running');
put('state/run_context.json',{runId,identity,startedAt:at,ownerPid:process.pid,ownerStart:ownerStart(process.pid)});
put('state/actions.json',[action]);put('state/actions_meta.json',{runId,planId:'same-plan',identity,at,configHash:hash(cfg),actionsHash:hash([action]),riskWriteOk:true,subaccountId:3});
put('state/pending_stops.json',{[market]:{accountKey:identity.accountKey,at,reason:'AUTO_TRAIL: fixture',trailPositionRef:ref,trailPhase:'prepared',trailIntentVersion:2}});
let release,entered,patches=0;const paused=new Promise(r=>entered=r),resume=new Promise(r=>release=r);
function page(which){let posReads=0;return {async url(){return 'https://backpack.exchange/portfolio/balances/assets';},async goto(){},async waitForTimeout(){},
 async fetch(url,opts={}){const u=new URL(url);let payload;
  if(opts.method==='PATCH'){patches++;throw Error('fixture stop response lost');}
  if(u.pathname.endsWith('/collateral'))payload={'fixture-3':{netEquity:'1000',netEquityAvailable:'500'}};
  else if(u.pathname.endsWith('/automation'))payload={params:{symbols:[{symbol,enabled:true}]}};
  else if(u.pathname.endsWith('/position')){posReads++;if(which==='first'&&posReads===2){entered();await resume;payload=[B];}else payload=[A];}
  else throw Error('unexpected fixture read');
  return{status:200,body:JSON.stringify(payload)};
 }}}
async function run(which){let exit=0,error=null;try{const source=dispatchSource(fs.readFileSync(path.join(root,'scripts/act.mjs'),'utf8'),d);
 await new AsyncFunction('ego','taskSpace','process','console',source)(mockEgo(d),async()=>fixtureTask(d,page(which)),
 {exit:c=>{throw Object.assign(Error('fixture exit'),{exit:c});}},{log(){}});}
 catch(e){if(e.exit!==undefined)exit=e.exit;else error=e.message;}return{exit,error};}
(async()=>{try{
 const first=run('first');await paused;
 let pending=JSON.parse(fs.readFileSync(path.join(d,'state/pending_stops.json')));assert.equal(pending[market].trailPhase,'issued');
 const firstAttempt=pending[market].trailAttemptId;
 const second=await run('second');assert.equal(second.exit,2);assert.equal(patches,1);
 pending=JSON.parse(fs.readFileSync(path.join(d,'state/pending_stops.json')));
 assert.equal(pending[market].trailPhase,'issued');assert.notEqual(pending[market].trailAttemptId,firstAttempt);
 release();const firstResult=await first;assert.equal(firstResult.exit,2);
 pending=JSON.parse(fs.readFileSync(path.join(d,'state/pending_stops.json')));assert.equal(pending[market].trailPhase,'issued');
 const f=fixture(pending[market],{positionId:'B'});try{const retry=await f.execute();
  assert.equal(retry.pending[market].trailPhase,'issued');assert.equal(retry.patches.length,0);
 }finally{f.close();}
 console.log('PASS concurrent retry prevents an earlier actor from restoring prepared and clearing an unknown request');
 }finally{fs.rmSync(d,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
