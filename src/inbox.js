'use strict';
const $=id=>document.getElementById(id);
const params=new URLSearchParams(location.hash.slice(1));
const query=new URLSearchParams(location.search);
const demo=location.search==='?demo'&&!params.has('k');
let key=params.get('k')||'';
if(params.has('k')){
  history.replaceState(null,'','/inbox');
  try{sessionStorage.setItem('nm-inbox-access',key)}catch{}
}else if(!demo){try{key=sessionStorage.getItem('nm-inbox-access')||''}catch{}}
let records=[],next=null,mode='open',busy=false,calState=null,discovered={google:[],calendly:[]};
const DAYS=[['mon','Mon'],['tue','Tue'],['wed','Wed'],['thu','Thu'],['fri','Fri'],['sat','Sat'],['sun','Sun']];
const REASON_LABELS={
  authorization_expired:'Authorization expired or revoked. Reconnect to resume live booking (calls currently use callback fallback).',
  select_calendar:'Choose your Google calendar and save to verify access.',
  select_event_type:'Choose your Calendly event type and save to verify access.',
  missing_business_hours:'Enable at least one day of booking availability.',
  invalid_timezone:'Enter a valid IANA time zone (for example, America/Chicago).',
  verification_required:'Run Save & verify connection before live booking turns on.',
  scheduling_paused:'Live phone booking is currently paused (callback fallback active).',
  sync_degraded:'Last calendar sync failed. Run Sync now or verify your connection.',
  channel_needs_renewal:'Google push notification channel is expiring soon. Renew push channel.',
  bookings_need_review:'One or more appointments need verification or conflict review.'
};
const STATE_LABELS={
  connected:'Connected',
  needs_attention:'Needs attention',
  expired:'Expired',
  disconnected:'Disconnected'
};
const el=(type,value,cls='')=>{const node=document.createElement(type);node.textContent=value;node.className=cls;return node};

