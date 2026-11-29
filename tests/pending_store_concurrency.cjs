'use strict';
// Exercise the real interprocess lock and pending transaction using only files
// in temporary fixtures. No browser or exchange access is involved.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process'),{createHash}=require('node:crypto');
const {PY}=require('./env.cjs');
const {canClearPreparedStop,isUnboundGridReview,isPreparedGridReview,isUnsentDeadGridReview}=require('../scripts/pending_stop.cjs');
const ROOT=path.join(__dirname,'..'),accountKey='fixture-3',market='UNI-PERP';
const prepared={kind:'create',phase:'prepared',accountKey,intentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  planId:'fixture-plan',runId:'fixture-run',at:new Date().toISOString(),reason:'not yet sent'};
const hash=raw=>createHash('sha256').update(raw).digest('hex');

function transaction(dir,request){
  return new Promise((resolve,reject)=>{
    const child=spawn(PY,[path.join(ROOT,'scripts/with_lock.py'),'--name','pending','--wait','5',
      process.execPath,path.join(ROOT,'scripts/pending_store.cjs')],{env:{...process.env,BG_ROOT:dir},stdio:['pipe','pipe','pipe']});
    let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
    child.on('error',reject);child.on('close',status=>{
      try{resolve({status,result:JSON.parse(out),err});}catch(e){reject(Error('bad transaction response: '+err));}
    });child.stdin.end(JSON.stringify(request));
  });
}

