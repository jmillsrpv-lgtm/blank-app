'use strict';
const $=id=>document.getElementById(id);
const params=new URLSearchParams(location.hash.slice(1));
const demo=location.search==='?demo'&&!params.has('k');
let key=params.get('k')||'';
if(params.has('k')){
  history.replaceState(null,'','/inbox');
  try{sessionStorage.setItem('nm-inbox-access',key)}catch{}
}else if(!demo){try{key=sessionStorage.getItem('nm-inbox-access')||''}catch{}}
let records=[],next=null,mode='open',busy=false;
const el=(type,value,cls='')=>{const node=document.createElement(type);node.textContent=value;node.className=cls;return node};
function signOut(){
  try{sessionStorage.removeItem('nm-inbox-access')}catch{}
  key='';records=[];$('list').replaceChildren();$('filters').hidden=true;$('business').textContent='Callback inbox';$('more').hidden=true;
}
async function request(method='GET',payload,cursor=''){
  const response=await fetch('/api/callbacks'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{
    method,cache:'no-store',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:payload?JSON.stringify(payload):undefined,signal:AbortSignal.timeout(15000)
  });
  if(response.status===401){signOut();throw Error('Use the latest private link from Jake to open your inbox.')}
  if(!response.ok)throw Error('We could not confirm this change. Refresh your inbox or try again.');
  return response.json();
}
function render(){
  $('filters').hidden=false;
  $('message').textContent='To call · '+records.filter(c=>!c.handled).length+'   /   Total · '+records.length+(next?' loaded':'');
  document.querySelectorAll('[data-mode]').forEach(b=>b.setAttribute('aria-pressed',String(mode===b.dataset.mode)));
  $('list').replaceChildren();
  const shown=records.filter(c=>mode==='all'||(mode==='done')===c.handled).sort((a,b)=>Number(b.urgent&&!b.handled)-Number(a.urgent&&!a.handled)||new Date(b.received)-new Date(a.received));
  if(!shown.length)$('list').append(el('p',records.length?'No calls in this view.':'No calls yet. New call summaries will appear here.','panel'));
  for(const c of shown){
    const box=el('article','',c.urgent&&!c.handled?'urgent':'');
    const top=el('div','','row');
    top.append(el('h2',c.caller_name||'Unknown caller'),el('span',new Date(c.started_at||c.received).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}),'meta'));
    box.append(top,el('strong',c.handled?'Handled':c.urgent?'Call back first':'To call'),el('p',c.need||c.summary||'No details provided'));
    if(c.summary&&c.need&&c.summary!==c.need){const d=el('details','');d.append(el('summary','Call summary'),el('p',c.summary));box.append(d)}
    const tools=el('div','','tools'),phone=(c.from_number||'').replace(/[ ().-]/g,'');
    if(!demo&&/^\+?\d{7,15}$/.test(phone)){const a=el('a','Call '+c.from_number,'act');a.href='tel:'+phone;tools.append(a)}
    else tools.append(el('span',demo?'Sample call':'No callback number','meta'));
    const change=el('button',c.handled?'Reopen':'Mark handled');
    change.onclick=async()=>{
      if(busy)return;busy=true;change.disabled=true;$('error').textContent='';
      try{if(!demo)await request('POST',{call:c.id,handled:!c.handled});c.handled=!c.handled;render()}
      catch(e){$('error').textContent=e.message;change.disabled=false}
      finally{busy=false}
    };
    tools.append(change);box.append(tools);$('list').append(box);
  }
  $('more').hidden=!next;
}
async function load(append=false){
  if(busy)return;
  busy=true;$('error').textContent='';
  try{
    const result=await request('GET',null,append?next:'');
    records=append?records.concat(result.calls):result.calls;
    next=result.next;$('business').textContent=result.name;render();
  }catch(e){$('message').textContent=key?'Inbox unavailable.':'Private link required.';$('error').textContent=e.message;if(key)$('filters').hidden=false}
  finally{busy=false}
}
document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>{mode=b.dataset.mode;render()});
$('refresh').onclick=()=>load();$('more').onclick=()=>load(true);
if(demo){
  $('demo').hidden=false;$('refresh').hidden=true;$('business').textContent='Lakeview Heating & Air';
  records=[['Teresa M.','AC stopped cooling. Please call before the afternoon.',true,false],['Marcus R.','Asked about replacing the upstairs unit.',false,false],['Dana G.','Spring maintenance visit.',false,true]].map(([caller_name,need,urgent,handled],i)=>({caller_name,need,urgent,handled,received:new Date(Date.now()-(i+1)*900000).toISOString()}));
  render();
}else if(key){
  $('exit').textContent='Sign out';$('exit').href='/';$('exit').onclick=signOut;
  window.addEventListener('pageshow',event=>{if(event.persisted)location.reload()});
  load();
}else{
  $('message').textContent='Open the private link provided during setup to view your business calls.';
  const a=el('a','Try the sample inbox');a.href='/inbox?demo';$('list').append(a);
}
// Switching owner links in an already open tab can be a fragment-only navigation.
window.addEventListener('hashchange',()=>{
  if(new URLSearchParams(location.hash.slice(1)).has('k')){signOut();location.reload()}
});