function signOut(){
  try{sessionStorage.removeItem('nm-inbox-access')}catch{}
  key='';records=[];calState=null;discovered={google:[],calendly:[]};
  $('list').replaceChildren();$('filters').hidden=true;$('business').textContent='Callback inbox';$('more').hidden=true;
  if($('calendar-panel')){$('calendar-panel').hidden=true;$('cal-bookings').replaceChildren();$('cal-status').textContent='';}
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

async function calApi(path,method='GET',payload){
  const response=await fetch(path,{
    method,cache:'no-store',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:payload?JSON.stringify(payload):undefined,signal:AbortSignal.timeout(15000)
  });
  if(response.status===401&&path==='/api/calendar'){
    const data=await response.json().catch(()=>({}));
    if(data.error==='unauthorized'){signOut();throw Error('Private link required.')}
    return data;
  }
  const data=await response.json().catch(()=>({ok:false}));
  if(!response.ok)throw Error(data.error||'Calendar request failed.');
  return data;
}

function buildHoursGrid(hours){
  const grid=$('cal-hours-grid');
  if(!grid)return;
  grid.replaceChildren();
  const h=hours||{};
  for(const [dKey,label] of DAYS){
    const span=Array.isArray(h[dKey])&&h[dKey][0]?h[dKey][0]:null;
    const card=el('div','','hours-day');
    const checkLabel=document.createElement('label');
    checkLabel.className='check-row';
    const cb=document.createElement('input');
    cb.type='checkbox';cb.id='hrs-on-'+dKey;cb.checked=Boolean(span);cb.disabled=demo;
    checkLabel.append(cb,el('span',label));
    const times=el('div','','hours-times');
    const start=document.createElement('input');
    start.type='time';start.id='hrs-start-'+dKey;start.value=span?span[0]:'09:00';start.disabled=demo||!cb.checked;start.setAttribute('aria-label',label+' start time');
    const end=document.createElement('input');
    end.type='time';end.id='hrs-end-'+dKey;end.value=span?span[1]:'17:00';end.disabled=demo||!cb.checked;end.setAttribute('aria-label',label+' end time');
    cb.onchange=()=>{start.disabled=!cb.checked;end.disabled=!cb.checked};
    times.append(start,el('span','to','meta'),end);
    card.append(checkLabel,times);
    grid.append(card);
  }
}

function readHoursGrid(){
  const out={};
  for(const [dKey] of DAYS){
    const on=$('hrs-on-'+dKey)?.checked;
    const s=$('hrs-start-'+dKey)?.value;
    const e=$('hrs-end-'+dKey)?.value;
    out[dKey]=on&&s&&e&&s<e?[[s,e]]:[];
  }
  return out;
}

function renderDiscoverySelects(cfg){
  const gSel=$('cal-google-select');
  if(gSel){
    gSel.replaceChildren();
    gSel.add(new Option(discovered.google.length?'Select a discovered Google calendar…':'Click "Load my calendars" or enter an ID below',''));
    for(const c of discovered.google){
      gSel.add(new Option(c.summary+(c.primary?' (Primary)':'')+(c.timezone?' · '+c.timezone:''),c.id));
    }
    if(cfg.google?.calendar_id)gSel.value=cfg.google.calendar_id;
  }
  const cSel=$('cal-calendly-select');
  if(cSel){
    cSel.replaceChildren();
    cSel.add(new Option(discovered.calendly.length?'Select a discovered Calendly event type…':'Click "Load event types" or enter a URI below',''));
    for(const et of discovered.calendly){
      cSel.add(new Option(et.name+' ('+et.duration+' min)',et.uri));
    }
    if(cfg.calendly?.event_type_uri)cSel.value=cfg.calendly.event_type_uri;
  }
}

function syncProviderVisibility(provider,hasCreds){
  const isGoogle=provider==='google',isCalendly=provider==='calendly';
  $('cal-google-fields').hidden=!isGoogle;
  $('cal-calendly-fields').hidden=!isCalendly;
  $('cal-hours-wrap').hidden=!isGoogle;
  $('cal-form').hidden=!(hasCreds&&(isGoogle||isCalendly));
  $('cal-connect').hidden=!(isGoogle||isCalendly);
  $('cal-connect').textContent=hasCreds?'Reconnect '+(isGoogle?'Google Calendar':'Calendly'):'Connect '+(isGoogle?'Google Calendar':'Calendly');
  $('cal-discover').hidden=!(hasCreds&&(isGoogle||isCalendly));
  $('cal-discover').textContent=isGoogle?'Load my Google calendars':'Load my Calendly event types';
}

function renderCalendar(){
  const panel=$('calendar-panel');
  if(!panel||!calState)return;
  panel.hidden=false;
  const cfg=calState.config||{};
  const state=cfg.connection_state||'disconnected';
  const badge=$('cal-badge');
  badge.textContent=(STATE_LABELS[state]||'Disconnected')+(demo?' (Sample)':'');
  badge.className='badge badge-'+state;

  const providerName=cfg.provider==='google'?'Google Calendar':cfg.provider==='calendly'?'Calendly':'None';
  const statusBits=[
    'Provider: '+providerName,
    cfg.booking_ready?'Live booking ready':'Callback fallback active',
    'Time zone: '+(cfg.timezone||'America/Chicago'),
    'Sync: '+(cfg.last_sync_status||'idle')
  ];
  if(cfg.verified_at)statusBits.push('Verified '+new Date(cfg.verified_at).toLocaleString(undefined,{dateStyle:'short',timeStyle:'short'}));
  $('cal-status').textContent=statusBits.join(' · ');

  const reasonsEl=$('cal-reasons');
  reasonsEl.replaceChildren();
  const reasons=cfg.attention_reasons||[];
  reasonsEl.hidden=!reasons.length;
  for(const r of reasons){
    reasonsEl.append(el('li',REASON_LABELS[r]||r));
  }

  const hasCreds=state!=='disconnected';
  $('cal-provider').value=cfg.provider||'none';
  $('cal-provider').disabled=demo;
  $('cal-connect').disabled=demo;
  $('cal-discover').disabled=demo;
  $('sync-cal').hidden=demo||!hasCreds;
  $('cal-renew').hidden=demo||!(cfg.provider==='google'&&cfg.google?.channel_needs_renewal);
  $('cal-disconnect').hidden=demo||!hasCreds;
  $('cal-save').disabled=demo;
  $('cal-enabled').checked=Boolean(cfg.enabled);
  $('cal-enabled').disabled=demo;
  $('cal-tz').value=cfg.timezone||'America/Chicago';
  $('cal-tz').disabled=demo;
  $('cal-duration').value=cfg.duration_minutes||60;
  $('cal-duration').disabled=demo;
  $('cal-buffer').value=cfg.buffer_minutes||0;
  $('cal-buffer').disabled=demo;
  $('cal-google-id').value=cfg.google?.calendar_id||'';
  $('cal-google-id').disabled=demo;
  $('cal-calendly-uri').value=cfg.calendly?.event_type_uri||'';
  $('cal-calendly-uri').disabled=demo;

  buildHoursGrid(cfg.business_hours);
  renderDiscoverySelects(cfg);
  syncProviderVisibility($('cal-provider').value,hasCreds);

  const list=$('cal-bookings');
  list.replaceChildren();
  const items=calState.bookings||[];
  if(!items.length){
    list.append(el('p','No calendar bookings recorded yet.','panel'));
    return;
  }
  for(const b of items){
    const needsCheck=b.status==='uncertain'||b.sync_status==='needs_reconciliation'||b.sync_status==='conflict_detected';
    const card=el('article','',needsCheck?'urgent':'');
    const top=el('div','','row');
    const when=b.start_utc?new Date(b.start_utc).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short',timeZone:b.timezone||undefined}):'Unconfirmed time';
    top.append(el('h3',b.caller_name||'Caller'),el('span',when,'meta'));
    const badgeText=needsCheck?'Needs review ('+b.status+' / '+b.sync_status+')':(b.status+' · '+b.sync_status);
    card.append(top,el('strong',badgeText),el('p',[b.service_note,b.confirmation_code?'Ref '+b.confirmation_code:null].filter(Boolean).join(' · ')||'Appointment record'));
    if(!demo&&!['cancelled','cancelled_external'].includes(b.status)){
      const tools=el('div','','tools');
      const cancelBtn=el('button','Cancel booking');
      cancelBtn.onclick=async()=>{
        if(busy)return;busy=true;cancelBtn.disabled=true;$('cal-error').textContent='';
        try{await calApi('/api/calendar','POST',{action:'cancel',booking_id:b.id});await loadCalendar()}
        catch(e){$('cal-error').textContent=e.message;cancelBtn.disabled=false}
        finally{busy=false}
      };
      tools.append(cancelBtn);card.append(tools);
    }
    list.append(card);
  }
}

async function loadCalendar(){
  if(demo){
    calState={
      config:{
        provider:'none',enabled:false,connection_state:'disconnected',booking_ready:false,
        attention_reasons:[],timezone:'America/Chicago',duration_minutes:60,buffer_minutes:0,
        last_sync_status:'sample'
      },
      bookings:[{id:'bk_sample',caller_name:'Jordan Lee',service_note:'Sample consultation (preview only)',status:'confirmed',sync_status:'sample',confirmation_code:'SAMPLE01',timezone:'America/Chicago',start_utc:new Date(Date.now()+86400000).toISOString()}]
    };
    const banner=$('cal-banner');
    banner.hidden=false;
    banner.textContent='Sample mode: calendar connections, OAuth, and live booking are disabled.';
    renderCalendar();
    return;
  }
  try{calState=await calApi('/api/calendar','GET');renderCalendar()}
  catch(e){if($('calendar-panel')){$('calendar-panel').hidden=false;$('cal-error').textContent=e.message}}
}

function showOAuthReturnBanner(){
  const oauthStatus=query.get('oauth');
  if(!oauthStatus||demo)return;
  const prov=query.get('provider')||'calendar';
  const reason=query.get('reason')||'';
  const banner=$('cal-banner');
  banner.hidden=false;
  if(oauthStatus==='authorized'){
    banner.textContent='Authorization received for '+prov+'. Next: select your calendar/event type, confirm time zone and availability, then click Save & verify connection.';
  }else if(oauthStatus==='denied'){
    banner.textContent='Connection cancelled at '+prov+'. No changes were saved; calls remain on callback fallback.';
  }else{
    banner.textContent='Could not complete '+prov+' connection'+(reason?' ('+reason+')':'')+'. Calls remain on callback fallback.';
  }
  history.replaceState(null,'','/inbox');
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
    if(!c.notified&&(c.notify_status==='uncertain'||c.notify_status==='failed')){
      const alertRow=el('p',c.notify_status==='uncertain'?'Email alert status uncertain — verify in your email before relying on it.':'Email alert failed to deliver.', 'meta');
      alertRow.setAttribute('role','status');
      box.append(alertRow);
    }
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
    tools.append(change);
    if(!demo&&!c.notified&&(c.notify_status==='uncertain'||c.notify_status==='failed')){
      const ack=el('button','Acknowledge alert');
      ack.onclick=async()=>{
        if(busy)return;busy=true;ack.disabled=true;$('error').textContent='';
        try{await request('POST',{call:c.id,acknowledge_alert:true});c.notified=true;c.notify_status='sent';render()}
        catch(e){$('error').textContent=e.message;ack.disabled=false}
        finally{busy=false}
      };
      tools.append(ack);
    }
    box.append(tools);$('list').append(box);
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
    if(!append)await loadCalendar();
  }catch(e){$('message').textContent=key?'Inbox unavailable.':'Private link required.';$('error').textContent=e.message;if(key)$('filters').hidden=false}
  finally{busy=false}
}

