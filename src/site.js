/* {{BRAND}} site script: business examples, signup forms, pixel events. */
window.ZM_BUSINESSES = [
  { id:'plumbing', label:'Plumbing', biz:'Johnson Plumbing', time:'9:12 PM', who:'Mike R.', ticket:450, unit:'jobs', urgent:true,
    quote:'\u201cMy water heater is leaking all over the garage. Can somebody come out tonight?\u201d',
    asks:'Asked if water is still running, the address and if they can shut the water off', service:'Water heater leaking' },
  { id:'hvac', label:'Heating and AC', biz:'Cool Breeze Heating & Air', time:'7:48 PM', who:'Teresa M.', ticket:380, unit:'jobs', urgent:true,
    quote:'\u201cOur AC quit and it\u2019s 85 degrees in the house. We\u2019ve got a baby here.\u201d',
    asks:'Asked what the unit is doing, how old it is and the address', service:'AC down, house is hot' },
  { id:'electrical', label:'Electrician', biz:'Bright Wire Electric', time:'6:05 PM', who:'Darnell J.', ticket:320, unit:'jobs',
    quote:'\u201cHalf the outlets in my kitchen just went dead. The breaker won\u2019t reset.\u201d',
    asks:'Asked what stopped working, if anything smells like burning and the address', service:'Kitchen outlets dead' },
  { id:'roofing', label:'Roofing', biz:'Top Notch Roofing', time:'10:40 PM', who:'Sandra P.', ticket:900, unit:'jobs', urgent:true,
    quote:'\u201cA tree limb came through the roof in the storm. Water is getting in.\u201d',
    asks:'Asked if water is coming inside, the address and if insurance is involved', service:'Storm damage, roof leak' },
  { id:'contractor', label:'General contractor', biz:'Ridge Line Builders', time:'8:20 PM', who:'Greg H.', ticket:2500, unit:'jobs',
    quote:'\u201cWe want to add a covered back porch. Can somebody come give us a price?\u201d',
    asks:'Asked what they want built, the size, the address and when they want to start', service:'Back porch quote' },
  { id:'landscaping', label:'Lawn and landscaping', biz:'Green Acres Lawn Care', time:'5:55 AM', who:'Chris D.', ticket:160, unit:'jobs',
    quote:'\u201cI need somebody to mow every week. It\u2019s about an acre.\u201d',
    asks:'Asked the yard size, the address and how often', service:'Weekly mowing, 1 acre' },
  { id:'cleaning', label:'Cleaning service', biz:'Sparkle Home Cleaning', time:'10:20 PM', who:'Priya S.', ticket:220, unit:'jobs',
    quote:'\u201cWe\u2019re moving out on the 30th and need a deep clean for the deposit.\u201d',
    asks:'Asked the address, how many rooms and the move-out date', service:'Move-out deep clean' },
  { id:'auto', label:'Auto shop', biz:'Main Street Auto', time:'9:12 PM', who:'Rob K.', ticket:410, unit:'jobs',
    quote:'\u201cMy brakes are grinding pretty bad. How much for new pads?\u201d',
    asks:'Asked the year, make and model, and if it\u2019s safe to drive', service:'Brake job quote' },
  { id:'salon', label:'Salon or barber', biz:'Kayla\u2019s Hair Studio', time:'9:42 PM', who:'Dana R.', ticket:180, unit:'appointments',
    quote:'\u201cHi, I need hair and makeup for six of us on Saturday, March 6. Can you give me a price today?\u201d',
    asks:'Asked how many people, which day and what services', service:'Hair and makeup, party of 6' },
  { id:'dental', label:'Dental or medical office', biz:'Bright Smile Dental', time:'7:30 PM', who:'Andrea L.', ticket:240, unit:'appointments', urgent:true,
    quote:'\u201cI cracked a tooth at dinner and it really hurts. Can someone see me tomorrow?\u201d',
    asks:'Asked if it hurts, how bad, and if they\u2019re already a patient', service:'Cracked tooth, in pain' },
  { id:'law', label:'Law or insurance office', biz:'Hayes Law Group', time:'8:05 PM', who:'Andre W.', ticket:500, unit:'appointments',
    quote:'\u201cI got in a car wreck yesterday and the other driver\u2019s insurance keeps calling me.\u201d',
    asks:'Asked what happened, when, and the best time to call back', service:'Car wreck, new case' },
  { id:'restaurant', label:'Restaurant', biz:'Lucia\u2019s Kitchen', time:'4:15 PM', who:'Mark P.', ticket:320, unit:'reservations',
    quote:'\u201cDo you have a table for 12 next Friday? It\u2019s for my mom\u2019s birthday.\u201d',
    asks:'Asked how many people, what day, what time and any allergies', service:'Table for 12, birthday' },
  { id:'other', label:'Other business', biz:'Your business', time:'8:00 PM', who:'A new customer', ticket:150, unit:'jobs',
    quote:'\u201cHi, I found you online and I need some help. Can somebody call me back?\u201d',
    asks:'Asked the questions you picked during setup', service:'New customer' }
];

