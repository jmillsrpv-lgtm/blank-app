const db=require('../lib/store');
const core=require('../lib/core');
const {deliverCallAlert}=require('../lib/call-notify');
module.exports=async(req,res)=>{
  if(require('../lib/preview')())return res.status(403).json({error:'preview_only'});
  if(req.method!=='POST')return res.status(405).end();
  try{
    const nowMs=Date.now();
    const secret=process.env.RETELL_WEBHOOK_SECRET||process.env.RETELL_API_KEY;
    if(!secret)return res.status(503).end();
    let rawBuf;
    try{rawBuf=await core.readRawBuffer(req)}catch(e){return res.status(e?.message==='too_large'?413:400).end()}
    if(!core.verifyRetell(rawBuf,req.headers['x-retell-signature'],secret,nowMs))return res.status(401).end();
    let parsed;
    try{parsed=JSON.parse(rawBuf.toString('utf8'))}catch{return res.status(400).end()}
    const {event,call}=parsed||{};
    if(event!=='call_analyzed')return res.status(204).end();
    if(!call?.call_id||!call.agent_id)return res.status(400).end();
    const mapped=core.callFromRetell(call);
    delete mapped.transcript;
    if(call.direction && call.direction!=='inbound')return res.status(204).end();
    const saved=await db.saveCall(call.agent_id,mapped,call.to_number);
    if(!saved)return res.status(404).end();
    const {biz,call:c}=saved;
    if(!c.notified && c.notify_status!=='sent' && process.env.NM_EMAIL_FROM && process.env.RESEND_API_KEY){
      const payload={
        to:biz.owner_email,
        subject:c.urgent?'Never Miss • Urgent callback':'Never Miss • New call',
        text:[biz.name,c.caller_name||'Caller',c.from_number||'No callback number',c.need,c.summary].filter(Boolean).join('\n'),
        idempotency_key:c.id
      };
      const delivery=await deliverCallAlert({
        payload,
        retryHttpStatus:503,
        claim:p=>db.claimCallNotification(biz,c.id,{payload:p,nowMs}),
        finish:({status,providerId,error})=>db.finishCallNotification(biz,c.id,{status,providerId,error,nowMs:Date.now()}),
        sendEmailImpl:(to,subject,text,id)=>core.sendEmailDetailed(to,subject,text,id)
      });
      if(delivery.httpStatus!==204)return res.status(delivery.httpStatus).end();
    }
    return res.status(204).end();
  }catch{return res.status(503).end()}
};
