"""python3 -I figures.py: every figure of the record. Runs evaluate.py and evaluate-checks.py, then
prints the serious real faults left per merged pull request: findings per pull request times the share
of checked findings that were serious, with the low and high end of that share's 95% range."""
import math,os,runpy,statistics as st
S=os.path.dirname(os.path.abspath(__file__))
look=runpy.run_path(os.path.join(S,"evaluate.py")); print()
checks=runpy.run_path(os.path.join(S,"evaluate-checks.py"))
def span(k,n):
    z=1.96;p=k/n;c=(p+z*z/2/n)/(1+z*z/n);h=z*math.sqrt(p*(1-p)/n+z*z/4/n/n)/(1+z*z/n);return p,c-h,c+h
print("\nserious real faults left per merged pull request (range of the serious share alone)")
for m in ("gpt-6.2-sol","gpt-6.1-terra"):
    per=st.mean(r["b"] for r in look["first"] if r["model"]==m)
    g=[c for i,c in checks["full"].items() if checks["F"][i]["model"]==m]
    p,lo,hi=span(sum(c["verdict"]=="REAL-SERIOUS" for c in g),len(g))
    print(f"{m:14} {per*p:.2f} ({per*lo:.2f}-{per*hi:.2f}) = {per:.3f} per PR x {100*p:.0f}% ({100*lo:.0f}-{100*hi:.0f}) of {len(g)}")