document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>{mode=b.dataset.mode;render()});
$('refresh').onclick=()=>load();$('more').onclick=()=>load(true);

$('cal-provider').onchange=()=>{
  const p=$('cal-provider').value;
  const hasCreds=calState?.config?.provider===p&&calState?.config?.connection_state!=='disconnected';
  syncProviderVisibility(p,hasCreds);
};
$('cal-google-select').onchange=()=>{if($('cal-google-select').value)$('cal-google-id').value=$('cal-google-select').value};
$('cal-calendly-select').onchange=()=>{if($('cal-calendly-select').value)$('cal-calendly-uri').value=$('cal-calendly-select').value};

$('cal-connect').onclick=async()=>{
  if(demo||busy)return;
  const provider=$('cal-provider').value;
  if(!['google','calendly'].includes(provider))return;
  busy=true;$('cal-connect').disabled=true;$('cal-error').textContent='';
  try{
    const res=await calApi('/api/calendar-oauth','POST',{action:'start',provider});
    if(res.authorize_url)location.assign(res.authorize_url);
  }catch(e){$('cal-error').textContent=e.message;$('cal-connect').disabled=false}
  finally{busy=false}
};

$('cal-discover').onclick=async()=>{
  if(demo||busy)return;
  busy=true;$('cal-discover').disabled=true;$('cal-error').textContent='';
  try{
    const res=await calApi('/api/calendar','POST',{action:'discover'});
    if(res.provider==='google')discovered.google=res.calendars||[];
    if(res.provider==='calendly')discovered.calendly=res.event_types||[];
    if(res.config&&calState)calState.config=res.config;
    renderCalendar();
  }catch(e){$('cal-error').textContent=e.message}
  finally{busy=false;$('cal-discover').disabled=false}
};

