"""python3 -I draw-findings.py: draws once, with seed 6069, the blocking findings whose truth is checked
(mt#6069). 50 from changes first reviewed by gpt-6.2-sol, 50 by gpt-6.1-terra, in turns, so that any
first part of the list is half and half. Writes findings-sample.json; refuses to draw twice."""
import json,os,random
H=os.path.dirname(os.path.dirname(os.path.abspath(__file__))); O=H+"/findings-sample.json"
if os.path.exists(O): raise SystemExit("already drawn")
S=json.load(open(H+"/sample.json")); pool={"gpt-6.2-sol":[],"gpt-6.1-terra":[]}
for r in S["reused"]+S["new"]:
    if r["run"]!=1 or r["model"] not in pool: continue
    p=f"{H}/results/reused/{r['reuse']}/{r['pr']}.json" if r["reuse"] else f"{H}/results/{r['pr']}-{r['run']}.json"
    if not os.path.exists(p): continue
    for i,f in enumerate(json.load(open(p))["findings"]):
        if f["severity"]=="BLOCKING": pool[r["model"]].append(dict(pr=r["pr"],merge=r["merge"],model=r["model"],index=i,file=f["file"],line=f.get("line"),lineEnd=f.get("lineEnd"),summary=f["summary"],details=f.get("details","")))
rnd=random.Random(6069); out=[]
for m in pool: pool[m].sort(key=lambda f:(f["pr"],f["index"])); rnd.shuffle(pool[m])
for a,b in zip(pool["gpt-6.2-sol"][:50],pool["gpt-6.1-terra"][:50]): out+=[a,b]
for n,f in enumerate(out,1): f["id"]=n
json.dump(dict(seed=6069,pool={m:len(v) for m,v in pool.items()},findings=out),open(O,"w"),indent=1)
print({m:len(v) for m,v in pool.items()},len(out),"drawn")
