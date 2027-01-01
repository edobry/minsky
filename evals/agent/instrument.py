import sys, json, subprocess as sp, os
from pathlib import Path
os.environ['HOME']=str(Path.cwd().parent.parent/'minsky-home')
kind,log,*args=sys.argv[1:]
def emit(**kw):
 with open(log,'a') as f:print(json.dumps(kw),file=f)
exe=['/usr/bin/sandbox-exec','-f',str(Path(__file__).with_name('local.sb'))]
if kind=='hook':
 event,path=args
 if Path(path).name in ('typecheck-on-stop.ts','typecheck-on-edit.ts') and (Path.cwd()/'.bench').is_dir():
  os.environ['PATH']=str(Path(__file__).resolve().parent/'shim')+':'+os.environ['PATH']
  os.environ['BENCH_HOOK']=Path(path).name
  os.environ['CLAUDE_PROJECT_DIR']=str(Path.cwd())
 p=sp.run(exe+[path],stdout=sp.PIPE,stderr=sp.PIPE)
 sys.stdout.buffer.write(p.stdout)
 sys.stderr.buffer.write(p.stderr)
 if p.returncode:emit(hook_failure=Path(path).name,exit=p.returncode,stderr=p.stderr.decode(errors='replace')[:350])
 emit(event=event,file=Path(path).name,exit=p.returncode,out=p.stdout.decode(errors='replace')[:600])
 sys.exit(p.returncode)
p=sp.Popen(exe+args,stdout=sp.PIPE)
try:
 for line in p.stdout:
  try:
   obj=json.loads(line);r=obj.get('result',{})
   if isinstance(r,dict):
    if 'serverInfo' in r:emit(server=r['serverInfo'])
    if 'tools' in r:emit(tools=len(r['tools']),rules=any(x['name']=='rules_list' for x in r['tools']))
  except ValueError:
   # mt#1689: `minsky mcp start` greets in plain text on the JSON channel. Claude Code and Codex skip such a line;
   # agy drops the whole server, so its trials ask for JSON only.
   if kind=='mcp-json':continue
  sys.stdout.buffer.write(line);sys.stdout.buffer.flush()
finally:
 p.terminate()