$('cal-form').onsubmit=async e=>{
  e.preventDefault();
  if(demo||busy)return;
  const provider=$('cal-provider').value;
  const payload={
    action:'configure',
    provider,
    enabled:$('cal-enabled').checked,
    timezone:$('cal-tz').value.trim(),
    duration_minutes:Number($('cal-duration').value)||60,
    buffer_minutes:Number($('cal-buffer').value)||0,
    verify:true
  };
  if(provider==='google'){
    payload.business_hours=readHoursGrid();
    payload.google={calendar_id:$('cal-google-id').value.trim()};
  }else if(provider==='calendly'){
    payload.calendly={event_type_uri:$('cal-calendly-uri').value.trim()};
  }
  busy=true;$('cal-save').disabled=true;$('cal-error').textContent='';
  try{
    const res=await calApi('/api/calendar','POST',payload);
    if(res.config&&calState)calState.config=res.config;
    $('cal-banner').hidden=false;
    $('cal-banner').textContent=res.verified
      ?'Settings saved and verified against '+provider+'.'
      :'Settings saved, but verification did not pass'+(res.error?' ('+res.error+')':'')+'. Live booking remains off until verified.';
    renderCalendar();
  }catch(e){$('cal-error').textContent=e.message}
  finally{busy=false;$('cal-save').disabled=false}
};

