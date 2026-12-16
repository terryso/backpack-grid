#!/usr/bin/env python3
"""Serialize manual direction changes and cloud compare-and-apply on one lock."""
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import re
import sys
import tempfile
import uuid

root = pathlib.Path(os.environ['BG_ROOT'])
state = root / 'state'
file = state / 'direction_override.json'
request = json.load(sys.stdin)
key = request['accountKey']
valid = ('Long', 'Short', 'Neutral')
chains = ('BTC', 'ETH', 'SOL', 'BNB', 'SUI', 'HYPE', 'TRX')
mapping = {'偏多': 'Long', '偏空': 'Short', '中性': 'Neutral',
           '中性偏空': 'Short', '中性偏多': 'Long',
           'Long': 'Long', 'Short': 'Short', 'Neutral': 'Neutral'}

def utc_time(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z', value):
        raise ValueError('invalid snapshot time')
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))

with (state / 'direction_override.lock').open('a+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        raw = file.read_bytes()
        reg = json.loads(raw)
    except FileNotFoundError:
        raw, reg = None, None
    except (ValueError, UnicodeDecodeError):
        raw, reg = b'invalid', None
    version = hashlib.sha256(key.encode() + b'\0' + (raw if raw is not None else b'<missing>')).hexdigest()
    good = isinstance(reg, dict) and reg.get('schemaVersion') == 1 and reg.get('accountKey') == key and isinstance(reg.get('directions'), dict)
    if request['op'] in ('cloud', 'local', 'activate-chain') and raw is not None and not good:
        raise ValueError('direction state invalid or foreign')
    if not good:
        reg = {'schemaVersion': 1, 'accountKey': key, 'directions': {}}
    directions = reg['directions']
    if request['op'] == 'activate-chain':
        if 'chainAuthority' in reg and reg['chainAuthority'] is not True:
            raise ValueError('invalid chain authority')
        if reg.get('chainAuthority') is True:
            print(json.dumps({'status': 'active'})); sys.exit(0)
        reg['chainAuthority'] = True
        outcome = {'status': 'active'}
    elif request['op'] == 'manual':
        market, direction = request['market'], request['direction']
        if not isinstance(market, str) or not market or direction not in valid:
            raise ValueError('invalid direction or market')
        # Neutral clears a market override, preserving the existing CLI contract.
        if direction == 'Neutral': directions.pop(market, None)
        else: directions[market] = direction
        outcome = {'status': 'manual'}
    elif request['op'] == 'cloud' and isinstance(request.get('event'), dict) and request['event'].get('type') == 'chain_snapshot':
        event = request['event']
        if not isinstance(event.get('id'), str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,128}', event['id']):
            raise ValueError('invalid snapshot id')
        created = utc_time(event.get('at'))
        as_of = utc_time(event.get('asOf'))
        values = event.get('chains')
        if not isinstance(values, dict) or not set(chains).issubset(values) or set(values) - set(chains) - {'XMR'}:
            raise ValueError('invalid snapshot chains')
        for chain in (*chains, *(['XMR'] if 'XMR' in values else [])):
            entry = values[chain]
            if not isinstance(entry, dict) or set(entry) != {'judgment', 'direction'}:
                raise ValueError('invalid snapshot entry')
            judgment, direction = entry['judgment'], entry['direction']
            if not isinstance(judgment, str) or mapping.get(judgment) != direction or direction not in valid:
                raise ValueError('invalid snapshot judgment')
        previous = reg.get('lastCloudEvent')
        same_event = isinstance(previous, dict) and previous.get('id') == event['id']
        current_snapshot = reg.get('chainSnapshot')
        snapshot_matches = (isinstance(current_snapshot, dict) and current_snapshot.get('id') == event['id']
                            and current_snapshot.get('asOf') == event['asOf'] and current_snapshot.get('chains') == values)
        if same_event and (previous.get('status') == 'conflict' or (previous.get('status') == 'applied' and snapshot_matches)):
            if reg.get('chainAuthority') is True:
                print(json.dumps(previous)); sys.exit(0)
            outcome = previous  # upgrade an older receipt with the authority marker
        else:
            now = datetime.datetime.now(datetime.timezone.utc)
            age = (now - as_of).total_seconds()
            created_age = (now - created).total_seconds()
            if current_snapshot is not None and not isinstance(current_snapshot, dict):
                raise ValueError('invalid applied snapshot')
            current_as_of = utc_time(current_snapshot.get('asOf')) if current_snapshot else None
            # Future timestamps may become valid after clock correction. This
            # nonterminal receipt is not acknowledged by the mailbox and must retry.
            if age < -60 or created_age < -60:
                outcome = {'id': event['id'], 'status': 'deferred', 'reason': 'future-time'}
                if same_event and previous.get('status') == 'deferred' and reg.get('chainAuthority') is True:
                    print(json.dumps(outcome)); sys.exit(0)
            # 24h 对齐建格新鲜闸（grid_direction.cjs MAX_SNAPSHOT_AGE_MS）：推送延迟
            # 超过 2h 的事件不再被整份丢弃；新旧顺序仍由下方 asOf 单调性保护。
            elif age > 86400 or created_age > 86400:
                if same_event and previous.get('status') == 'expired' and reg.get('chainAuthority') is True:
                    print(json.dumps(previous)); sys.exit(0)
                outcome = {'id': event['id'], 'status': 'expired'}
            elif current_snapshot and current_snapshot.get('id') == event['id'] and current_as_of == as_of and current_snapshot.get('chains') == values:
                outcome = {'id': event['id'], 'status': 'applied'}
            elif current_as_of is not None and as_of <= current_as_of:
                outcome = {'id': event['id'], 'status': 'conflict'}
            else:
                # All seven directions are replaced atomically. Neutral is explicit.
                reg['chainSnapshot'] = {'id': event['id'], 'asOf': event['asOf'], 'chains': values}
                outcome = {'id': event['id'], 'status': 'applied'}
        # Once a chain event has been processed, losing the applied snapshot
        # must never resurrect a legacy global direction for new grids.
        reg['chainAuthority'] = True
        reg['lastCloudEvent'] = outcome
    elif request['op'] in ('cloud', 'local'):
        event = request['event']
        if not isinstance(event, dict) or not isinstance(event.get('id'), str) or not event['id'] or event.get('from') not in valid or event.get('to') not in valid or event['from'] == event['to'] or not isinstance(event.get('version'), str) or not isinstance(event.get('at'), str):
            raise ValueError('invalid event')
        try:
            created = datetime.datetime.fromisoformat(event['at'].replace('Z', '+00:00'))
            age = (datetime.datetime.now(datetime.timezone.utc) - created).total_seconds()
        except (ValueError, TypeError):
            raise ValueError('invalid event time')
        previous = reg.get('lastCloudEvent')
        if request['op'] == 'cloud' and isinstance(previous, dict) and previous.get('id') == event['id']:
            print(json.dumps(previous)); sys.exit(0)
        current = directions.get('*', 'Neutral')
        if not isinstance(current, str) or current not in valid:
            raise ValueError('invalid global direction')
        status = 'expired' if age < 0 or age > 7200 else 'conflict' if version != event['version'] or current != event['from'] else 'applied'
        if status == 'applied':
            if event['to'] == 'Neutral': directions.pop('*', None)
            else: directions['*'] = event['to']
        outcome = {'id': event['id'], 'status': status}
        if request['op'] == 'cloud':
            reg['lastCloudEvent'] = outcome
        elif status != 'applied':
            # A local rejection must not overwrite the cloud acknowledgment or
            # mutate the revision that another process is comparing.
            print(json.dumps(outcome)); sys.exit(0)
    else:
        raise ValueError('invalid operation')
    reg['revision'] = str(uuid.uuid4())
    if request['op'] == 'manual' and 'at' in request:
        manual_at = datetime.datetime.fromisoformat(request['at'].replace('Z', '+00:00'))
        if manual_at.tzinfo is None: raise ValueError('invalid manual time')
        reg['updatedAt'] = request['at']
    else:
        reg['updatedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    fd, tmp = tempfile.mkstemp(prefix='.direction-', dir=state)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(reg, out, ensure_ascii=False, indent=2)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, file)
        directory_fd = os.open(state, os.O_RDONLY)
        try: os.fsync(directory_fd)
        finally: os.close(directory_fd)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
    print(json.dumps(outcome))
