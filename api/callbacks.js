const db=require('../lib/store');
const {bearer,body}=require('../lib/core');
module.exports=async(req,res)=>{
  if(require('../lib/preview')())return res.status(403).json({error:'preview_only'});
  res.setHeader('Cache-Control','private, no-store');
  const fail=code=>res.status(code).json({ok:false});
  try{
    const biz=await db.owner(bearer(req));
    if(!biz)return fail(401);
    if(req.method==='GET'){
      const cursor=req.query?.cursor;
      if(cursor&&(typeof cursor!=='string'||cursor.length>1024))return fail(400);
      const {rows,next}=await db.calls(biz,cursor);
      return res.status(200).json({ok:true,name:biz.name,phone:biz.phone_number,calls:rows,next});
    }
    if(req.method==='POST'){
      const b=body(req);
      if(!db.validId(b?.call))return fail(400);
      if(b.acknowledge_alert===true){
        if(!await db.finishCallNotification(biz,b.call,{status:'sent',providerId:'owner_acknowledged'}))return fail(404);
        return res.status(200).json({ok:true,acknowledged:true});
      }
      if(typeof b.handled!=='boolean')return fail(400);
      if(!await db.change(biz,b.call,{handled:b.handled}))return fail(404);
      return res.status(200).json({ok:true});
    }
    return fail(405);
  }catch{return fail(503)}
};
