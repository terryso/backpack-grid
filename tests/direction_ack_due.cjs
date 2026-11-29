'use strict';
// The existing mailbox remains the transport. These fixtures exercise only
// local receipt hints and a mocked, optionally throttled uploader.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {refreshAckDue,shouldForceAck}=require('../scripts/direction_ack_due.cjs');
const ROOT=path.join(__dirname,'..'),key='fixture-3',id='receipt-1';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bg-direction-ack-'));
const put=(name,value)=>fs.writeFileSync(path.join(dir,name),typeof value==='string'?value:JSON.stringify(value));
const registry=(event)=>({schemaVersion:1,accountKey:key,directions:{},lastCloudEvent:event});
const check=(name,fn)=>{fn();console.log('PASS '+name);};
try{
  fs.mkdirSync(path.join(dir,'state'));fs.mkdirSync(path.join(dir,'scripts'));
  for(const file of ['direction_ack_due.cjs','grid_direction.cjs','contracts.cjs','state_schema.cjs'])
    fs.copyFileSync(path.join(ROOT,'scripts',file),path.join(dir,'scripts',file));
  put('config.json',{subaccountId:3});put('state/account_identity.json',{userId:'fixture',subaccountId:3,accountKey:key});
  put('state/direction_override.json',registry({id,status:'applied'}));
  const script=fs.readFileSync(path.join(ROOT,'scripts/run_round.sh'),'utf8');
  const match=script.match(/^upload_dashboard\(\) \{[\s\S]*?^\}/m);assert(match,'upload function not found');
  put('scripts/upload_dashboard.sh','#!/bin/bash\nprintf "%s\\n" "${DASH_SNAPSHOT_FORCE:-0}" >> state/upload_modes\n');
  const upload=()=>{
    const r=spawnSync('/bin/bash',['-c',match[0]+'\nupload_dashboard'],{cwd:dir,
      env:{...process.env,BG_ROOT:dir,DASH_SNAPSHOT_FORCE:'0'},encoding:'utf8',timeout:10000});
    assert.equal(r.status,0,r.stderr);return fs.readFileSync(path.join(dir,'state/upload_modes'),'utf8').trim().split('\n').at(-1);
  };
  check('pending applied receipt bypasses a local snapshot throttle',()=>{
    assert.deepEqual(refreshAckDue(dir,key,{pending:{id}}),{updated:true,due:true});
    assert.equal(shouldForceAck(dir),true);assert.equal(upload(),'1');
  });
  check('mailbox read failure retains the receipt retry',()=>{
    assert.deepEqual(refreshAckDue(dir,key,null),{updated:false,due:false});
    assert.deepEqual(refreshAckDue(dir,key,{pending:'malformed'}),{updated:false,due:false});
    assert.equal(shouldForceAck(dir),true);assert.equal(upload(),'1');
  });
  check('a failed mailbox acknowledgment retries until the pending event clears',()=>{
    assert.equal(refreshAckDue(dir,key,{pending:{id}}).due,true);assert.equal(upload(),'1');
    assert.equal(refreshAckDue(dir,key,{pending:null,lastAcknowledged:{id,status:'applied'}}).due,false);
    assert.equal(shouldForceAck(dir),false);assert.equal(upload(),'0');
  });
  check('deferred and superseded receipts do not force the wrong upload',()=>{
    put('state/direction_override.json',registry({id,status:'deferred'}));
    assert.equal(refreshAckDue(dir,key,{pending:{id}}).due,false);assert.equal(upload(),'0');
    put('state/direction_override.json',registry({id,status:'applied'}));
    assert.equal(refreshAckDue(dir,key,{pending:{id:'newer'}}).due,false);assert.equal(upload(),'0');
  });
  check('an erroneous expired receipt can be corrected without a pending event',()=>{
    const mailbox={pending:null,lastAcknowledged:{id,status:'expired'},advice:{snapshot:{id}}};
    assert.equal(refreshAckDue(dir,key,mailbox).due,true);assert.equal(upload(),'1');
    mailbox.lastAcknowledged.status='applied';assert.equal(refreshAckDue(dir,key,mailbox).due,false);assert.equal(upload(),'0');
  });
  check('a foreign or stale local hint cannot bypass throttling',()=>{
    refreshAckDue(dir,key,{pending:{id}});put('state/direction_override.json',registry({id:'different',status:'applied'}));
    assert.equal(shouldForceAck(dir),false);assert.equal(upload(),'0');
    put('state/direction_override.json',registry({id,status:'applied'}));
    put('state/direction_ack_due.json',{accountKey:'foreign',id,status:'applied'});
    assert.equal(shouldForceAck(dir),false);assert.equal(upload(),'0');
  });
}finally{fs.rmSync(dir,{recursive:true,force:true});}
