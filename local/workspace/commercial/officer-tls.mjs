import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { URL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { rootCertificates } from "node:tls";
import { officerConnection } from "../../../operations/commercial/officer.mjs";

export async function namedOfficers(origin, connections) {
  const container = { "http://127.0.0.1:59421": "supabase_db_reserve_m32_local",
    "http://127.0.0.1:62921": "supabase_db_reserve_m629_local" }[origin];
  assert.ok(container, "Disposable project required");
  const exec = (user,args) => execFileSync("docker",["exec","-u",user,container,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  exec("postgres",["sh","-ec",`umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout /tmp/m630.key -out /tmp/m630.crt`]);
  const ca = exec("postgres",["cat","/tmp/m630.crt"]);
  for (const command of ["alter system set ssl_cert_file='/tmp/m630.crt'","alter system set ssl_key_file='/tmp/m630.key'","alter system set ssl='on'","select pg_reload_conf()"])
    exec("postgres",["psql","-XqAt","-v","ON_ERROR_STOP=1","-U","supabase_admin","-d","postgres","-c",command]);
  for (let n=0;n<20;n++){
    if(exec("postgres",["psql","-XqAt","-U","supabase_admin","-d","postgres","-c","show ssl"]).trim()==="on")break;
    await delay(100);
  }
  const sessions={};
  try {
    for(const [duty,dsn] of Object.entries(connections)) {
      const url=new URL(dsn);
      const config={...officerConnection({host:"localhost",port:Number(url.port),user:url.username,ca}),password:url.password};
      const client=new pg.Client(config);
      await client.connect();
      sessions[duty]=client;
      const {rows:[identity]}=await client.query(`select session_user as actor,
        (select ssl from pg_stat_ssl where pid=pg_backend_pid()) tls,
        has_table_privilege(session_user,'reserve_internal.workspace_reviewers','update') can_appoint,
        has_schema_privilege(session_user,'veni_entitlement','usage') commercial_sql,
        (select rolsuper or rolbypassrls or rolcreaterole from pg_roles where rolname=session_user) unrestricted`);
      assert.deepEqual(identity,{actor:url.username,tls:true,can_appoint:false,commercial_sql:false,unrestricted:false});
      await assert.rejects(client.query("select * from reserve_internal.workspace_events"),{code:"42501"});
      const wrongServer=new pg.Client({...config,ssl:{...config.ssl,ca:rootCertificates}});
      await assert.rejects(wrongServer.connect());
      await wrongServer.end();
    }
    return sessions;
  } catch(error) {
    await Promise.all(Object.values(sessions).map(c=>c.end()));
    throw error;
  }
}

