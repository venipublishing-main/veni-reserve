"""Build a synthetic, source-shaped comparison on its own local Supabase project."""
from collections import Counter
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("performance",type=Path)
parser.add_argument("commercial",type=Path)
args=parser.parse_args()
manifest=json.loads(Path("docs/engineering/m6-24/adoption-manifest.json").read_text())
prepared=Path(".tmp/qualification-stack/supabase")
stack=Path(".tmp/adoption-stack")
dest=stack/"supabase/migrations"
dest.mkdir(parents=True,exist_ok=True)
original=(prepared/"config.toml").read_text()
assert 'project_id = "reserve_m624_ops"' in original
(stack/"supabase/config.toml").write_text(original.replace("reserve_m624_ops","reserve_m624_adoption").replace("5662","5672").replace("56631","56731"))
def pinned(repo,revision,file):
    return subprocess.check_output(["git","-C",str(repo),"show",revision+":"+file])
def digest(data):return hashlib.sha256(data.replace(b"\r\n",b"\n")).hexdigest()
def add(name,data,expected):
    assert digest(data)==expected,name
    (dest/name).write_bytes(data)
hosted={row["version"] for row in manifest["hosted"]}
for row in manifest["rehearsal"][:17]:
    f=prepared/"migrations"/row["file"]
    add(f.name,f.read_bytes(),row["sqlLFsha256"])
for row in manifest["performance"]:
    if row["hosted"] and not any(dest.glob(row["version"]+"_*")):
        add(Path(row["file"]).name,pinned(args.performance,manifest["sources"]["performance"]["commit"],row["file"]),row["sqlLFsha256"])
assert {p.name[:14] for p in dest.glob("*.sql")}==hosted-{"20261203085204"}|{"20260903070000"}
# The historical tenant provisioning transaction is outside the synthetic data boundary.
# Qualify the proposed forward order after completing the existing sibling ledger.
cli=["node","node_modules/supabase/dist/supabase.js"]
subprocess.run(cli+["start","--workdir",str(stack),"-x","realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor"],check=True,stdout=subprocess.DEVNULL)
db=["docker","exec","-i","supabase_db_reserve_m624_adoption","psql","-XqAt","-v","ON_ERROR_STOP=1","-U","postgres"]
def apply(name,data):
    res=subprocess.run(db,input=data,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
    if res.returncode:
        lines=res.stderr.decode(errors="replace").splitlines()
        msg=next((v for v in lines if "ERROR:" in v),"SQL failed")
        raise RuntimeError(name+" "+msg[:200])
    print("applied",name,flush=True)
def query(sql):
    return subprocess.check_output(db,input=sql.encode()).decode().strip()
if query("select to_regclass('reserve_internal.appointment_followups') is not null")=="t":
    raise SystemExit("Use a fresh disposable adoption project or reset only its source ledger before replay.")
query("insert into public.products(slug,title,platform) values ('synthetic-adoption-control','Synthetic adoption control','veni-publishing')")
tables=query("select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('public','auth','reserve','reserve_internal','performance','performance_internal','account','account_internal') order by 1").splitlines()
assert all(re.fullmatch(r"[a-z_0-9]+\.[a-z_0-9]+",t) for t in tables)
columns=dict(line.split("|",1) for line in query("select table_schema||'.'||table_name,string_agg(quote_ident(column_name),',' order by ordinal_position) from information_schema.columns group by 1").splitlines())
def fingerprint():
    rows=query(" union all ".join("select '"+t+"',md5(to_jsonb(r)::text) from (select "+columns[t]+" from "+t+") r" for t in tables))
    return Counter(rows.splitlines())
before=fingerprint()
guard=query("select md5(string_agg(pg_get_functiondef(p.oid),'' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('performance','performance_internal') or (n.nspname='public' and p.proname like 'arcana_%')")
for row in manifest["rehearsal"][17:]:
    f=prepared/"migrations"/row["file"]
    if row==manifest["rehearsal"][-1]:f=Path("integration/veni-publishing/supabase/migrations")/row["file"]
    data=f.read_bytes()
    assert digest(data)==row["sqlLFsha256"],f
    apply(f.name,data)
after_rows=fingerprint()
lost=before-after_rows
added=after_rows-before
print("Prior row differences",dict(Counter(row.split("|")[0] for row in lost.elements())),"added rows",dict(Counter(row.split("|")[0] for row in added.elements())),flush=True)
assert not lost,"Historical row changed in original columns"
after=query("select md5(string_agg(pg_get_functiondef(p.oid),'' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('performance','performance_internal') or (n.nspname='public' and p.proname like 'arcana_%')")
assert after==guard,"Sibling routine changed during Reserve replay"
print("Preserved",len(tables),"existing table contents and sibling routine definitions",flush=True)
for row in manifest["commercial"]:
    data=pinned(args.commercial,manifest["sources"]["commercial"]["commit"],row["file"])
    assert digest(data)==row["sqlLFsha256"]
    apply(row["file"],data)
print("Source-shaped SQL replay complete; hosted byte differences and reserved tenant require Website review.")
