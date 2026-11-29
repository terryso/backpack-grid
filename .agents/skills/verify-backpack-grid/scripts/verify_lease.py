"""Run the unmodified lease module with real local processes and synthetic state."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).resolve().parent
FILES = ('execution_lease.cjs', 'contracts.cjs', 'state_schema.cjs')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence', type=Path, help='new evidence directory')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('This real /bin/ps test requires macOS')
    node = shutil.which('node')
    if not node:
        parser.error('Node >= 26 with network permission enforcement is required')
    version = subprocess.check_output([node, '--version'], text=True).strip()
    if int(version.lstrip('v').split('.')[0]) < 26:
        parser.error('Node >= 26 with network permission enforcement is required')
    evidence = args.evidence.absolute()
    if evidence.exists():
        parser.error('evidence directory must not already exist')
    evidence.mkdir(parents=True)
    scratch = Path(tempfile.mkdtemp(prefix='bg-lease-test-', dir='/private/tmp')).resolve()
    result = {'synthetic': True, 'node': version, 'node_network_denied': False, 'real_ps': False,
              'os_network_sandbox': False, 'lease_modified': False, 'scratch_removed': False}
    try:
        for name in FILES:
            src = ROOT / 'scripts' / name
            if src.is_symlink():
                raise RuntimeError(f'Refusing symlink: {src}')
            shutil.copyfile(src, scratch / name)
        shutil.copyfile(HERE / 'lease_scenarios.cjs', scratch / 'lease_scenarios.cjs')
        result['source_sha256'] = {name: hashlib.sha256((scratch / name).read_bytes()).hexdigest() for name in FILES}
        state = scratch / 'fixture'
        state.mkdir()
        cmd = [node, '--permission', '--allow-child-process', f'--allow-fs-read={scratch}',
               f'--allow-fs-write={scratch}', str(scratch / 'lease_scenarios.cjs'), str(state)]
        env = {'PATH': '/usr/bin:/bin', 'HOME': str(scratch), 'TMPDIR': str(scratch)}
        run = subprocess.run(cmd, env=env, cwd=scratch, text=True, capture_output=True, timeout=25)
        (evidence / 'lease.log').write_text(run.stdout + run.stderr)
        result['exit'] = run.returncode
        markers = ('PASS Node network permission denied', 'PASS living holder permits one mock write',
                   'PASS mismatched start time blocks mock write while holder lives', 'PASS exited holder blocks mock write')
        missing = [marker for marker in markers if marker not in run.stdout.splitlines()]
        if run.returncode != 0 or missing:
            raise RuntimeError(f'lease scenarios failed or missing: {missing}; see lease.log')
        result.update(node_network_denied=True, real_ps=True, real_process=True)
        print('PASS: real execution lease holder, mismatch and exit; evidence:', evidence)
        return 0
    except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
        result['error'] = str(exc)
        print('FAIL:', exc, file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(scratch)
        result['scratch_removed'] = not scratch.exists()
        (evidence / 'result.json').write_text(json.dumps(result, indent=2) + '\n')


if __name__ == '__main__':
    sys.exit(main())
