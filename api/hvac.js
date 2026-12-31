// Standalone demo calendar. Never send caller text, numbers, or addresses to storage or the monitor.
const {day,label,times} = require('../src/hvac-model');
const {readRawBuffer,verifyRetell,safeEqual,bearer,sha256} = require('../lib/core');
const blob = require('../lib/storage-client');
const scenarios=['cooling','maintenance','thermostat'];
async function read(path){
  const r=await blob.get(path,{access:'private',useCache:false});
  if(!r)return {entries:[]};
  if(r.statusCode!==200||!r.blob?.etag)throw Error('read');
  return {entries:await new Response(r.stream).json(),etag:r.blob.etag};
}
module.exports=async(req,res)=>{
  if(require('../lib/preview')())return res.status(403).json({error:'preview_only'});
  res.setHeader('Cache-Control','private, no-store');
  const out=(code,data={ok:false})=>res.status(code).json(data);
  const {NM_HVAC_DEMO_AGENT:agent,NM_HVAC_DEMO_NUMBER:number,NM_HVAC_MONITOR_PASSWORD:pass,RETELL_API_KEY:secret}=process.env;
  if(!agent||!/^\+[1-9]\d{7,14}$/.test(number||'')||!pass||pass.length<20||!secret)return out(503);
  const date=day(),prefix=process.env.VERCEL_ENV==='production'?'live':'preview';
  const path=prefix+'/hvac-demo/'+sha256(agent+'|'+number)+'/'+date+'.json';
  try{
    if(req.method==='GET'){
      if(!safeEqual(bearer(req),pass))return out(401);
      const {entries}=await read(path);
      return out(200,{date,appointments:entries.map(({time,job})=>({time,job}))});
    }
    if(req.method!=='POST')return out(405);
    let rawBuf;try{rawBuf=await readRawBuffer(req)}catch(e){return out(e?.message==='too_large'?413:400)}
    if(!verifyRetell(rawBuf,req.headers['x-retell-signature'],secret))return out(401);
    let event;try{event=JSON.parse(rawBuf.toString('utf8'))}catch{return out(400)}
    const {name,args,call}=event||{};
    if(call?.agent_id!==agent||call?.to_number!==number||call?.direction!=='inbound'||!call.call_id)return out(403);
    if(name!=='hvac_demo'||!['check','book'].includes(args?.action))return out(400);
    const ref=sha256(call.call_id),job=scenarios.indexOf(args.scenario);
    const when={date,day:label(date),zone:'America/Chicago',demo:true};
    for(let n=0;n<3;n++){
      const {entries,etag}=await read(path);
      const prior=entries.find(x=>x.ref===ref);
      if(prior)return out(200,{...when,booked:true,time:prior.time,scenario:scenarios[prior.job]});
      const available=times.filter(t=>!entries.some(x=>x.time===t));
      if(args.action==='check'||args.date!==date||args.confirmed!==true||!available.includes(args.time)||job<0)
        return out(200,{...when,booked:false,available});
      try{
        await blob.put(path,JSON.stringify([...entries,{ref,job,time:args.time}]),{
          access:'private',contentType:'application/json',addRandomSuffix:false,
          allowOverwrite:!!etag,...(etag?{ifMatch:etag}:{})
        });
        return out(200,{...when,booked:true,time:args.time,scenario:args.scenario});
      }catch(err){if(n===2)throw err}
    }
  }catch{return out(503)}
};
