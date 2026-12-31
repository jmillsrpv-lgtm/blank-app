'use strict';
const {jobs,times,day,label}=window.demoHVAC;
const $=id=>document.getElementById(id);
let appointments=[],date=day(),timer,monitor='',generation=0;
for(let i=0;i<23;i++){
  const bar=document.createElement('i');
  bar.style.height=4+Math.abs(Math.sin(i*1.6)*19)+'px';
  bar.style.animationDelay= -i*.21+'s';
  $('bars').append(bar);
}
function card(tag,title,copy,buttons=[]){
  $('tag').textContent=tag;$('headline').textContent=title;$('copy').textContent=copy;
  $('actions').replaceChildren(...buttons.map(([label,action,cls])=>{
    const b=document.createElement('button');b.textContent=label;b.onclick=action;b.className=cls||'';return b;
  }));
}
function calendar(){
  $('day').textContent=label(date);
  $('slots').replaceChildren();
  for(const time of ['8 AM',...times,'4 PM']){
    const row=document.createElement('div'),stamp=document.createElement('b');
    row.className='slot';stamp.textContent=time;row.append(stamp);
    const a=appointments.find(v=>v.time===time);
    if(a){
      const job=jobs[a.job],title=document.createElement('strong'),small=document.createElement('em');
      row.classList.add('active');title.textContent=job.need;
      small.textContent=job.name+' · '+job.town;title.append(small);row.append(title);
    }else{
      const detail=document.createElement('span');
      detail.textContent=({'8 AM':'Duct inspection · Pearl','4 PM':'AC tune-up · Ridgeland'})[time]||'Available';
      row.append(detail);
    }
    $('slots').append(row);
  }
}
function begin(){
  calendar();
  const index=appointments.length;
  if(index===3)return card('SCHEDULE FULL','All three visits booked.','Reset to film another take.',[['Reset demo',reset]]);
  const job=jobs[index];
  card('AFTER HOURS   /   7:48 PM','The crew’s off the clock.',job.name+' is calling from '+job.town+'. Riley can take the call.',[['Start sample call',answer]]);
  function answer(){
    card('RILEY   /   AI RECEPTIONIST','“How can I help?”','“'+job.line+'”',[['Check availability',offer]]);
  }
  function offer(){
    card('RILEY   /   OPEN TIMES','“What time works?”',label(date)+' · Central time',
      times.filter(t=>!appointments.some(v=>v.time===t)).map(t=>[t,()=>confirmTime(t)]));
  }
  function confirmTime(t){
    card('CALLER   /   '+job.name.toUpperCase(),'“'+t+' works for me.”',job.need+' in '+job.town+' · '+label(date),[
      ['Confirm visit',()=>{
        if(day()!==date)return reset();
        if(appointments.some(v=>v.time===t||v.job===index))return begin();
        appointments.push({job:index,time:t});calendar();
        card('RILEY   /   DEMO BOOKING','On the schedule.',job.name+' in '+job.town+'\n'+label(date)+' at '+t+' CT',[[appointments.length===3?'Reset demo':'Next sample call',appointments.length===3?reset:begin]]);
      }],['Change time',offer,'secondary']]);
  }
}
function reset(){
  generation++;clearTimeout(timer);monitor='';appointments=[];date=day();$('mode').textContent='SIMULATED CALL';
  $('note').textContent='';$('watch').hidden=false;$('reset').textContent='Reset demo';begin();
}
$('reset').onclick=reset;
const dialog=document.querySelector('dialog');
$('watch').onclick=()=>{$('error').textContent='';dialog.showModal()};
$('close').onclick=()=>dialog.close();
dialog.onclose=()=>$('login').reset();
async function poll(id){
  if(id!==generation)return;
  try{
    const r=await fetch('/api/hvac',{headers:{Authorization:'Bearer '+monitor},cache:'no-store',signal:AbortSignal.timeout(9000)});
    if(!r.ok)throw Error(r.status===401?'Check your monitor password.':'Test line unavailable. Check the demo configuration.');
    const data=await r.json();
    if(id!==generation)return;
    dialog.close();$('mode').textContent='TEST LINE';$('watch').hidden=true;$('reset').textContent='Exit monitor';
    date=data.date;appointments=data.appointments;calendar();
    const last=appointments.at(-1);
    card('RILEY   /   DEMO ONLY',last?'On the schedule.':'Waiting for a booking…',last?jobs[last.job].need+' · '+last.time+' CT · '+label(date):'Verified demo bookings will appear on this schedule.');
    $('note').textContent='Fictional jobs only · Checking every 5 seconds';
  }catch(e){
    if(id!==generation)return;
    if(dialog.open){$('error').textContent=e.message;monitor='';return}
    $('note').textContent='Connection lost. Retrying…';
  }
  timer=setTimeout(()=>poll(id),5000);
}
$('login').onsubmit=e=>{
  e.preventDefault();monitor=e.target.elements.pass.value;e.target.reset();$('error').textContent='Connecting…';poll(++generation);
};
dialog.addEventListener('close',()=>{if(!$('watch').hidden){generation++;monitor=''}});
window.addEventListener('pagehide',reset);
begin();
