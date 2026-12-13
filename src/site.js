/* {{BRAND}} site script: business examples, signup forms, pixel events. */
window.ZM_BUSINESSES = [
  { id:'salon', label:'Hair salon', biz:'Kayla’s Hair Studio', time:'9:42 PM', who:'Dana R.', ticket:180,
    quote:'“Hi, I need hair and makeup for six of us on Saturday, March 6. Can you give me a price today?”',
    asks:'Asked how many people, which day and what services', service:'Hair and makeup, party of 6' },
  { id:'dental', label:'Dental office', biz:'Bright Smile Dental', time:'7:48 PM', who:'Teresa M.', ticket:240,
    quote:'“I cracked a tooth at dinner and it really hurts. Can someone see me tomorrow?”',
    asks:'Asked if it hurts, how bad, and if she’s a patient already', service:'Cracked tooth, in pain', urgent:true },
  { id:'restaurant', label:'Restaurant', biz:'Lucia’s Kitchen', time:'4:15 PM', who:'Mark P.', ticket:320,
    quote:'“Do you have a table for 12 next Friday? It’s for my mom’s birthday.”',
    asks:'Asked how many people, what day, what time and any allergies', service:'Table for 12, birthday' },
  { id:'law', label:'Law office', biz:'Hayes Law Group', time:'8:05 PM', who:'Andre W.', ticket:500,
    quote:'“I got in a car wreck yesterday and the other driver’s insurance keeps calling me.”',
    asks:'Asked what happened, when, and the best time to call back', service:'Car wreck, new case' },
  { id:'auto', label:'Auto shop', biz:'Main Street Auto', time:'9:12 PM', who:'Rob K.', ticket:410,
    quote:'“My brakes are grinding pretty bad. How much for new pads?”',
    asks:'Asked the year, make and model, and if it’s safe to drive', service:'Brake job quote' },
  { id:'pets', label:'Pet groomer', biz:'Pawsh Grooming', time:'6:30 AM', who:'Jenny L.', ticket:90,
    quote:'“My golden retriever needs a bath and nail trim before Thanksgiving.”',
    asks:'Asked the breed, size and when she wants to come in', service:'Bath and nails, large dog' },
  { id:'cleaning', label:'Cleaning service', biz:'Sparkle Home Cleaning', time:'10:20 PM', who:'Priya S.', ticket:220,
    quote:'“We’re moving out on the 30th and need a deep clean for the deposit.”',
    asks:'Asked the address, how many rooms and the move-out date', service:'Move-out deep clean' },
  { id:'gym', label:'Gym or studio', biz:'Iron Oak Fitness', time:'5:55 AM', who:'Chris D.', ticket:120,
    quote:'“Do you have a free trial? I want to come in this week.”',
    asks:'Asked what they want to work on and what days work', service:'Free trial class' },
  { id:'other', label:'Other', biz:'Your business', time:'8:00 PM', who:'A new customer', ticket:150,
    quote:'“Hi, I found you online and I need some help. Can somebody call me back?”',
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
