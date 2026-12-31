// A separate, server-only PostgreSQL DSN enables the advanced owner workflow.
// No user-controlled identifier is interpolated in SQL.
const functions=Object.freeze({
  nm_add_business:['p_secret','p'], nm_save_call:['p_secret','p_agent_id','c'],
  nm_dashboard:['p_key','p_days'],nm_set_handled:['p_key','p_call','p_handled'],
  zl_outcome:['p_key','p_call','p'],zl_rules:['p_secret','p_key','prior','config'],
  zl_worker:['p_secret','op','p'],zl_billing:['p_secret','p_key','op','p']
});
function params(fn,args){
  if(!Object.hasOwn(functions,fn))throw Error('unknown function');
  const keys=functions[fn];
  if(keys.some(k=>args[k]===undefined))throw Error('missing argument');
  return ['SELECT public.'+fn+'('+keys.map((_,i)=>'$'+(i+1)).join(',')+') AS value',
    keys.map(k=>typeof args[k]==='object'&&args[k]!==null?JSON.stringify(args[k]):args[k])];
}
function buildPoolConfig(dsn, env = process.env) {
  if (!dsn || typeof dsn !== "string") throw Error("database_not_configured");
  let u;
  try {
    u = new URL(dsn);
  } catch {
    throw Error("invalid database configuration");
  }
  if (
    !["postgres:", "postgresql:"].includes(u.protocol) ||
    u.search ||
    u.hash ||
    !u.hostname ||
    !u.username ||
    !u.pathname ||
    u.pathname === "/"
  ) {
    throw Error("invalid database configuration");
  }
  return {
    connectionString: u.toString(),
    max: 3,
    connectionTimeoutMillis: 5000,
    ssl: {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      ...(env.NM_CA_PEM ? { ca: env.NM_CA_PEM } : {}),
    },
  };
}
let pool;
async function rpc(fn, args) {
  if (!process.env.NM_DATABASE_URL) throw Error("database_not_configured");
  if (!pool) {
    const config = buildPoolConfig(process.env.NM_DATABASE_URL, process.env);
    const { Pool } = require("pg");
    pool = new Pool(config);
    pool.on("error", () => console.error("database_connection_failed"));
  }
  const result = await pool.query(...params(fn, args));
  return result.rows[0]?.value;
}
module.exports = { rpc, params, buildPoolConfig, functions };
