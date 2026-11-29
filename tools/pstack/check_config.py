"""Check local Codex pstack pins and detect changes to their skill instructions.

This is a static check. It cannot prove model availability, agent compliance,
actual runtime settings, or that the instructions have not changed semantically.
"""
import argparse
import re
import sys
from pathlib import Path

ROLES = {
    'feature, refactoring': False, 'bug-fix': False, 'perf-issue': False,
    'hillclimb': False, 'judgment and prose': False, 'arena runners': True,
    'arena cross-judge pool': True, 'swarm workers': False,
    'interrogate reviewers': True,
}
EFFORTS = {'low', 'medium', 'high', 'xhigh'}
ALIASES = {'auto', 'inherit-parent'}
MODEL = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._/-]*$')
SKILL_MARKERS = {
    'poteto-mode': ('**Codex pinned effort.**', '# codex-effort: pinned',
                    'reasoning_effort', 'fork_turns: "none"',
                    'do not adjust', 'do not spawn that seat'),
    'setup-pstack': ('# codex-effort: pinned', '# effort:', 'separate tool parameters'),
    'arena': ('Codex pinned-effort convention',),
    'swarm': ('Codex pinned-effort convention',),
    'interrogate': ('Codex pinned-effort convention',),
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path.home() / '.agents/pstack-models.md')
    parser.add_argument('--skills-dir', type=Path, default=Path(__file__).resolve().parents[2] / '.agents/skills')
    args = parser.parse_args()
    errors = []
    try:
        lines = args.config.read_text(encoding='utf-8').splitlines()
    except (OSError, UnicodeError) as exc:
        print(f'ERROR: Cannot read configuration: {exc}', file=sys.stderr)
        return 1

    for required in ('# defaults: 3', '# codex-effort: pinned'):
        if lines.count(required) != 1:
            errors.append(f'Expected exactly one {required!r}.')
    budgets = [line for line in lines if line.startswith('# budget:')]
    if len(budgets) != 1 or budgets[0] not in {
        '# budget: large (xhigh)', '# budget: medium (high)', '# budget: small (medium)'
    }:
        errors.append('Expected one valid budget line (large, medium, or small).')

    found = {}
    for i, line in enumerate(lines):
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        if ': ' not in line:
            errors.append(f'Line {i + 1}: invalid role line.')
            continue
        role, value = line.split(': ', 1)
        if role not in ROLES:
            errors.append(f'Line {i + 1}: unknown role {role!r}.')
            continue
        if role in found:
            errors.append(f'Line {i + 1}: duplicate role {role!r}.')
            continue
        found[role] = True
        models = [v.strip() for v in value.split(',')]
        if not ROLES[role] and len(models) != 1:
            errors.append(f'{role}: expected exactly one model.')
        previous = lines[i - 1] if i else ''
        if not previous.startswith('# effort: '):
            errors.append(f'{role}: missing immediately preceding effort line.')
            continue
        efforts = [v.strip() for v in previous[len('# effort: '):].split(',')]
        if len(models) != len(efforts):
            errors.append(f'{role}: model and effort counts differ.')
            continue
        for model, effort in zip(models, efforts):
            if model in ALIASES or not MODEL.fullmatch(model):
                errors.append(f'{role}: invalid pinned model {model!r}; explicit model required.')
            if effort not in EFFORTS:
                errors.append(f'{role}: invalid effort {effort!r}.')
        print(f'{role}: ' + ', '.join(f'{m} / {e}' for m, e in zip(models, efforts)))
    for role in ROLES.keys() - found.keys():
        errors.append(f'Missing role: {role}.')

    for skill, markers in SKILL_MARKERS.items():
        path = args.skills_dir / skill / 'SKILL.md'
        try:
            contents = path.read_text(encoding='utf-8').lower()
        except (OSError, UnicodeError) as exc:
            errors.append(f'Cannot read {path}: {exc}')
            continue
        for marker in markers:
            if marker.lower() not in contents:
                errors.append(f'{skill}: missing instruction marker {marker!r}.')

    if errors:
        for error in errors:
            print(f'ERROR: {error}', file=sys.stderr)
        return 1
    print('PASS: Configuration structure and expected instruction markers are present.')
    print('LIMIT: Static check only; model availability, instruction compliance, and actual runtime model/effort are not verified.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
