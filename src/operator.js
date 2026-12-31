'use strict';
const $=id=>document.getElementById(id);
let pass='',next='';
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload()});
if($('webhook-url'))$('webhook-url').textContent=location.origin+'/api/pilot-hook';
async function invoke(payload,cursor){
  const r=await fetch('/api/operator'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{
    method:payload?'POST':'GET',headers:{Authorization:'Bearer '+pass,'Content-Type':'application/json'},
    body:payload?JSON.stringify(payload):undefined,cache:'no-store',signal:AbortSignal.timeout(15000)
  });
  const data=await r.json();
  if(!r.ok||!data.ok)throw Error(data.error||'Request failed.');
  return data;
}
async function load(append=false){
  $('notice').textContent='';
  try{
    const data=await invoke(null,append?next:'');
    $('login').hidden=true;$('desk').hidden=false;
    const ss=data.signup_storage;
    const storageText=ss?.mode?'Signup storage: '+ss.mode+(ss.explicit?' (explicit)':' (inferred)'):'Signup storage error: '+(ss?.error||'unconfigured');
    $('state').textContent='Retell key '+(data.voice?'present':'missing')+' · Email alerts '+(data.notices?'configured':'off')+' · '+storageText;
    if(!append)$('requests').replaceChildren();
    for(const entry of data.rows){
      const box=document.createElement('article'),name=document.createElement('h2'),contact=document.createElement('p'),when=document.createElement('small');
      name.textContent=entry.business_name||entry.email;
      contact.textContent=[entry.name,entry.business_type,entry.email,entry.phone,entry.missed!=null?entry.missed+' missed calls/week':''].filter(Boolean).join(' · ');
      when.textContent=new Date(entry.created).toLocaleString();
      box.append(name,contact,when);$('requests').append(box);
    }
    if(!$('requests').children.length)$('requests').textContent='No new requests.';
    next=data.next;$('more').hidden=!next;
  }catch(e){$('notice').textContent=e.message}
}
$('login').onsubmit=e=>{e.preventDefault();pass=e.target.elements.password.value;e.target.reset();load()};
$('reload').onclick=()=>load();$('more').onclick=()=>load(true);
$('connect').onsubmit=async e=>{
  e.preventDefault();
  const form=e.target,btn=form.querySelector('button');
  btn.disabled=true;$('link').hidden=true;$('owner').value='';$('result').textContent='Checking setup…';
  try{
    const data=await invoke(Object.fromEntries(new FormData(form)));
    form.reset();$('link').hidden=false;$('owner').value=data.owner_link;
    $('result').textContent='Private link created. Test the line and confirm the callback appears before handing it over.';
  }catch(err){$('result').textContent=err.message}finally{btn.disabled=false}
};
