"""python3 -I evaluate-checks.py: every figure of the check of reported faults (mt#6069). Reads
findings-sample.json and checks/."""
import json,os,glob,math,collections,statistics as st
H=os.path.dirname(os.path.dirname(os.path.abspath(__file__))); F={f["id"]:f for f in json.load(open(H+"/findings-sample.json"))["findings"]}
def load(v): return {c["id"]:c for c in (json.load(open(p)) for p in glob.glob(f"{H}/checks/*-{v}.json"))}
full,claim=load("full"),load("claim"); V=["REAL-SERIOUS","REAL-MINOR","PRE-EXISTING","FALSE","UNDECIDED",None]
def wil(k,n):
    z=1.96;p=k/n;c=(p+z*z/2/n)/(1+z*z/n);h=z*math.sqrt(p*(1-p)/n+z*z/4/n/n)/(1+z*z/n);return f"{100*k/n:3.0f}% ({100*(c-h):.0f}-{100*(c+h):.0f})"
w=lambda u:(u["promptTokens"]-u.get("cachedTokens",0))+0.1*u.get("cachedTokens",0)+5*u["completionTokens"]
print("checks with the reporter's reasoning:",len(full),"with the claim alone:",len(claim))
for name,g in [("all",list(full.values()))]+[(m,[c for c in full.values() if F[c["id"]]["model"]==m]) for m in ("gpt-6.2-sol","gpt-6.1-terra")]:
    n=len(g); k=collections.Counter(c["verdict"] for c in g)
    print(f"{name:14} n={n:3} serious {wil(k['REAL-SERIOUS'],n)} minor {wil(k['REAL-MINOR'],n)} real {wil(k['REAL-SERIOUS']+k['REAL-MINOR'],n)} old {k['PRE-EXISTING']} false {k['FALSE']} undecided {k['UNDECIDED']} unread {k[None]}")
DOC=lambda f:f.endswith((".md",".mdc",".txt"))
for name,g in [("in code",[c for c in full.values() if not DOC(F[c["id"]]["file"])]),("in documents",[c for c in full.values() if DOC(F[c["id"]]["file"])])]:
    k=collections.Counter(c["verdict"] for c in g); print(f"{name:14} n={len(g):3}",dict(k))
print("\nkinds, serious | minor")
ks=collections.Counter((c["kind"],c["verdict"]) for c in full.values())
for kind in sorted({k for k,_ in ks},key=lambda k:-ks[(k,"REAL-SERIOUS")]): print(f"  {kind:24} {ks[(kind,'REAL-SERIOUS')]:3} | {ks[(kind,'REAL-MINOR')]:3}")
both=[(full[i]["verdict"],claim[i]["verdict"]) for i in claim if i in full]
print("\nsecond check with the claim alone:",len(both),"pairs, same verdict",sum(a==b for a,b in both),"same on serious or not",sum((a=="REAL-SERIOUS")==(b=="REAL-SERIOUS") for a,b in both),"same on real or not",sum((a or "").startswith("REAL")==(b or "").startswith("REAL") for a,b in both))
print("  full -> claim:",dict(collections.Counter(both)))
print("\nweight of a check, mean",round(st.mean(w(c["usage"]) for c in list(full.values())+list(claim.values()))),"seconds",round(st.mean(c["seconds"] for c in list(full.values())+list(claim.values()))))
