// The operator links a dedicated agent after confirming its number. This never buys a line.
const {clean,body,bearer,safeEqual}=require('../lib/core');
const db=require('../lib/store');
const {resolveSignupStorage}=require('../lib/signup-store');
module.exports=async(req,res)=>{
  if(require('../lib/preview')())return res.status(403).json({error:'preview_only'});
  res.setHeader('Cache-Control','private, no-store');
  const fail=(status,error)=>res.status(status).json({ok:false,error});
  const pass=process.env.NM_ADMIN_PASSWORD;
  if(!pass||pass.length<20||!safeEqual(bearer(req),pass))return fail(401,'Check the operator password and server setup.');
  try{
    if(req.method==='GET'){
      let signup_storage;
      try{
        const resolved=resolveSignupStorage();
        signup_storage={mode:resolved.mode,explicit:resolved.explicit};
      }catch(e){
        signup_storage={mode:null,error:e?.code||'signup_storage_not_configured'};
      }
      const {rows,next}=await db.listRequests(req.query?.cursor);
      return res.status(200).json({ok:true,rows,next,signup_storage,voice:!!process.env.RETELL_API_KEY,
        notices:!!(process.env.NM_EMAIL_FROM&&process.env.RESEND_API_KEY)});
    }
    if(req.method!=='POST')return fail(405,'Unsupported request.');
    const data=body(req)||{};
    if(data.buy_number)return fail(422,'Connect an existing line.');
    const agent=clean(data.agent_id,100),name=clean(data.name,100),owner_email=clean(data.owner_email,200),
          phone_number=clean(data.phone_number,18);
    if(!/^agent_[A-Za-z0-9_-]+$/.test(agent)||!name||!/^\+[1-9]\d{7,14}$/.test(phone_number)||!/^\S+@\S+\.\S+$/.test(owner_email))
      return fail(422,'Enter the business, email, agent ID and full phone number including country code.');
    const key=process.env.RETELL_API_KEY;
    if(!key)return fail(503,'Retell is not connected.');
    const rawBase=clean(process.env.NM_PUBLIC_URL,200).replace(/\/$/,'');
    if(!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(rawBase))return fail(503,'Configure NM_PUBLIC_URL with an HTTPS origin.');
    const base=new URL(rawBase).origin;
    const lookup=async path=>{
      const r=await fetch('https://api.retellai.com/'+path,{headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(4500)});
      if(!r.ok)throw Error('provider');
      return r.json();
    };
    const [info,line]=await Promise.all([lookup('get-agent/'+agent),lookup('get-phone-number/'+encodeURIComponent(phone_number))]);
    if(info.agent_id!==agent||info.webhook_url!==base+'/api/pilot-hook'||(info.webhook_events&&!info.webhook_events.includes('call_analyzed')))
      return fail(409,'Check the dedicated agent and its call_analyzed webhook.');
    const inbound=line.inbound_agents||[];
    if(line.phone_number!==phone_number||!(inbound.length===1?inbound[0].agent_id===agent:!inbound.length&&line.inbound_agent_id===agent))
      return fail(409,'This line must route to this agent only.');
    const ownerKey=await db.connect({name,owner_email,phone_number},agent);
    if(!ownerKey)return fail(409,'Already connected. Agent or phone number is already assigned to another business.');
    return res.status(201).json({ok:true,owner_link:base+'/inbox#k='+ownerKey});
  }catch{return fail(503,'Could not confirm setup. Check the line and storage before retrying.')}
};
