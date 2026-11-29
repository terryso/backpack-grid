'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const {directionTransaction,directionDecision,directionSnapshot}=require('../scripts/grid_direction.cjs');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'xmr-observe-'));fs.mkdirSync(path.join(root,'state'));
const cfg=JSON.parse(fs.readFileSync(path.join(__dirname,'../config.example.json')));
const src=fs.readFileSync(path.join(__dirname,'../cloudflare/direction_mailbox.js'),'utf8').replace('export class DirectionMailbox','class DirectionMailbox')+'\nglobalThis.Mailbox=DirectionMailbox';
const ctx={Date,crypto:webcrypto,Response,URL};vm.runInNewContext(src,ctx);
let state;const box=new ctx.Mailbox({storage:{get:async()=>state,put:async(_,v)=>{state=structuredClone(v)}},blockConcurrencyWhile:fn=>fn()});
const send=async chains=>box.fetch(new Request('https://example.test/snapshot',{method:'POST',body:JSON.stringify({asOf:new Date().toISOString(),chains})}));
(async()=>{try{
 const seven=Object.fromEntries(['BTC','ETH','SOL','BNB','SUI','HYPE','TRX'].map(k=>[k,'Short']));
 assert.equal((await send({...seven,OTHER:'Long'})).status,400);
 assert.equal((await send({...seven,XMR:'bad'})).status,400);
 const missing={...seven,XMR:'Short'};delete missing.BTC;assert.equal((await send(missing)).status,400);
 let res=await send({...seven,XMR:'偏空'});assert.equal(res.status,200);
 const event=(await res.json()).pending;assert.equal(event.chains.XMR.direction,'Short');
 assert.equal(directionTransaction(root,{op:'cloud',accountKey:'fixture',event}).status,'applied');
 assert.equal(directionSnapshot(root,'fixture').chainSnapshot.chains.XMR.direction,'Short');
 assert.equal(directionDecision(root,'fixture','BTC-PERP',cfg).direction,'Short');
 assert.equal(directionDecision(root,'fixture','XMR-PERP',cfg).reason,'observation-only');
 assert.equal(directionDecision(root,'fixture','XMR-PERP',{...cfg,xmrAutoGrid:true}).direction,'Short');
 const empty=fs.mkdtempSync(path.join(os.tmpdir(),'xmr-no-snapshot-'));fs.mkdirSync(path.join(empty,'state'));
 try{assert.equal(directionDecision(empty,'fixture','XMR-PERP',{...cfg,xmrAutoGrid:true}).reason,'missing-xmr-direction')}finally{fs.rmSync(empty,{recursive:true,force:true})}
 const mapped=structuredClone(cfg);mapped.ecosystems.btc.push('XMR');assert.equal(directionDecision(root,'fixture','XMR-PERP',mapped).reason,'observation-only');
 const malformed=structuredClone(event);malformed.id='bad';malformed.chains.XMR.direction='Long';
 assert.throws(()=>directionTransaction(root,{op:'cloud',accountKey:'fixture',event:malformed}));
 // Old seven-chain producer remains accepted and applied.
 await new Promise(r=>setTimeout(r,5));res=await send(seven);assert.equal(res.status,200);
 const legacy=(await res.json()).pending;assert.equal(directionTransaction(root,{op:'cloud',accountKey:'fixture',event:legacy}).status,'applied');
 assert.equal(directionDecision(root,'fixture','XMR-PERP',cfg).blocked,true);
 assert.equal(directionDecision(root,'fixture','XMR-PERP',{...cfg,xmrAutoGrid:true}).reason,'missing-xmr-direction');
 console.log('PASS seven/eight chain mailbox, local application, validation and XMR observation-only');
 }finally{fs.rmSync(root,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
