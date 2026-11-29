'use strict';
// Synthetic dashboard warning scenarios. Loopback GETs only; no exchange access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '../../../..');
const evidence = process.argv[2] && path.resolve(process.argv[2]);
if (!evidence || fs.existsSync(evidence)) { console.error('Provide a new evidence directory'); process.exit(2); }
fs.mkdirSync(evidence, {recursive:true});
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-warning-fixture-'));
fs.writeFileSync(path.join(evidence, 'scratch-path.txt'), scratch + '\n');
const cleanup = () => fs.rmSync(scratch, {recursive:true, force:true});
try {
  fs.mkdirSync(path.join(scratch, 'state'));
  fs.copyFileSync(path.join(root, 'config.example.json'), path.join(scratch, 'config.json'));
  const id = {userId:'fixture', subaccountId:3, accountKey:'fixture-3'};
  const at = new Date().toISOString();
  const put = (name, value) => fs.writeFileSync(path.join(scratch, 'state', name), JSON.stringify(value));
  put('account_identity.json', id);
  put('observed.json', {at,identity:id,gridRows:[],positions:[],ledger:[],margin:{totalEquity:'1000',availableEquity:'500',openPnl:'0'}});
  put('risk_write_status.json', {at,ok:true});
  fs.writeFileSync(path.join(scratch, 'state/last_round_status'), 'ok\n');
  const cases = {
    'risk-warning': {risk:{accountKey:id.accountKey,peakEquity:1000,paused:{reason:'synthetic-test',at}},pending:{}},
    'risk-recovered': {risk:{accountKey:id.accountKey,peakEquity:1000,paused:null},pending:{}},
    'create-warning': {risk:{accountKey:id.accountKey,peakEquity:1000,paused:null},pending:{'TEST-PERP':{kind:'create',phase:'issued',accountKey:id.accountKey}}},
    'create-recovered': {risk:{accountKey:id.accountKey,peakEquity:1000,paused:null},pending:{}},
    'stop-warning': {risk:{accountKey:id.accountKey,peakEquity:1000,paused:null},pending:{'TEST-PERP':{kind:'stop_review',accountKey:id.accountKey}}},
    'stop-recovered': {risk:{accountKey:id.accountKey,peakEquity:1000,paused:null},pending:{}}
  };
  const snapshots = {};
  for (const [name, input] of Object.entries(cases)) {
    put('risk.json', input.risk); put('pending_stops.json', input.pending);
    fs.writeFileSync(path.join(evidence, `${name}.input.json`), JSON.stringify(input,null,2));
    const run = spawnSync(process.execPath, [path.join(root, 'scripts/dashboard_data.cjs')], {
      cwd:scratch, encoding:'utf8', timeout:15000, env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:scratch,BG_ROOT:scratch,
      NODE_OPTIONS:`--require ${JSON.stringify(path.join(root,'tests/no_network.cjs'))}`}
    });
    fs.writeFileSync(path.join(evidence, `${name}.generation.log`), `exit=${run.status}\n${run.stdout}${run.stderr}`);
    if (run.status !== 0) throw Error(`Generation failed: ${name}`);
    const s = JSON.parse(fs.readFileSync(path.join(scratch,'state/dashboard.json')));
    assert.equal(s.dataValid,true); assert.equal(s.identityValid,true); assert.equal(s.pendingCorrupt,false);
    assert.equal(s.riskPaused, name === 'risk-warning');
    assert.deepEqual(s.pendingCreateUnknown, name === 'create-warning' ? ['TEST-PERP'] : []);
    assert.deepEqual(s.pendingStopReview, name === 'stop-warning' ? ['TEST-PERP'] : []);
    snapshots[name] = s;
    fs.writeFileSync(path.join(evidence, `${name}.snapshot.json`), JSON.stringify(s,null,2));
  }
  const html = fs.readFileSync(path.join(root,'cloudflare/dashboard.html'));
  const server = http.createServer((req,res) => {
    fs.appendFileSync(path.join(evidence,'requests.log'), `${req.method} ${req.url}\n`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','same-origin');
    if (req.method !== 'GET') { res.writeHead(405); return res.end('Read-only fixture'); }
    const url = new URL(req.url,'http://127.0.0.1');
    const page = url.pathname.match(/^\/case\/([a-z-]+)$/);
    if (page && Object.hasOwn(snapshots,page[1])) { res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}); return res.end(html); }
    if (url.pathname === '/api/snapshot') {
      let scenario; try { scenario = new URL(req.headers.referer).pathname.split('/').pop(); } catch {}
      if (!Object.hasOwn(snapshots,scenario)) {res.writeHead(400); return res.end('No fixture');}
      res.writeHead(200,{'Content-Type':'application/json'}); return res.end(JSON.stringify(snapshots[scenario]));
    }
    if (url.pathname === '/api/likes') {res.writeHead(200,{'Content-Type':'application/json'}); return res.end('{"likes":0}');}
    if (url.pathname === '/health') {res.writeHead(200,{'Content-Type':'application/json'}); return res.end(JSON.stringify({fixture:true,cases:Object.keys(cases)}));}
    res.writeHead(404); res.end('Not found');
  });
  server.listen(0,'127.0.0.1',() => {
    const url=`http://127.0.0.1:${server.address().port}`;
    const template=fs.readFileSync(path.join(__dirname,'dashboard-warnings-browser.js'),'utf8');
    const script=template.replace('__BASE__',JSON.stringify(url)).replace('__EVIDENCE__',JSON.stringify(evidence));
    fs.writeFileSync(path.join(evidence,'browser-check.js'),script);
    fs.writeFileSync(path.join(evidence,'ready.json'),JSON.stringify({url,pid:process.pid,fixture:true}));
    console.log(`READY ${url}`);
  });
  const stop=()=>server.close(()=>{cleanup();process.exit(0);});
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  server.on('error',e=>{cleanup();console.error(e);process.exit(1);});
} catch(e) {cleanup();console.error(e);process.exit(1);}
