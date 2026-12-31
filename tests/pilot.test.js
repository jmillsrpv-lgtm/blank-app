const test=require('node:test'), assert=require('node:assert/strict'), crypto=require('node:crypto');
const db=require('../lib/store'), client=require('../lib/storage-client');
const dashboard=require('../api/callbacks'),signup=require('../api/signup'),hook=require('../api/pilot-hook'),admin=require('../api/operator');
const records=new Map();
client.put=async(path,value,opts)=>{
  assert.equal(opts.access,'private');
  if(records.has(path)&&!opts.allowOverwrite)throw Error('conflict');
  records.set(path,value);
};
client.get=async(path,opts)=>{
  assert.equal(opts.access,'private');assert.equal(opts.useCache,false);
  return records.has(path)?{blob:{etag:'1'},statusCode:200,stream:records.get(path)}:null;
};
client.list=async({prefix})=>({blobs:[...records.keys()].filter(x=>x.startsWith(prefix)).map(pathname=>({pathname}))});
async function run(fn,key='',body,raw='',headers={}){
  const req=Object.assign((async function*(){if(raw)yield Buffer.from(raw)})(),{method:body||raw?'POST':'GET',body,headers:{'content-type':'application/json',authorization:'Bearer '+key,...headers}});
  const res={setHeader(){},status(code){this.code=code;return this},end(){},json(v){this.data=v}};
  await fn(req,res);return res;
}
test('intake validates and persists, storage errors never report success',async()=>{
  const prevStorage=process.env.NM_SIGNUP_STORAGE;
  process.env.NM_SIGNUP_STORAGE='blob';
  try{
    assert.equal((await run(signup,'',{email:'invalid'})).code,422);
    assert.equal((await run(signup,'',{email:'qa@example.invalid'})).code,201);
    assert.equal((await db.listRequests()).rows.length,1);
    const put=client.put;client.put=async()=>{throw Error('offline')};
    assert.equal((await run(signup,'',{email:'qa@example.invalid'})).code,503);
    client.put=put;
  }finally{
    if(prevStorage===undefined)delete process.env.NM_SIGNUP_STORAGE;
    else process.env.NM_SIGNUP_STORAGE=prevStorage;
  }
});
test('per-business owner access, call deduplication, callback completion and reopen',async()=>{
  const key=await db.connect({name:'A'},'agent_a'),other=await db.connect({name:'B'},'agent_b');
  assert.equal(await db.connect({name:'Another A'},'agent_a'),null);
  assert.equal(await db.saveCall('agent_wrong',{retell_call_id:'1'}),null);
  const a=await db.saveCall('agent_a',{retell_call_id:'1',urgent:true});
  await db.saveCall('agent_a',{retell_call_id:'1'});
  assert.equal((await run(dashboard,key)).data.calls.length,1);
  assert.equal((await run(dashboard,other)).data.calls.length,0);
  assert.equal((await run(dashboard,'x'.repeat(43))).code,401);
  assert.equal((await run(dashboard,other,{call:a.call.id,handled:true})).code,404);
  for(const handled of [true,false]){
    assert.equal((await run(dashboard,key,{call:a.call.id,handled})).code,200);
    assert.equal((await run(dashboard,key)).data.calls[0].handled,handled);
  }
});
test('email failures retry the same call without losing or duplicating the message',async()=>{
  process.env.RETELL_WEBHOOK_SECRET='qa';process.env.NM_EMAIL_FROM='test@example.invalid';process.env.RESEND_API_KEY='fake';
  const keys=[];global.fetch=async(url,opts)=>{keys.push(opts.headers['Idempotency-Key']);return {ok:keys.length>1}};
  const key=await db.connect({name:'Test',owner_email:'qa@example.invalid'},'agent_c');
  const raw=JSON.stringify({event:'call_analyzed',call:{agent_id:'agent_c',call_id:'abc',transcript:'private'}}),ts=Date.now();
  const sign='v='+ts+',d='+crypto.createHmac('sha256','qa').update(raw+ts).digest('hex');
  for(const code of [503,204,204])assert.equal((await run(hook,'',null,raw,{'x-retell-signature':sign})).code,code);
  const calls=(await run(dashboard,key)).data.calls;
  assert.equal(calls.length,1);assert.equal(calls[0].notified,true);assert(!('transcript' in calls[0]));
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
});
test('provisioning requires the verified, dedicated Retell line and never buys one',async()=>{
  const pass=process.env.NM_ADMIN_PASSWORD='test'.repeat(8);process.env.RETELL_API_KEY='test';process.env.NM_PUBLIC_URL='https://pilot.example.invalid';
  const b={name:'Office',owner_email:'owner@example.invalid',agent_id:'agent_p',phone_number:'+16015550100'};
  assert.equal((await run(admin,pass,{...b,buy_number:true})).code,422);
  let id='agent_other';
  global.fetch=async url=>({ok:true,json:async()=>url.includes('get-phone-number')?{phone_number:b.phone_number,inbound_agents:[{agent_id:id}]}:{agent_id:b.agent_id,webhook_url:'https://pilot.example.invalid/api/pilot-hook'}});
  assert.equal((await run(admin,pass,b)).code,409);
  id=b.agent_id;const response=await run(admin,pass,b);
  assert.equal(response.code,201);
  const key=response.data.owner_link.split('#k=')[1];
  assert.equal((await run(dashboard,key)).data.name,b.name);
  for(const to of [undefined,'+16015550101',b.phone_number]){
    const raw=JSON.stringify({event:'call_analyzed',call:{agent_id:'agent_p',call_id:'c1',to_number:to,direction:'inbound'}});
    const ts=Date.now();
    const sig='v='+ts+',d='+crypto.createHmac('sha256','test').update(raw+ts).digest('hex');
    delete process.env.RETELL_WEBHOOK_SECRET;
    delete process.env.RESEND_API_KEY;
    assert.equal((await run(hook,'',null,raw,{'x-retell-signature':sig})).code,to===b.phone_number?204:404);
  }
  assert.equal((await run(dashboard,key)).data.calls.length,1);
});
