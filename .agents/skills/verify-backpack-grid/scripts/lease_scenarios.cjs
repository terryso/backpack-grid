'use strict';
// Runs only inside the disposable checkout prepared by verify_lease.py.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { ownerStart, verifyLease } = require('./execution_lease.cjs');
const { hash } = require('./contracts.cjs');

async function main() {
  const stateRoot = process.argv[2];
  if (!stateRoot || !path.isAbsolute(stateRoot)) throw Error('isolated absolute state directory required');
  // Node permissions must reject network even when the test accidentally tries it.
  const denial = await new Promise(resolve => {
    const s = net.connect({host:'127.0.0.1', port:9});
    s.once('connect', () => { s.destroy(); resolve('CONNECTED'); });
    s.once('error', e => resolve(e.code));
  });
  assert.equal(denial, 'ERR_ACCESS_DENIED', 'Node network permission must be denied');
  console.log('PASS Node network permission denied');
  fs.mkdirSync(path.join(stateRoot, 'state'), {recursive:true});
  const put = (name, data) => fs.writeFileSync(path.join(stateRoot, name), JSON.stringify(data));
  const identity = {userId:'fixture', subaccountId:3, accountKey:'fixture-3'};
  const config = {synthetic:true};
  const meta = {runId:'fixture-run', planId:'fixture-plan', identity,
    at:new Date().toISOString(), configHash:hash(config), actionsHash:'synthetic-actions'};
  put('config.json', config);
  put('state/actions_meta.json', meta);
  fs.writeFileSync(path.join(stateRoot, 'state/last_round_status'), 'running');
  const holder = spawn('/bin/sleep', ['60'], {stdio:'ignore'});
  try {
    await once(holder, 'spawn');
    const start = ownerStart(holder.pid);
    assert.ok(start, 'real /bin/ps must return the living holder start time');
    const ctx = {runId:meta.runId, identity, ownerPid:holder.pid, ownerStart:start};
    const mockWrites = [];
    const fakeExchange = () => mockWrites.push('synthetic-write');
    const attempt = () => { verifyLease(stateRoot, meta, identity); fakeExchange(); };
    put('state/run_context.json', ctx);
    attempt();
    assert.equal(mockWrites.length, 1);
    console.log('PASS living holder permits one mock write');
    put('state/run_context.json', {...ctx, ownerStart:'deliberately-mismatched-start'});
    assert.throws(attempt, /EXECUTION_LEASE_REVOKED/);
    assert.equal(mockWrites.length, 1);
    console.log('PASS mismatched start time blocks mock write while holder lives');
    put('state/run_context.json', ctx);
    const exited = once(holder, 'exit');
    holder.kill('SIGTERM');
    await exited;
    assert.equal(ownerStart(holder.pid), null, 'holder must actually be gone');
    assert.throws(attempt, /EXECUTION_LEASE_REVOKED/);
    assert.equal(mockWrites.length, 1);
    console.log('PASS exited holder blocks mock write');
    console.log(JSON.stringify({synthetic:true, realPs:true, realProcess:true, mockWrites:mockWrites.length, networkPermissionDenied:true}));
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      const exited = once(holder, 'exit'); holder.kill('SIGTERM'); await exited;
    }
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
