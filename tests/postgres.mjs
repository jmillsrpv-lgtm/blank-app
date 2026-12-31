import { checkFlow } from "./flow.mjs";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import {params} from "../lib/postgres.js";
import assert from "node:assert/strict";
import fs from "node:fs";
const db = new PGlite({ extensions: { pgcrypto } });
try {
  await db.exec(
    "create role anon;create role authenticated;create schema extensions;",
  );
  for (const n of [
    "nm_product",
    "zero_os",
    "automation",
    "worker",
    "billing",
    "delivery_hardening",
  ]) {
    let p = "supabase/migrations/" + n + ".sql";
    await db.exec(fs.readFileSync(p, "utf8"));
  }
  await db.exec("insert into nm_secrets values('server',nm_hash('server'));");
  await db.exec(fs.readFileSync("tests/owner.sql", "utf8"));
  await checkFlow(db);
  const rpc=async(name,args)=>(await db.query(...params(name,args))).rows[0].value;
  const key='test-private-owner';
  await db.exec("insert into nm_businesses(name,owner_email,retell_agent_id,access_key_sha256) values ('Shop','qa@example.invalid','agent_qa',nm_hash('test-private-owner'))");
  const args={p_secret:'server',p_agent_id:'agent_qa',c:{retell_call_id:'qa_call'}};
  assert.equal((await rpc('nm_save_call',args)).new,true);
  assert.equal((await rpc('nm_save_call',args)).new,false);
  const desk=await rpc('nm_dashboard',{p_days:30,p_key:key});
  assert.equal(desk.calls.length,1);
  assert.equal(await rpc('nm_dashboard',{p_days:30,p_key:'wrong'}),null);
  assert.equal(await rpc('nm_set_handled',{p_key:key,p_call:desk.calls[0].id,p_handled:true}),true);
  console.log("Postgres checks passed");
} catch (e) {
  console.log(e.message, e.where, e.position);
  process.exitCode = 1;
}
await db.close();
