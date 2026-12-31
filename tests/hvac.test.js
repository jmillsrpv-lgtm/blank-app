const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const handler=require('../api/hvac'),blob=require('../lib/storage-client'),{day}=require('../src/hvac-model');
const key='demo-test-fixture',pass='x'.repeat(24);
const call={agent_id:'agent_test',call_id:'private-id',to_number:'+16015550101',direction:'inbound',transcript:'private-text'};
const request={name:'hvac_demo',call,args:{action:'check'}};
async function send(data,password='',valid=true){
  const raw=JSON.stringify(data||{}),t=Date.now();
  const req=Object.assign((async function*(){yield Buffer.from(raw)})(),{method:data?'POST':'GET',headers:{
    authorization:'Bearer '+password,'x-retell-signature':valid?'v='+t+',d='+crypto.createHmac('sha256',key).update(raw+t).digest('hex'):'invalid'}});
  const res={setHeader(){},status(code){this.code=code;return this},json(d){return {code:this.code,...d}}};
  return handler(req,res);
}
test('HVAC demo uses Central dates and skips weekends',()=>{
  assert.equal(day(new Date('2026-12-31T02:01:00Z')),'2026-12-31');
  assert.equal(day(new Date('2026-12-18T18:00:00Z')),'2026-12-21');
});
test('verified calls only, confirm and reserve once, competing reservations, monitor privacy',async()=>{
  delete process.env.NM_HVAC_DEMO_AGENT;
  assert.equal((await send(request)).code,503);
  Object.assign(process.env,{NM_HVAC_DEMO_AGENT:call.agent_id,NM_HVAC_DEMO_NUMBER:call.to_number,NM_HVAC_MONITOR_PASSWORD:pass,RETELL_API_KEY:key});
  let data,etag=0;
  blob.get=async()=>data?{statusCode:200,stream:data,blob:{etag:String(etag)}}:null;
  blob.put=async(p,d,o)=>{
    assert.equal(o.access,'private');
    if(data&&o.ifMatch!==String(etag))throw Error('busy');
    data=d;etag++;
  };
  assert.equal((await send(null,'wrong')).code,401);
  assert.equal((await send(request,'',false)).code,401);
  assert.equal((await send({...request,call:{...call,to_number:'+16015550100'}})).code,403);
  const {date,available}=await send(request);
  assert.equal(available.length,3);
  const book={...request,args:{action:'book',date,scenario:'cooling',time:'9 AM'}};
  assert.equal((await send(book)).booked,false);
  book.args.confirmed=true;
  const results=await Promise.all([send(book),send({...book,call:{...call,call_id:'different'}})]);
  assert.equal(results.filter(r=>r.booked).length,1);
  assert.equal((await send(book)).time,'9 AM');
  assert.equal((await send({...book,call:{...call,call_id:'second'},args:{...book.args,time:'11 AM'}})).booked,true);
  assert.doesNotMatch(data,/private-|16015550101/);
  assert.deepEqual((await send(null,pass)).appointments,[{time:'9 AM',job:0},{time:'11 AM',job:0}]);
});
