"""python3 evaluate.py: the figures of the second look (mt#6069); figures.py prints these and the rest.
Reads sample.json and the results."""
import json,os,subprocess,collections,math,itertools,statistics as st
H=os.path.dirname(os.path.dirname(os.path.abspath(__file__))); ROOT=os.path.abspath(H+"/../../../../.."); S=json.load(open(H+"/sample.json")); C=H+"/sizes.json"
sizes=json.load(open(C)) if os.path.exists(C) else {}
def size(r):
    k=r["merge"]
    if k not in sizes:
        o=subprocess.run(["git","diff","--numstat",k+"^1",k,"--",".",":(exclude)*_snapshot.json",":(exclude)*.lock"],cwd=ROOT,capture_output=True,text=True).stdout
        n=0
        for l in o.splitlines():
            a,d,_=l.split("\t",2); n+=(int(a) if a!="-" else 0)+(int(d) if d!="-" else 0)
        sizes[k]=n
    return sizes[k]
DOC=lambda f:f.endswith((".md",".mdc",".txt"))
rows=[]
for r in S["reused"]+S["new"]:
    p=f"{H}/results/reused/{r['reuse']}/{r['pr']}.json" if r["reuse"] else f"{H}/results/{r['pr']}-{r['run']}.json"
    if not os.path.exists(p): continue
    d=json.load(open(p)); b=[f for f in d["findings"] if f["severity"]=="BLOCKING"]
    rows.append(dict(r,size=size(r),b=len(b),code=sum(not DOC(f["file"]) for f in b)))
json.dump(sizes,open(C,"w"))
def wil(k,n):
    z=1.96;p=k/n;c=(p+z*z/2/n)/(1+z*z/n);h=z*math.sqrt(p*(1-p)/n+z*z/4/n/n)/(1+z*z/n);return f"{100*k/n:3.0f}% ({100*(c-h):.0f}-{100*(c+h):.0f})"
first=[r for r in rows if r["run"]==1]; M=["gpt-5","gpt-6.2-sol","gpt-6.1-terra","claude-sonnet-4-6","claude-opus-5-6"]
print("left after the merge: share of pull requests with a blocking finding in the second look (95% range)")
for m in M:
    g=[r for r in first if r["model"]==m]
    if g: print(f"{m:18} n={len(g):3} any {wil(sum(r['b']>0 for r in g),len(g))} code {wil(sum(r['code']>0 for r in g),len(g))} per PR {st.mean(r['b'] for r in g):.2f} median size {st.median(r['size'] for r in g):.0f}")
B=[(0,100),(100,300),(300,800),(800,10**9)]
print("\nby changed lines"); print(" "*18,*[f"{a}-{b if b<10**9 else ''}".rjust(16) for a,b in B])
for m in M: print(f"{m:18}",*[(lambda g:(f"{100*sum(r['b']>0 for r in g)/len(g):.0f}% of {len(g)}" if g else "-").rjust(16))([r for r in first if r["model"]==m and a<=r["size"]<b]) for a,b in B])
allf=[r for r in first]; w=[sum(a<=r["size"]<b for r in allf)/len(allf) for a,b in B]
print("\nsame mix of sizes for everybody")
for m in M:
    c=[[r["b"]>0 for r in first if r["model"]==m and a<=r["size"]<b] for a,b in B]
    if all(c): print(f"{m:18} {100*sum(x*sum(g)/len(g) for x,g in zip(w,c)):.0f}%")
print("\ngpt-5 by month",{k:wil(sum(x),len(x)) for k,x in sorted(((k,[r["b"]>0 for r in first if r["model"]=="gpt-5" and r["firstReview"]==k]) for k in {r["firstReview"] for r in first if r["model"]=="gpt-5"}))})
by=collections.defaultdict(list)
for r in rows: by[r["pr"]].append(r["b"]>0)
pairs=[(a,b) for v in by.values() if len(v)>1 for a,b in itertools.combinations(v,2)]
if pairs: print("\nrepeats: pull requests",sum(len(v)>1 for v in by.values()),"pairs",len(pairs),"same verdict",f"{100*sum(a==b for a,b in pairs)/len(pairs):.0f}%")
print("rows",len(rows))
