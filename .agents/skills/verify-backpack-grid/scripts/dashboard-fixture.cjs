'use strict';
// Local synthetic dashboard only. No exchange, cloud, browser session, or real state.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../../../..');
const evidence = process.argv[2] && path.resolve(process.argv[2]);
if (!evidence) { console.error('Usage: node dashboard-fixture.cjs EVIDENCE_DIR'); process.exit(2); }
if (fs.existsSync(evidence)) { console.error('Evidence directory must not already exist'); process.exit(2); }
fs.mkdirSync(evidence, { recursive: true });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-verify-'));
fs.writeFileSync(path.join(evidence, 'scratch-path.txt'), scratch + '\n');
function cleanup() { fs.rmSync(scratch, { recursive: true, force: true }); }
try {
  fs.mkdirSync(path.join(scratch, 'state'));
  fs.mkdirSync(path.join(scratch, 'cloudflare'));
  fs.copyFileSync(path.join(root, 'config.example.json'), path.join(scratch, 'config.json'));
  fs.copyFileSync(path.join(root, 'cloudflare/dashboard.html'), path.join(scratch, 'cloudflare/dashboard.html'));
  const identity = { userId: 'fixture', subaccountId: 3, accountKey: 'fixture-3' };
  const put = (file, obj) => fs.writeFileSync(path.join(scratch, 'state', file), JSON.stringify(obj));
  put('account_identity.json', identity);
  put('observed.json', { at: new Date().toISOString(), identity, gridRows: [], positions: [], ledger: [], margin: { totalEquity: '1000', availableEquity: '500', openPnl: '0' } });
  put('risk.json', { accountKey: identity.accountKey, peakEquity: 1000, paused: null });
  put('pending_stops.json', {});
  fs.writeFileSync(path.join(scratch, 'state/last_round_status'), 'ok\n');
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/dashboard_data.cjs'), '--preview'], {
    cwd: scratch, encoding: 'utf8', timeout: 15000,
    env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: scratch, BG_ROOT: scratch,
      NODE_OPTIONS: `--require ${JSON.stringify(path.join(root, 'tests/no_network.cjs'))}` }
  });
  fs.writeFileSync(path.join(evidence, 'generation.log'), `exit=${result.status}\n${result.stdout}${result.stderr}`);
  if (result.status !== 0) throw new Error('Dashboard generation failed; see generation.log');
  const snapshot = JSON.parse(fs.readFileSync(path.join(scratch, 'state/dashboard.json')));
  if (snapshot.dataValid !== true || snapshot.equity !== 1000 || snapshot.identityValid !== true) throw new Error('Synthetic snapshot did not reach expected ready state');
  for (const file of ['dashboard.json', 'dashboard_preview.html']) fs.copyFileSync(path.join(scratch, 'state', file), path.join(evidence, file));
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') { res.writeHead(405); return res.end('Read-only fixture'); }
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/dashboard_preview.html') { res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); return res.end(fs.readFileSync(path.join(evidence, 'dashboard_preview.html'))); }
    if (pathname === '/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({fixture:true, equity:snapshot.equity, dataValid:snapshot.dataValid})); }
    if (pathname === '/api/likes') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end('{"likes":0}'); }
    res.writeHead(404); res.end('Not found in fixture');
  });
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/`;
    fs.writeFileSync(path.join(evidence, 'ready.json'), JSON.stringify({url, pid:process.pid, fixture:true}));
    console.log(`READY ${url} evidence=${evidence}`);
  });
  const stop = () => server.close(() => { cleanup(); process.exit(0); });
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  server.on('error', (err) => { console.error(err); cleanup(); process.exit(1); });
} catch (error) { cleanup(); console.error(error); process.exit(1); }