(function () {
  var B = window.ZM_BUSINESSES;
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]; }); }
  window.ZM_ESC = esc;

  // business type pickers
  $$('[data-biz-options]').forEach(function (sel) {
    B.forEach(function (b) { var o = document.createElement('option'); o.value = b.label; o.textContent = b.label; sel.appendChild(o); });
  });

  // example tabs
  var tabs = $('.biz-tabs');
  if (tabs) {
    var show = function (i) {
      var b = B[i];
      $$('button', tabs).forEach(function (t, j) { t.setAttribute('aria-selected', String(j === i)); t.tabIndex = j === i ? 0 : -1; });
      $('[data-x="time"]').textContent = b.time;
      $('[data-x="biz"]').textContent = b.biz;
      $('[data-x="who"]').textContent = b.who;
      $('[data-x="quote"]').textContent = b.quote;
      $('[data-x="did"]').innerHTML = [
        ['Answered as ' + b.biz, 0],
        [b.asks, 0],
        ['Wrote down the name, number and what they need: ' + b.service, 0],
        ['Put them on your call-back list' + (b.urgent ? ', marked “call back first”' : ''), 0],
        ['Texts ' + b.who.split(' ')[0] + ' back so they know you got the message', 1],
        ['Books them on your calendar', 1]
      ].map(function (r) {
        return '<li' + (r[1] ? ' class="soon"' : '') + '><span>' + esc(r[0]) +
          (r[1] ? ' <span class="tag tag-soon">Coming</span>' : '') + '</span></li>';
      }).join('');
    };
    B.forEach(function (b, i) {
      if (b.id === 'other') return;
      var t = document.createElement('button');
      t.type = 'button'; t.setAttribute('role', 'tab'); t.textContent = b.label;
      t.addEventListener('click', function () { show(i); });
      t.addEventListener('keydown', function (e) {
        var all = $$('button', tabs), k = all.indexOf(t);
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          var n = (k + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length;
          all[n].click(); all[n].focus();
        }
      });
      tabs.appendChild(t);
    });
    show(0);
  }

  // every email is saved through /api/signup
  function utm() {
    try {
      var q = new URLSearchParams(location.search), o = [];
      ['utm_source','utm_medium','utm_campaign','utm_content','fbclid','ttclid'].forEach(function (k) { if (q.get(k)) o.push(k + '=' + q.get(k)); });
      return o.join('&');
    } catch (_) { return ''; }
  }
  window.ZM_SAVE = function (data) {
    data.page = location.pathname; data.utm = utm();
    return fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      .then(function (r) { return r.ok; }).catch(function () { return false; });
  };
  window.ZM_TRACK = function () {
    try { if (window.fbq) window.fbq('track', 'Lead'); if (window.ttq) window.ttq.track('SubmitForm'); } catch (_) {}
  };
  $$('form[data-signup]').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var sib = f.nextElementSibling;
      var st = sib && sib.classList.contains('status') ? sib : $('.status', f);
      var data = {};
      new FormData(f).forEach(function (v, k) { data[k] = String(v); });
      data.source = f.getAttribute('data-source') || 'site';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test((data.email || '').trim())) {
        st.className = 'status bad'; st.textContent = 'Please type a real email address.';
        $('input[name="email"]', f).focus(); return;
      }
      var btn = $('button[type="submit"]', f); btn.disabled = true;
      st.className = 'status'; st.textContent = 'Saving…';
      window.ZM_SAVE(data).then(function (ok) {
        btn.disabled = false;
        if (ok) {
          st.className = 'status ok'; st.textContent = 'You’re on the list. Jake will reach out soon.'; f.reset();
          window.ZM_TRACK();
        } else {
          st.className = 'status bad'; st.textContent = 'That didn’t save. Please try again in a minute.';
        }
      });
    });
  });
})();
