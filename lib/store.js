// Each object belongs to a single business. The owner credential is never stored in plaintext.
const blob = require('./storage-client');
const {randomUUID,randomBytes}=require('node:crypto');
const {sha256}=require('./core');
const prefix = process.env.VERCEL_ENV === 'production' ? 'live/' : 'preview/';
const opt = {access:'private',addRandomSuffix:false,contentType:'application/json'};
async function read(path) {
  const result = await blob.get(prefix+path,{access:'private',useCache:false});
  if(!result)return null;
  if(result.statusCode!==200)throw Error('read');
  return new Response(result.stream).json();
}
async function put(path,data,overwrite=false) {
  await blob.put(prefix+path,JSON.stringify(data),{...opt,allowOverwrite:overwrite});
}
async function recent(folder,limit=50,cursor) {
  const list=await blob.list({prefix:prefix+folder,limit,cursor:cursor||undefined});
  const rows=[];
  for(let i=0;i<list.blobs.length;i+=8){
    rows.push(...await Promise.all(list.blobs.slice(i,i+8).map(item=>read(item.pathname.slice(prefix.length)))));
  }
  return {rows:rows.filter(Boolean),next:list.hasMore?list.cursor:null};
}
function reverseTime(){return String(9999999999999-Date.now()).padStart(13,'0')}
const listRequests=cursor=>recent('requests/',30,cursor);
const signup=data=>put('requests/'+reverseTime()+'-'+randomUUID()+'.json',{...data,created:new Date().toISOString()});
const account=agent=>'agents/'+sha256(agent)+'.json';
async function connect(biz,agent){
  const id=randomUUID(),key=randomBytes(32).toString('base64url');
  const info={...biz,id,agent,created:new Date().toISOString()};
  if(await read(account(agent)))return null;
  await put('owners/'+sha256(key)+'.json',info);
  await put(account(agent),info);
  return key;
}
async function owner(key){
  if(!/^[A-Za-z0-9_-]{43}$/.test(key))return null;
  const info=await read('owners/'+sha256(key)+'.json');
  if(!info)return null;
  const active=await read(account(info.agent));
  return active?.id===info.id?active:null;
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
    call={...c,...event,handled:false,notified:false};
    try{await put(path,call)}catch(err){call=await read(path);if(!call)throw err}
  }
  return {biz,call};
}
async function change(biz,id,patch){
  if(!validId(id))return false;
  const path=folder(biz.id)+id+'.json';
  for(let attempt=0;attempt<3;attempt++){
    const current=await blob.get(prefix+path,{access:'private',useCache:false});
    if(!current)return false;
    if(!current.blob?.etag)throw Error('missing etag');
    const call=await new Response(current.stream).json();
    try{
      await blob.put(prefix+path,JSON.stringify({...call,...patch}),{...opt,ifMatch:current.blob.etag,allowOverwrite:true});
      return true;
    }catch(e){if(!(e instanceof blob.BlobPreconditionFailedError)||attempt===2)throw e}
  }
}
const calls=(biz,cursor)=>recent(folder(biz.id),40,cursor);
module.exports={signup,listRequests,connect,owner,saveCall,calls,change,validId};
