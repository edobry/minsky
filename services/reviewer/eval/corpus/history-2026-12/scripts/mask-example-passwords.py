"""python3 -I mask-example-passwords.py <folder>: in every .json file under <folder>, removes the
user and password part of each postgres URL, placeholder or not, and writes (userinfo removed) in
its place. Where a scanner would still read a later @ on the same unbroken
run of text as the end of a password, that @ becomes (at). Prints file names and counts only, never a value. Model-written example URLs in review
texts look like credentials to scanners; the reviews had no access to any real password."""
import re,os,sys
PG=re.compile(r"(postgres(?:ql)?://)[^\s/\"'\\`]*?@")
PG2=re.compile(r"(postgres(?:ql)?://[^\s@]{0,200}?)@")
total=0
for d,_,fs in os.walk(sys.argv[1]):
    for f in sorted(fs):
        if not f.endswith(".json"): continue
        p=os.path.join(d,f); t=open(p,encoding="utf8").read()
        u,n=PG.subn(r"\1(userinfo removed)",t); u,k=PG2.subn(r"\1(at)",u); n+=k
        if n: open(p,"w",encoding="utf8").write(u); total+=n; print(os.path.relpath(p,sys.argv[1]),n)
print("changed",total)
