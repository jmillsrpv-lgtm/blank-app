// A fictional calendar, always isolated from service dispatch and owner accounts.
(function(root){
  const jobs=[
    {name:"Teresa M.",need:"AC blowing warm air",town:"Flowood",line:"My AC is blowing warm air. Can you get someone out to Flowood?"},
    {name:"Chris D.",need:"Heat pump tune-up",town:"Brandon",line:"I'm in Brandon. Can I schedule a tune-up for my heat pump?"},
    {name:"Sam R.",need:"Thermostat repair",town:"Madison",line:"My thermostat won't hold the temperature. Do you cover Madison?"}
  ];
  const times=['9 AM','11 AM','2 PM'];
  function day(now=new Date()){
    const t=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Chicago'}).format(now);
    const d=new Date(t+'T12:00:00Z');
    do{d.setUTCDate(d.getUTCDate()+1)}while([0,6].includes(d.getUTCDay()));
    return d.toISOString().slice(0,10);
  }
  function label(d){return new Date(d+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',weekday:'long',month:'short',day:'numeric'})}
  const api={jobs,times,day,label};
  if(typeof module!=='undefined')module.exports=api;else root.demoHVAC=api;
})(globalThis);
