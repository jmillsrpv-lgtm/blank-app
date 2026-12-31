// Each object belongs to a single business. The owner credential is never stored in plaintext.
const blob = require('./storage-client');
const {randomUUID,randomBytes}=require('node:crypto');
const {sha256}=require('./core');
const {DEFAULT_LEASE_SECONDS,DEFAULT_DEDUP_WINDOW_SECONDS}=require('./call-notify');
const prefix = () => (process.env.VERCEL_ENV === 'production' ? 'live/' : 'preview/');
const opt = {access:'private',addRandomSuffix:false,contentType:'application/json'};
async function read(path) {
  const result = await blob.get(prefix()+path,{access:'private',useCache:false});
  if(!result)return null;
  if(result.statusCode!==200)throw Error('read');
  return new Response(result.stream).json();
}
async function put(path,data,overwrite=false) {
  await blob.put(prefix()+path,JSON.stringify(data),{...opt,allowOverwrite:overwrite});
}
async function recent(folder,limit=50,cursor) {
  const p=prefix();
  const list=await blob.list({prefix:p+folder,limit,cursor:cursor||undefined});
  const rows=[];
  for(let i=0;i<list.blobs.length;i+=8){
    rows.push(...await Promise.all(list.blobs.slice(i,i+8).map(item=>read(item.pathname.slice(p.length)))));
  }
  return {rows:rows.filter(Boolean),next:list.hasMore?list.cursor:null};
}
function reverseTime(ms=Date.now()){return String(9999999999999-Math.floor(ms)).padStart(13,'0')}
const listRequests=cursor=>recent('requests/',30,cursor);
const signup=data=>put('requests/'+reverseTime()+'-'+randomUUID()+'.json',{...data,created:new Date().toISOString(),origin_backend:data.origin_backend||'blob'});
const account=agent=>'agents/'+sha256(agent)+'.json';
const phoneSlot=phone=>'phones/'+sha256(phone)+'.json';
async function removeQuiet(path){
  if(typeof blob.del==='function'){
    try{await blob.del(prefix()+path)}catch{}
  }
}
async function connect(biz,agent){
  const id=randomUUID(),key=randomBytes(32).toString('base64url');
  const ownerHash=sha256(key);
  const ownerPath='owners/'+ownerHash+'.json';
  const agentPath=account(agent);
  const pSlot=biz.phone_number?phoneSlot(biz.phone_number):null;
  const info={...biz,id,agent,owner_key_sha256:ownerHash,created:new Date().toISOString()};

  if(await read(agentPath))return null;
  if(pSlot && await read(pSlot))return null;

  // 1. Stage inert owner record (cannot authenticate until agentPath commits with matching id + ownerHash).
  await put(ownerPath,{...info,state:'pending'});

  // 2. Atomically claim unique phone number if provided.
  let phoneClaimed=false;
  if(pSlot){
    try{
      await put(pSlot,{id,agent,phone_number:biz.phone_number,created:info.created});
      phoneClaimed=true;
    }catch(err){
      await removeQuiet(ownerPath);
      if(await read(pSlot).catch(()=>null))return null;
      throw err;
    }
  }

  // 3. Single atomic commit point: claim unique agent slot.
  try{
    await put(agentPath,info);
  }catch(err){
    if(phoneClaimed)await removeQuiet(pSlot);
    await removeQuiet(ownerPath);
    if(await read(agentPath).catch(()=>null))return null;
    throw err;
  }

  // 4. Mark owner record active (best-effort; owner() already authorizes once agentPath matches id + ownerHash).
  try{await put(ownerPath,{...info,state:'active'},true)}catch{}
  return key;
}
async function owner(key){
  if(!/^[A-Za-z0-9_-]{43}$/.test(key))return null;
  const keyHash=sha256(key);
  const info=await read('owners/'+keyHash+'.json');
  if(!info)return null;
  const active=await read(account(info.agent));
  if(!active||active.id!==info.id)return null;
  if(active.owner_key_sha256 && active.owner_key_sha256!==keyHash)return null;
  return active;
}
const folder=id=>'business/'+id+'/calls/';
const validId=id=>typeof id==='string'&&/^\d{13}-[a-f0-9]{64}$/.test(id);
async function saveCall(agent,c,toNumber){
  const biz=await read(account(agent));
  if(!biz || (biz.phone_number && biz.phone_number!==toNumber))return null;
  const uniq='business/'+biz.id+'/events/'+sha256(c.retell_call_id)+'.json';
  let event=await read(uniq);
  if(!event){
    const id=reverseTime()+'-'+sha256(c.retell_call_id);
    event={id,received:new Date().toISOString()};
    try{await put(uniq,event)}catch(err){event=await read(uniq);if(!event)throw err}
  }
  const path=folder(biz.id)+event.id+'.json';
  let call=await read(path);
  if(!call){
    call={...c,...event,handled:false,notified:false,notify_status:'pending',notify_attempts:0};
    try{await put(path,call)}catch(err){call=await read(path);if(!call)throw err}
  }
  return {biz,call};
}
async function updateCallAtomic(biz,id,transform){
  if(!validId(id))return {ok:false};
  const path=folder(biz.id)+id+'.json';
  for(let attempt=0;attempt<3;attempt++){
    const current=await blob.get(prefix()+path,{access:'private',useCache:false});
    if(!current)return {ok:false,missing:true};
    if(!current.blob?.etag)throw Error('missing etag');
    const call=await new Response(current.stream).json();
    const step=transform(call);
    if(step.noWrite)return {ok:true,result:step.result};
    try{
      await blob.put(prefix()+path,JSON.stringify(step.next),{...opt,ifMatch:current.blob.etag,allowOverwrite:true});
      return {ok:true,result:step.result};
    }catch(e){if(!(e instanceof blob.BlobPreconditionFailedError)||attempt===2)throw e}
  }
}
async function change(biz,id,patch){
  const res=await updateCallAtomic(biz,id,call=>({next:{...call,...patch},result:true}));
  return !!res.ok;
}
async function claimCallNotification(biz,id,{payload,nowMs=Date.now(),leaseSeconds=DEFAULT_LEASE_SECONDS,dedupWindowSeconds=DEFAULT_DEDUP_WINDOW_SECONDS}={}){
  const nowIso=new Date(nowMs).toISOString();
  const leaseMs=leaseSeconds*1000;
  const windowMs=dedupWindowSeconds*1000;
  const res=await updateCallAtomic(biz,id,call=>{
    const status=call.notify_status||(call.notified?'sent':'pending');
    if(call.notified||status==='sent'){
      return {noWrite:true,result:{action:'already_sent',notify_status:'sent',notify_provider_id:call.notify_provider_id||null}};
    }
    const attemptedMs=call.notify_attempted_at?Date.parse(call.notify_attempted_at):NaN;
    if(status==='sending'&&Number.isFinite(attemptedMs)&&(nowMs-attemptedMs)<leaseMs){
      return {noWrite:true,result:{action:'in_flight',notify_status:'sending',notify_attempted_at:call.notify_attempted_at}};
    }
    if((status==='sending'||status==='uncertain')&&Number.isFinite(attemptedMs)&&(nowMs-attemptedMs)>=windowMs){
      const next={...call,notify_status:'uncertain',notify_error:call.notify_error||'dedup_window_expired'};
      return {next,result:{action:'manual_review_required',notify_status:'uncertain',notify_attempted_at:call.notify_attempted_at,reason:'dedup_window_expired'}};
    }
    const frozenPayload=call.notify_payload||payload;
    const anchorIso=(status==='sending'||status==='uncertain')&&Number.isFinite(attemptedMs)?call.notify_attempted_at:nowIso;
    const attempts=Number(call.notify_attempts||0)+1;
    const next={...call,notify_status:'sending',notify_attempts:attempts,notify_attempted_at:anchorIso,notify_payload:frozenPayload,notify_error:null};
    return {next,result:{action:'send',attempt:attempts,notify_attempted_at:anchorIso,payload:frozenPayload}};
  });
  return res.ok?res.result:{action:'missing'};
}
async function finishCallNotification(biz,id,{status,providerId=null,error=null,nowMs=Date.now()}={}){
  const nowIso=new Date(nowMs).toISOString();
  const res=await updateCallAtomic(biz,id,call=>{
    if(status==='sent'){
      const next={...call,notified:true,notify_status:'sent',notify_sent_at:call.notify_sent_at||nowIso,notify_provider_id:providerId||call.notify_provider_id||null,notify_error:null};
      return {next,result:true};
    }
    if(call.notified||call.notify_status==='sent'){
      return {noWrite:true,result:true};
    }
    const next={...call,notify_status:status==='uncertain'?'uncertain':'failed',notify_error:error?String(error).slice(0,240):null};
    return {next,result:true};
  });
  return !!res.ok;
}
const calls=(biz,cursor)=>recent(folder(biz.id),40,cursor);
module.exports={read,put,reverseTime,signup,listRequests,connect,owner,saveCall,calls,change,claimCallNotification,finishCallNotification,validId};
