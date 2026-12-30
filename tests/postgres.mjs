import { checkFlow } from "./flow.mjs";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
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
  ]) {
    let p = "supabase/migrations/" + n + ".sql";
    await db.exec(fs.readFileSync(p, "utf8"));
  }
  await db.exec("insert into nm_secrets values('server',nm_hash('server'));");
  await db.exec(fs.readFileSync("tests/owner.sql", "utf8"));
  await checkFlow(db);
  console.log("Postgres checks passed");
} catch (e) {
  console.log(e.message, e.where, e.position);
  process.exitCode = 1;
}
await db.close();
