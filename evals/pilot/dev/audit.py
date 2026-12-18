"""Summarize the last Docker development rerun from local trial records."""
from pathlib import Path
import csv,json,collections
from datetime import datetime
D=Path('pilot/dev')
job=Path('jobs')/(D/'latest.job').read_text().strip()
def load(p): return json.loads(p.read_text())
def lines(p): return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []
def ts(t): return datetime.fromisoformat(t).timestamp()
run=load(job/'result.json')
assert run['finished_at'] and run['stats']['n_completed_trials']==4 and not run['stats']['n_errored_trials']
# summary.ts writes to pilot/dev/local/ when jobs/ lacks archived trials; read whichever report holds this run.
reports=[p for p in (D/'local'/'summary.csv', D/'summary.csv') if p.exists()]
found=[(p,[r for r in csv.DictReader(p.open()) if Path(r['trial']).parent==job]) for p in reports]
report,rows=next(((p,r) for p,r in found if r),(reports[0] if reports else D/'summary.csv',[]))
print(f'report: {report}')
assert len(rows)==4 and len({(r['model'],r['arm']) for r in rows})==4
assert len(set(r['base'] for r in rows))==1
assert len(set(r['session'] for r in rows))==4
old=list(csv.DictReader(open('pilot/summary.csv')))
assert {r['base'] for r in old if r['phase']=='pilot'}=={r['base'] for r in rows}
starts=[];ends=[]; details=[]
for row in rows:
    d=Path(row['trial'])/'agent'
    logs=lines(d/'session.docker')
    assert not any('failure' in l for l in logs)
    assert logs[0]['via']=='baseline' and logs[0]['raw']==(D/'known.txt').read_text()
    assert logs[-1]['via']=='postflight'
    starts.append(float((d/'session.t0').read_text()))
    ends.append(float((d/'session.t1').read_text()))
    trace=lines(d/'session.jsonl')
    m=load(d/'session.metrics')
    assert m['effort_requested']=='high'
    if m['auth']=='claude.ai':
        assert m['status']=='success'
        rates=load(d/'session.limits')
        assert rates and all(r['isUsingOverage']==False for r in rates)
    else:
        assert m['confirmed_models']==[['gpt-6-luna','high']]
        rates=load(d/'session.limits')
        assert rates and all(not (r.get('credits') or {}).get('has_credits') for r in rates)
    calls=[l for l in logs if l['via']=='cli']
    checks=[l for l in calls if l['args']==['typecheck']]
    tests=[l for l in calls if l['args'][0]=='test']
    assert checks and tests and all(t['rc']==0 and '7 passed, 7 total' in t['raw'] for t in tests)
    check=next(e for e in load(D/'grader-types.json') if e['patch']==load(d.parent/'result.json')['agent_result']['metadata']['patch_sha256'])
    assert check['raw']==(D/'known.txt').read_text()
    hooks=[l for l in logs if l['via'].startswith('typecheck-on-')]
    events=lines(d/'session.events')
    assert bool(hooks)==(row['arm']=='minsky')
    if hooks: assert any(l['via']=='typecheck-on-stop.ts' for l in hooks)
    paths=[l for l in (d/'model.patch').read_text().splitlines() if l.startswith('diff --git ')]
    assert paths and all(l.startswith('diff --git a/src/') for l in paths)
    assert {l.split(' b/')[-1] for l in paths}==set(logs[-1]['files'])
    feedback=0
    messages={}
    for event in trace:
        if event['type']=='user' and 'Stop hook feedback:' in str(event['message']):feedback+=1
        if event['type']=='assistant':
            message=event['message']
            messages[message['id']]=(feedback,message['usage']['cache_read_input_tokens'])
    if messages: assert sum(v for _,v in messages.values())==m['cache_read']
    details.append(dict(compiler_with_grader_tests=check['rc'],stop_feedback=feedback,cache_reads_after_feedback=sum(v for n,v in messages.values() if n),
        edit_hook_invocations=sum(e.get('file')=='typecheck-on-edit.ts' for e in events),model=row['model'],arm=row['arm'],cli_checks=[l['rc'] for l in checks],public_tests=[l['rc'] for l in tests],
        hook_calls=dict(collections.Counter(l['via'] for l in hooks)),hook_error_reports=sum(l['rc']!=0 for l in hooks),
        stop_times=[l['seconds'] for l in hooks if l['via']=='typecheck-on-stop.ts'],
        events_failed=[l for l in events if 'hook_failure' in l],final_check=logs[-1]['rc'],mcp_tools=m['mcp_tools'],mcp_calls=int(row['mcp_calls']),
        files=logs[-1]['files'],graded=int(row['passed']),solved=int(row['solved']),hook_success=m['hooks'],tokens=m['tokens'],usd=m['usd'],seconds=m['seconds']))
assert max(starts)<min(ends)
summary=dict(job=str(job),wall=round(ts(run['finished_at'])-ts(run['started_at']),2),client_span=round(max(ends)-min(starts),2),
    after_last_client=round(ts(run['finished_at'])-max(ends),2),tokens=sum(t['tokens'] for t in details),usd=sum(t['usd'] for t in details),trials=details)
(D/'audit.json').write_text(json.dumps(summary,indent=2)+'\n')
print(json.dumps(summary))
