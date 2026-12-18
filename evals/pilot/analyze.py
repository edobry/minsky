"""Offline analysis of the Dec 18 pilot. No model calls or network."""
import ast, csv, json, re
from collections import defaultdict
from datetime import datetime
from pathlib import Path

def read(p):
    return json.loads(Path(p).read_text())
def secs(s):
    return datetime.fromisoformat(s).timestamp()
def failures(d):
    text = (d/'verifier/test-stdout.txt').read_text()
    m = re.search(r'^Missing tests: (.+)$',text,re.M)
    failed = set(ast.literal_eval(m[1])) if m else set()
    count = int(re.search('Required tests: (.*)',text)[1])
    assert len(failed) == count-int(re.search('Required tests that passed: (.*)',text)[1]),d
    return count,failed

base = {}
for name in [Path('pilot/docker4.job').read_text().strip(), *Path('pilot/pairs.jobs').read_text().splitlines()]:
    if 'NodeBB' in name and 'compat' not in name:
        continue
    for trial in Path('jobs',name).glob('*/result.json'):
        t = read(trial)
        if t['agent_info']['name']=='nop':
            key = t['task_name'].split('/')[-1]
            pair = failures(trial.parent)
            if key in base: assert pair == base[key]
            base[key] = pair
assert len(base)==5
rows = list(csv.DictReader(open('pilot/all-attempts.csv')))
groups = defaultdict(list)
events = []
starts, ends = [], []
for row in rows:
    d = Path(row['trial'])
    key = row['task']
    n, initial = base[key]
    count, miss = failures(d)
    assert n==count
    row['fixed'] = len(initial-miss)
    row['regressed'] = len(miss-initial)
    row['initial'] = len(initial)
    row['short'] = key.split('-')[-2][:5]
    row['files'] = (d/'agent/model.patch').read_bytes().count(b'diff --git ')
    m = read(d/'agent/session.metrics')
    row['usd'] = m['usd']
    row['model'] = model = 'Haiku' if 'haiku' in row['model'] else 'Luna'
    row['pct'] = (100*m['usd']/785 if model=='Haiku' else
        ((m['input']-m['cache_read'])*2.5+m['cache_read']*0.25+m['output']*12.5)/1e6/28157.895*100)
    groups[row['phase'],model].append(row)
    groups['all',model].append(row)
    if row['phase']=='screen':
        t0,t1=[float((d/f'agent/session.t{i}').read_text()) for i in range(2)]
        events.extend([(t0,1,model),(t1,-1,model)])
        t = read(d/'result.json')
        starts.append(secs(t['verifier']['started_at']))
        ends.append(secs(t['verifier']['finished_at']))
    print(row['short'],row['phase'],model,row['arm'],row['passed']+'/'+row['tests'],row['fixed'],row['regressed'],row['files'],row['client_seconds'],row['verifier_seconds'],row['trial_seconds'],row['tokens'],round(m['usd'],6),m.get('status',''))
for p in Path('pilot').glob('probe*/result.metrics'):
    m = read(p)
    m['cached'] = m['cache_read']
    m['client_seconds'] = m['seconds']
    m['pct'] = m['usd']*25/28157.895*100
    groups['all','Luna'].append(m)
for g,rs in groups.items():
    def total(k):
        return round(sum(float(r[k]) for r in rs if k in r),7)
    print(*g,len(rs),{k:total(k) for k in 'solved passed tests initial fixed regressed client_seconds trial_seconds verifier_seconds tokens cached usd pct'.split()})
jobs = [read(p) for p in Path('jobs').glob('screen-*/result.json')]
if len(events)==16 and all(j['finished_at'] for j in jobs):
    first = min(secs(j['started_at']) for j in jobs)
    last = max(secs(j['finished_at']) for j in jobs)
    for name in ['Haiku','Luna','Both']:
        ev = sorted((t,i) for t,i,m in events if name in (m,'Both'))
        print(name,'peak',max(sum(i for _,i in ev[:n]) for n in range(1,len(ev)+1)),'client span',round(ev[-1][0]-ev[0][0],2))
    print('job',round(last-first,2),'grading span',round(max(ends)-min(starts),2),'tail after clients',round(last-max(events)[0],2))
    mem = defaultdict(float)
    for l in Path('pilot/screen.memory').read_text().splitlines():
        t,name,v=l.split()
        if first<=int(t)<=last:
            mem[t]+=float(v[:-3])*{'GiB':1024,'MiB':1,'KiB':1/1024}[v[-3:]]
    print('Peak sampled main MiB',round(max(mem.values()),1))
