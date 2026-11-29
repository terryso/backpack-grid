"""Run selected synthetic safety tests in a disposable, network-denied macOS sandbox."""
import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[4]
SUITES = {'risk': ('safety_acceptance.cjs', 'acceptance.cjs'), 'pending': ('pending_create_recovery.cjs',)}
REQUIRED = {
    'safety_acceptance': ('PASS N08_foreign_identity_blocks_all_mutations', 'PASS N07_public_market_failure_preserves_breaker_and_exits'),
    'acceptance': ('PASS healthy production decide creates positive control', 'PASS writer failure forbids new risk', 'PASS equity recovery never clears persisted latch', 'PASS retry after recovery commits earlier failed trip and blocks create'),
    'pending_create_recovery': ('PASS known-unsent intent clears without exchange writes even when no grid exists', 'PASS a prepared intent that becomes issued is preserved for manual review', 'PASS independent stop-loss proceeds while an unsent create is pending', 'PASS an unknown-create stop is never replayed against a replacement position'),
}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('evidence', type=Path, help='new evidence directory (must not exist)')
    p.add_argument('--scenario', choices=['risk', 'pending', 'all'], default='all')
    args = p.parse_args()
    if sys.platform != 'darwin' or not Path('/usr/bin/sandbox-exec').is_file():
        p.error('macOS sandbox-exec required; no unsafe fallback')
    node = shutil.which('node')
    if not node:
        p.error('node >= 22 required')
    version = subprocess.check_output([node, '--version'], text=True).strip()
    if int(version.lstrip('v').split('.')[0]) < 22:
        p.error('node >= 22 required')
    evidence = args.evidence.absolute()
    if evidence.exists():
        p.error('evidence directory must not already exist')
    evidence.mkdir(parents=True)
    chosen = list(SUITES) if args.scenario == 'all' else [args.scenario]
    scratch = Path(tempfile.mkdtemp(prefix='bg-verify-safety-', dir='/private/tmp')).resolve()
    (evidence / 'scratch-path.txt').write_text(str(scratch) + '\n')
    marker = evidence / 'write-probe.txt'
    marker.write_text('unchanged\n')
    profile = '(version 1) (allow default) (deny network*) (deny file-write*) (allow file-write* (subpath "' + str(scratch) + '") (literal "/dev/null"))'
    env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(scratch), 'TMPDIR': str(scratch),
           'PY_BIN': sys.executable, 'NODE_BIN': node, 'PYTHONDONTWRITEBYTECODE': '1'}
    results = {'synthetic': True, 'network_denied': False, 'outside_write_denied': False, 'suites': {}, 'node': version}
    try:
        checkout = scratch / 'checkout'
        checkout.mkdir()
        for name in ('scripts', 'tests'):
            source = ROOT / name
            if any(x.is_symlink() for x in source.rglob('*')):
                raise RuntimeError(f'{name} contains symlinks; refusing copy')
            shutil.copytree(source, checkout / name)
        shutil.copyfile(ROOT / 'config.example.json', checkout / 'config.example.json')
        shutil.copyfile(ROOT / 'config.example.json', checkout / 'config.json')
        (checkout / 'cloudflare').mkdir()
        shutil.copyfile(ROOT / 'cloudflare/dashboard.html', checkout / 'cloudflare/dashboard.html')
        shutil.copyfile(ROOT / 'cloudflare/likes.js', checkout / 'cloudflare/likes.js')
        (checkout / 'state').mkdir()
        # macOS refuses to execute /bin/ps under this network-denied profile.
        # Replace only this OS process-start lookup in the disposable copy;
        # lease identity logic still runs, but real PID/start-time validation is not covered.
        lease = checkout / 'scripts/execution_lease.cjs'
        source = lease.read_text()
        original = "function ownerStart(pid) { const r=spawnSync('/bin/ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',timeout:1000,env:{...process.env,LC_ALL:'C'}});return r.status===0?r.stdout.trim():null; }"
        if source.count(original) != 1:
            raise RuntimeError('ownerStart implementation changed; inspect before running')
        lease.write_text(source.replace(original, 'function ownerStart(pid) { return `fixture-start-${pid}`; }'))
        results['fixture_override'] = 'Synthetic process start for execution lease; real PID/start-time validation not covered'
        # A reachable listener distinguishes an enforced deny from a closed port.
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0)); listener.listen(1)
            probe = ('import errno,socket,sys\n'
                     's=socket.socket()\n'
                     'try: s.connect(("127.0.0.1",int(sys.argv[1])))\n'
                     'except OSError as e:\n'
                     ' print("NETWORK_ERRNO",e.errno); sys.exit(0 if e.errno in (errno.EPERM,errno.EACCES) else 3)\n'
                     'else: print("NETWORK_ALLOWED"); sys.exit(4)\n')
            cmd = ['/usr/bin/sandbox-exec', '-p', profile, sys.executable, '-c', probe, str(listener.getsockname()[1])]
            net = subprocess.run(cmd, env=env, cwd=checkout, capture_output=True, text=True, timeout=10)
        (evidence / 'network-probe.log').write_text(net.stdout + net.stderr)
        if net.returncode != 0:
            raise RuntimeError('Network deny probe failed; refusing test execution')
        results['network_denied'] = True
        probe = ('import errno,sys\n'
                 'try: open(sys.argv[1],"w").write("BAD")\n'
                 'except OSError as e:\n'
                 ' print("WRITE_ERRNO",e.errno); sys.exit(0 if e.errno in (errno.EPERM,errno.EACCES) else 3)\n'
                 'else: sys.exit(4)\n')
        disk = subprocess.run(['/usr/bin/sandbox-exec', '-p', profile, sys.executable, '-c', probe, str(marker)], env=env, cwd=checkout, capture_output=True, text=True, timeout=10)
        (evidence / 'write-probe.log').write_text(disk.stdout + disk.stderr)
        if disk.returncode != 0 or marker.read_text() != 'unchanged\n':
            raise RuntimeError('Outside-write deny probe failed; refusing test execution')
        results['outside_write_denied'] = True
        env['NODE_OPTIONS'] = '--require ' + str(checkout / 'tests/no_network.cjs')
        for name, suite in ((name, suite) for name in chosen for suite in SUITES[name]):
            start = time.monotonic()
            label = Path(suite).stem
            cmd = ['/usr/bin/sandbox-exec', '-p', profile, node, str(checkout / 'tests' / suite)]
            try:
                r = subprocess.run(cmd, env=env, cwd=checkout, capture_output=True, text=True, timeout=240)
                (evidence / f'{label}.log').write_text(r.stdout + r.stderr)
                results['suites'][label] = {'exit': r.returncode, 'seconds': round(time.monotonic() - start, 2)}
                if r.returncode != 0:
                    raise RuntimeError(f'{label} suite failed; see log')
                missing = [marker for marker in REQUIRED[label] if marker not in r.stdout.splitlines()]
                if missing:
                    results['suites'][label]['missing_assertions'] = missing
                    raise RuntimeError(f'{label} did not report all required assertions; see result.json')
            except subprocess.TimeoutExpired as exc:
                (evidence / f'{label}.log').write_bytes((exc.stdout or b'') + (exc.stderr or b'') + b'\nTIMED OUT\n')
                results['suites'][label] = {'timeout': True}
                raise RuntimeError(f'{label} suite timed out') from exc
        print('PASS: sandbox probes and ' + ', '.join(chosen) + ' suites; evidence:', evidence)
        return 0
    except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
        results['error'] = str(exc)
        print('FAIL:', exc, file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(scratch)
        results['scratch_removed'] = not scratch.exists()
        (evidence / 'result.json').write_text(json.dumps(results, indent=2) + '\n')


if __name__ == '__main__':
    sys.exit(main())
