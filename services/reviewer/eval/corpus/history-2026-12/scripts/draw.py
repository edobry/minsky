"""Draws the sample of mt#6069 once, with a fixed seed. Input: merged pull requests from GitHub (pulls.tsv)
and the models that reviewed each one (models.txt, from review_timing). Output: sample.json, in random order."""
import json,os,random,sys,collections
here=os.path.dirname(os.path.dirname(os.path.abspath(__file__))); pulls,models=sys.argv[1:3]; out=os.path.join(here,"sample.json")
if os.path.exists(out): sys.exit("sample.json exists. A second draw would change the sample.")
rnd=random.Random(6069)
merged={}
for l in open(pulls):
    n,sha,at,author,title=l.rstrip("\n").split("\t",4); merged[int(n)]=dict(pr=int(n),merge=sha,mergedAt=at,author=author,title=title)
by=collections.defaultdict(list)
for l in open(models):
    n,m,month,c=l.split(); n=int(n)
    if n in merged and "+" not in m: by[m].append(dict(merged[n],model=m,firstReview=month,reviews=int(c)))
for v in by.values(): v.sort(key=lambda r:r["pr"])
have={"mt6020":set(int(f[:-5]) for f in os.listdir(os.path.join(here,"results/reused/mt6020")) if f.endswith(".json")),"move":set(int(f[:-5]) for f in os.listdir(os.path.join(here,"results/reused/move")) if f.endswith(".json"))}
def known(r):
    for k,s in have.items():
        if r["pr"] in s: return k
rows=[]
for m in ("gpt-6.2-sol","gpt-6.1-terra","claude-opus-5-6","claude-sonnet-4-6"):
    for r in by[m]: rows.append(dict(r,run=1,reuse=known(r)))
months=collections.defaultdict(list)
for r in by["gpt-5"]: months[r["firstReview"]].append(r)
total=sum(map(len,months.values()))
for k in sorted(months):
    for r in rnd.sample(months[k],round(300*len(months[k])/total)): rows.append(dict(r,run=1,reuse=None))
# Sonnet: only what December 22 already gave.
rows=[r for r in rows if r["model"]!="claude-sonnet-4-6" or r["reuse"]]
new=[r for r in rows if not r["reuse"]]; old=[r for r in rows if r["reuse"]]
for m in ("gpt-5","gpt-6.2-sol","gpt-6.1-terra","claude-opus-5-6","claude-sonnet-4-6"):
    for r in rnd.sample([r for r in rows if r["model"]==m],10):
        for run in (2,3,4): new.append(dict(r,run=run,reuse=None))
rnd.shuffle(new)
json.dump(dict(seed=6069,reused=old,new=new),open(out,"w"),indent=1)
c=lambda rs:dict(collections.Counter((r["model"],"repeat" if r["run"]>1 else "first") for r in rs))
print("new",len(new),c(new)); print("reused",len(old),c(old)); print("trial of 40:",c(new[:40]))
