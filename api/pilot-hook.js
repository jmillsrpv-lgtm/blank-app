const db=require('../lib/store');
const {verifyRetell,callFromRetell,sendEmail,readRaw}=require('../lib/core');
module.exports=async(req,res)=>{
  if(require('../lib/preview')())return res.status(403).json({error:'preview_only'});
  if(req.method!=='POST')return res.status(405).end();
  try{
    const raw=await readRaw(req);
    const secret=process.env.RETELL_WEBHOOK_SECRET||process.env.RETELL_API_KEY;
    if(!secret)return res.status(503).end();
    if(!verifyRetell(raw,req.headers['x-retell-signature'],secret))return res.status(401).end();
    const {event,call}=JSON.parse(raw);
    if(event!=='call_analyzed')return res.status(204).end();
    if(!call?.call_id||!call.agent_id)return res.status(400).end();
    const mapped=callFromRetell(call);
    delete mapped.transcript;
    if(call.direction && call.direction!=='inbound')return res.status(204).end();
    const saved=await db.saveCall(call.agent_id,mapped,call.to_number);
    if(!saved)return res.status(404).end();
    const {biz,call:c}=saved;
    if(!c.notified && process.env.NM_EMAIL_FROM && process.env.RESEND_API_KEY){
      const ok=await sendEmail(biz.owner_email,c.urgent?'Never Miss • Urgent callback':'Never Miss • New call',
        [biz.name,c.caller_name||'Caller',c.from_number||'No callback number',c.need,c.summary].filter(Boolean).join('\n'),c.id);
      if(!ok||!await db.change(biz,c.id,{notified:true}))return res.status(503).end();
    }
    return res.status(204).end();
  }catch{return res.status(503).end()}
};
