const {signup}=require('../lib/store');
const {body,clean,sendEmail}=require('../lib/core');
const limits=new Map();
module.exports=async(req,res)=>{
  if(require('../lib/preview')())return res.status(403).json({error:'preview_only'});
  res.setHeader('Cache-Control','no-store');
  const out=(code)=>res.status(code).json({ok:code===201});
  if(req.method!=='POST')return out(405);
  if(req.headers['sec-fetch-site']==='cross-site')return out(403);
  if(!/^application\/json\b/i.test(req.headers['content-type']||''))return out(415);
  const data=body(req);
  if(!data||data.website||JSON.stringify(data).length>5000)return out(400);
  const email=clean(data.email,240).toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))return out(422);
  const ip=req.headers['x-real-ip']||'unknown',minute=Math.floor(Date.now()/60000);
  const last=limits.get(ip);
  const count=last?.minute===minute?last.count+1:1;
  if(limits.size>2000)limits.clear();
  limits.set(ip,{count,minute});
  if(count>12)return out(429);
  const record={email};
  for(const k of ['name','business_name','business_type','phone','hours','booking_tool','source','page','utm']){
    if(typeof data[k]==='string')record[k]=clean(data[k],300);
  }
  if(data.missed!=='' && Number.isInteger(Number(data.missed)) && Number(data.missed)>=0)record.missed=Number(data.missed);
  try{await signup(record)}catch{return out(503)}
  if(process.env.PILOT_EMAIL)await sendEmail(process.env.PILOT_EMAIL,'New pilot request',JSON.stringify(record)).catch(()=>false);
  return out(201);
};