$('sync-cal').onclick=async()=>{
  if(demo||busy)return;busy=true;$('sync-cal').disabled=true;$('cal-error').textContent='';
  try{await calApi('/api/calendar','POST',{action:'sync'});await loadCalendar()}
  catch(e){$('cal-error').textContent=e.message}
  finally{busy=false;$('sync-cal').disabled=false}
};

$('cal-renew').onclick=async()=>{
  if(demo||busy)return;busy=true;$('cal-renew').disabled=true;$('cal-error').textContent='';
  try{await calApi('/api/calendar','POST',{action:'renew_channel'});await loadCalendar()}
  catch(e){$('cal-error').textContent=e.message}
  finally{busy=false;$('cal-renew').disabled=false}
};

$('cal-disconnect').onclick=async()=>{
  if(demo||busy)return;
  if(!confirm('Disconnect your calendar and revoke stored access? Existing appointment records stay for reference, and calls will return to callback fallback.'))return;
  busy=true;$('cal-disconnect').disabled=true;$('cal-error').textContent='';
  try{
    await calApi('/api/calendar','POST',{action:'disconnect'});
    discovered={google:[],calendly:[]};
    $('cal-banner').hidden=false;
    $('cal-banner').textContent='Calendar disconnected. Calls now use callback fallback.';
    await loadCalendar();
  }catch(e){$('cal-error').textContent=e.message}
  finally{busy=false;$('cal-disconnect').disabled=false}
};

if(demo){
  $('demo').hidden=false;$('refresh').hidden=true;
  $('business').textContent='Lakeview Heating & Air';
  records=[['Teresa M.','AC stopped cooling. Please call before the afternoon.',true,false],['Marcus R.','Asked about replacing the upstairs unit.',false,false],['Dana G.','Spring maintenance visit.',false,true]].map(([caller_name,need,urgent,handled],i)=>({caller_name,need,urgent,handled,received:new Date(Date.now()-(i+1)*900000).toISOString()}));
  render();loadCalendar();
}else if(key){
  $('exit').textContent='Sign out';$('exit').href='/';$('exit').onclick=signOut;
  window.addEventListener('pageshow',event=>{if(event.persisted)location.reload()});
  showOAuthReturnBanner();
  load();
}else{
  $('message').textContent='Open the private link provided during setup to view your business calls.';
  const a=el('a','Try the sample inbox');a.href='/inbox?demo';$('list').append(a);
}
// Switching owner links in an already open tab can be a fragment-only navigation.
window.addEventListener('hashchange',()=>{
  if(new URLSearchParams(location.hash.slice(1)).has('k')){signOut();location.reload()}
});
