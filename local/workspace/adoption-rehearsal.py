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
parser.add_argument("--commercial-first", action="store_true", help="Rehearse adoption over populated synthetic commercial records on a separate local stack.")
args=parser.parse_args()
manifest=json.loads(Path("docs/engineering/m6-24/adoption-manifest.json").read_text())
prepared=Path(".tmp/qualification-stack/supabase")
project = "reserve_m624_commercial" if args.commercial_first else "reserve_m624_adoption"
ports = "5692" if args.commercial_first else "5672"
stack = Path(".tmp") / (project + "-stack" if args.commercial_first else "adoption-stack")
dest=stack/"supabase/migrations"
dest.mkdir(parents=True,exist_ok=True)
original=(prepared/"config.toml").read_text()
assert 'project_id = "reserve_m624_ops"' in original
(stack/"supabase/config.toml").write_text(original.replace("reserve_m624_ops",project).replace("5662",ports).replace("56631",ports[:3]+"31"))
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
db=["docker","exec","-i","supabase_db_"+project,"psql","-XqAt","-v","ON_ERROR_STOP=1","-U","postgres"]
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
# Validate the historical guard against the actual read-only hosted prefix.
# Its local ledger has a synthetic foundation. Retain every other predecessor
# check and the exact structural/role patch; never execute real tenant provisioning.
guard=manifest["reservedSetup"]
source=pinned(args.performance,guard["revision"],guard["file"])
assert digest(source)==guard["sqlLFsha256"]
lines=source.decode().splitlines()
checks=[line for line in lines if "from supabase_migrations.schema_migrations" in line]
assert len(checks)==1 and guard["verifiedHostedPredecessorSha256"] in checks[0] and guard["hostedPredecessorVersions"]==42
assert query("select count(*) from supabase_migrations.schema_migrations")=="43"
apply("pinned reserved-school structure",("begin;\n"+"\n".join(line for line in lines if line!=checks[0])+"\ncommit;").encode())
def install_commercial():
    for row in manifest["commercial"]:
        data=pinned(args.commercial,manifest["sources"]["commercial"]["commit"],row["file"])
        assert digest(data)==row["sqlLFsha256"]
        apply(row["file"],data)

if args.commercial_first:
    install_commercial()
    # A synthetic supplier, immutable revision, financial book, product and
    # capability exercise real commercial constraints before any Reserve writes.
    query("""begin;
        insert into veni_billing.supplier(legal_name,jurisdiction)
            values ('Synthetic adoption fixture','ZA');
        insert into veni_billing.supplier_revision(supplier_id,effective_from,registered_name,tax_status,verification)
            select id,'2026-01-01 UTC','Synthetic adoption fixture','unverified',gen_random_uuid()
            from veni_billing.supplier where legal_name='Synthetic adoption fixture';
        insert into veni_finance.book(supplier,currency,policy)
            select id,'ZAR','synthetic_accrual_v1' from veni_billing.supplier where legal_name='Synthetic adoption fixture';
        insert into veni_orders.product values ('reserve');
        insert into veni_orders.capability values ('reserve','workspace');
        commit;""")
catalog_file=Path("local/workspace/catalog-comparison.sql")
(Path(".tmp") / ("structural-commercial.json" if args.commercial_first else "structural-shaped.json")).write_text(query(catalog_file.read_text())+"\n")
query("insert into public.products(slug,title,platform) values ('synthetic-adoption-control','Synthetic adoption control','veni-publishing')")
tables=query("select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('public','auth','reserve','reserve_internal','performance','performance_internal','account','account_internal','veni_billing','veni_orders','veni_finance','veni_payment','veni_entitlement','veni_provider_test') order by 1").splitlines()
assert all(re.fullmatch(r"[a-z_0-9]+\.[a-z_0-9]+",t) for t in tables)
columns=dict(line.split("|",1) for line in query("select table_schema||'.'||table_name,string_agg(quote_ident(column_name),',' order by ordinal_position) from information_schema.columns group by 1").splitlines())
def fingerprint():
    rows=query(" union all ".join("select '"+t+"',md5(to_jsonb(r)::text) from (select "+columns[t]+" from "+t+") r" for t in tables))
    return Counter(rows.splitlines())
before=fingerprint()
guard=query("select md5(string_agg(pg_get_functiondef(p.oid),'' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('performance','performance_internal','veni_billing','veni_orders','veni_finance','veni_payment','veni_entitlement','veni_provider_test') or (n.nspname='public' and p.proname like 'arcana_%')")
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
after=query("select md5(string_agg(pg_get_functiondef(p.oid),'' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('performance','performance_internal','veni_billing','veni_orders','veni_finance','veni_payment','veni_entitlement','veni_provider_test') or (n.nspname='public' and p.proname like 'arcana_%')")
assert after==guard,"Sibling routine changed during Reserve replay"
print("Preserved",len(tables),"existing table contents and sibling routine definitions",flush=True)
if not args.commercial_first:
    install_commercial()
print("Source-shaped SQL replay complete; hosted byte differences and reserved tenant require Website review.")