(async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bg-pending-concurrency-'));
  try{
    fs.mkdirSync(path.join(dir,'state'));
    const file=path.join(dir,'state/pending_stops.json');
    for(let i=0;i<12;i++){
      const raw=JSON.stringify({[market]:prepared});fs.writeFileSync(file,raw);
      const expected={intentId:prepared.intentId,planId:prepared.planId,runId:prepared.runId};
      const [clear,issue]=await Promise.all([
        transaction(dir,{op:'save',version:hash(raw),pending:{},accountKey}),
        transaction(dir,{op:'issue',market,expected,accountKey}),
      ]);
      assert.equal(Number(clear.result.ok)+Number(issue.result.ok),1);
      const ledger=JSON.parse(fs.readFileSync(file));
      if(issue.result.ok){assert.equal(clear.result.code,'PENDING_CONFLICT');assert.equal(ledger[market].phase,'issued');}
      else{assert.equal(issue.result.code,'PENDING_CONFLICT');assert.deepEqual(ledger,{});}
    }
    console.log('PASS competing cleanup and issue have exactly one winner without losing an issued intent');

    for(let i=0;i<12;i++){
      const ordinary={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        phase:'prepared',accountKey,at:new Date().toISOString(),reason:'SL: fixture'};
      const raw=JSON.stringify({[market]:ordinary});fs.writeFileSync(file,raw);
      const issued={...ordinary,phase:'issued',stopAttemptId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
      const [clear,send]=await Promise.all([
        transaction(dir,{op:'save',version:hash(raw),pending:{},accountKey,durable:true}),
        transaction(dir,{op:'save',version:hash(raw),pending:{[market]:issued},accountKey,durable:true}),
      ]);
      assert.equal(Number(clear.result.ok)+Number(send.result.ok),1);
      const ledger=JSON.parse(fs.readFileSync(file));
      if(send.result.ok){assert.equal(clear.result.code,'PENDING_CONFLICT');assert.equal(ledger[market].phase,'issued');}
      else{assert.equal(send.result.code,'PENDING_CONFLICT');assert.deepEqual(ledger,{});}
    }
    console.log('PASS ordinary-stop cleanup and dispatch state cannot overwrite each other');

    const oldUnbound={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      phase:'prepared',accountKey,at:new Date().toISOString(),reason:'SL: unbound grid risk'};
    const marked={...oldUnbound,requiresManual:true,manualReason:'unbound-grid-risk'};
    assert.equal(canClearPreparedStop(oldUnbound),false);assert.equal(canClearPreparedStop(marked),false);
    assert.equal(isUnboundGridReview(marked),true);
    fs.writeFileSync(file,JSON.stringify({[market]:marked}));
    const staleClear=await transaction(dir,{op:'save',version:hash(JSON.stringify({[market]:oldUnbound})),pending:{},accountKey,durable:true});
    assert.equal(staleClear.result.code,'PENDING_CONFLICT');assert.deepEqual(JSON.parse(fs.readFileSync(file))[market],marked);
    console.log('PASS stale cleanup cannot erase an unbound-grid manual-review marker');

    for(let i=0;i<12;i++){
      fs.writeFileSync(file,JSON.stringify({[market]:prepared}));
      const record={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        phase:'prepared',accountKey,at:new Date().toISOString(),reason:'SL: unbound grid risk',
        requiresManual:true,manualReason:'unbound-grid-risk',priorStop:prepared};
      const expected={intentId:prepared.intentId,planId:prepared.planId,runId:prepared.runId};
      const [mark,issue]=await Promise.all([
        transaction(dir,{op:'mark-grid-review',market,accountKey,expectedPriorHash:hash(JSON.stringify(prepared)),record}),
        transaction(dir,{op:'issue',market,expected,accountKey}),
      ]);
      assert.equal(Number(mark.result.ok)+Number(issue.result.ok),1);
      const saved=JSON.parse(fs.readFileSync(file))[market];
      if(mark.result.ok){assert.equal(issue.result.code,'PENDING_CONFLICT');assert(isUnboundGridReview(saved));assert.deepEqual(saved.priorStop,prepared);}
      else{assert.equal(mark.result.code,'PENDING_CONFLICT');assert.equal(saved.phase,'issued');}
    }
    console.log('PASS planning marker and create dispatch cannot overwrite each other');

    for(let i=0;i<12;i++){
      fs.writeFileSync(file,'{}');
      const record={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        phase:'prepared',accountKey,at:new Date().toISOString(),reason:'SL: unbound grid risk',
        requiresManual:true,manualReason:'unbound-grid-risk'};
      const unrelated={...prepared,intentId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc'};
      const [mark,other]=await Promise.all([
        transaction(dir,{op:'mark-grid-review',market,accountKey,expectedPriorHash:hash('null'),record}),
        transaction(dir,{op:'save',version:hash('{}'),pending:{'BTC-PERP':unrelated},accountKey,durable:true}),
      ]);
      assert.equal(mark.result.ok,true);
      const saved=JSON.parse(fs.readFileSync(file));assert(isUnboundGridReview(saved[market]));
      if(other.result.ok)assert.deepEqual(saved['BTC-PERP'],unrelated);
      else assert.equal(other.result.code,'PENDING_CONFLICT');
    }
    const issued={...prepared,phase:'issued'};fs.writeFileSync(file,JSON.stringify({[market]:issued}));
    const replacement={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      phase:'prepared',accountKey,at:new Date().toISOString(),reason:'SL: unbound grid risk',
      requiresManual:true,manualReason:'unbound-grid-risk',priorStop:issued};
    const refuse=await transaction(dir,{op:'mark-grid-review',market,accountKey,expectedPriorHash:hash(JSON.stringify(issued)),record:replacement});
    assert.equal(refuse.result.code,'PENDING_CONFLICT');assert.deepEqual(JSON.parse(fs.readFileSync(file))[market],issued);
    console.log('PASS planning marker preserves unrelated and previously issued intents');

    fs.writeFileSync(file,'{}');
    const deadGrid={kind:'ordinary_stop',stopProtocol:1,stopIntentId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      phase:'prepared',accountKey,at:new Date().toISOString(),reason:'DEAD_GRID: no fills',requiresManual:true,
      manualReason:'dead-grid-review',positionRef:'a'.repeat(64)};
    const markedDead=await transaction(dir,{op:'mark-grid-review',market,accountKey,expectedPriorHash:hash('null'),record:deadGrid});
    assert.equal(markedDead.result.ok,true);assert(isUnsentDeadGridReview(JSON.parse(fs.readFileSync(file))[market]));
    assert.equal(canClearPreparedStop(deadGrid),false);
    console.log('PASS planning marker retains a bound dead-grid advisory');

    fs.writeFileSync(file,'{}');
    const boundGrid={...deadGrid,reason:'SL: grid loss',manualReason:'grid-risk-review'};
    const markedBound=await transaction(dir,{op:'mark-grid-review',market,accountKey,expectedPriorHash:hash('null'),record:boundGrid});
    assert.equal(markedBound.result.ok,true);assert(isPreparedGridReview(JSON.parse(fs.readFileSync(file))[market]));
    assert.equal(canClearPreparedStop(boundGrid),false);
    console.log('PASS planning marker retains a bound grid-risk intent');

    const guarded=await transaction(dir,{op:'guard-grid-review',accountKey});
    assert.equal(guarded.result.ok,true);const flag=path.join(dir,'state/pending_corrupt.json');
    const flagBytes=fs.readFileSync(flag,'utf8');assert.match(flagBytes,/grid review persistence failed/);
    const guardAgain=await transaction(dir,{op:'guard-grid-review',accountKey});assert.equal(guardAgain.result.ok,true);
    assert.equal(fs.readFileSync(flag,'utf8'),flagBytes);fs.unlinkSync(flag);
    console.log('PASS fallback guard is durable and never overwrites earlier evidence');

    const raw='{}';fs.writeFileSync(file,raw);
    const makeEntry=reason=>({accountKey,reason,at:new Date().toISOString()});
    const [a,b]=await Promise.all([
      transaction(dir,{op:'save',version:hash(raw),pending:{'A-PERP':makeEntry('A')},accountKey}),
      transaction(dir,{op:'save',version:hash(raw),pending:{'B-PERP':makeEntry('B')},accountKey}),
    ]);
    assert.equal(Number(a.result.ok)+Number(b.result.ok),1);
    assert.equal((a.result.ok?b:a).result.code,'PENDING_CONFLICT');
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(file))).length,1);
    console.log('PASS concurrent stale ledger writers cannot overwrite each other');

    fs.writeFileSync(file,'{bad json');const corruptVersion=hash('{bad json');
    fs.writeFileSync(file,JSON.stringify({[market]:prepared}));
    const stale=await transaction(dir,{op:'quarantine',version:corruptVersion});
    assert.equal(stale.result.code,'PENDING_CONFLICT');
    assert.equal(JSON.parse(fs.readFileSync(file))[market].phase,'prepared');
    assert(!fs.existsSync(path.join(dir,'state/pending_corrupt.json')));
    console.log('PASS a stale corrupt read cannot quarantine a newer valid ledger');

    fs.writeFileSync(file,'{bad json');
    fs.mkdirSync(path.join(dir,'state/pending_corrupt.json.tmp'));
    const flagFailure=await transaction(dir,{op:'quarantine',version:hash('{bad json')});
    assert.equal(flagFailure.result.ok,false);assert.equal(fs.readFileSync(file,'utf8'),'{bad json');
    console.log('PASS corrupt ledger remains in place if its persistent block cannot be written');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
