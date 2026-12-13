/* {{BRAND}} owner screen: setup + dashboard with sample numbers until a real line is connected. */
(function () {
  var B = window.ZM_BUSINESSES, esc = window.ZM_ESC;
  var KEY = 'zm_setup_v1';
  var DAYS = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  var PAPER = 'I write it in a notebook', NONE = 'Nothing yet';
  var BOOK = [PAPER, NONE, 'Google Calendar','Outlook calendar','Apple calendar','Calendly','Square Appointments','Vagaro','Booksy','Acuity','OpenTable','Another booking page'];
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function load() { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch (_) { return null; } }
  function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (_) {} }
  function bizById(id) { for (var i = 0; i < B.length; i++) if (B[i].id === id) return B[i]; return B[B.length - 1]; }
  function fmtTime(t) { if (!t) return ''; var p = t.split(':'), h = +p[0], m = p[1]; return ((h % 12) || 12) + (m === '00' ? '' : ':' + m) + (h < 12 ? ' AM' : ' PM'); }
  function money(n) { return '$' + Math.round(n).toLocaleString('en-US'); }

  // what callers say, per business type (made-up samples)
  var CALLS = {
    plumbing: ['Water heater leaking','Toilet won\u2019t stop running','Kitchen sink backed up','Low water pressure','Quote to repipe a house','Outside faucet burst'],
    hvac: ['AC down, house is hot','Heat pump making noise','New unit quote','Yearly tune-up','Thermostat not working','Vents blowing warm air'],
    electrical: ['Kitchen outlets dead','Panel upgrade quote','Ceiling fan install','Lights flickering','EV charger install','Breaker keeps tripping'],
    roofing: ['Storm damage, roof leak','Full roof quote','Missing shingles','Gutter replacement','Insurance inspection','Leak around chimney'],
    contractor: ['Back porch quote','Bathroom remodel','Kitchen remodel price','Garage addition','Fence and deck','Fix rotten siding'],
    landscaping: ['Weekly mowing, 1 acre','Spring cleanup','Tree removal quote','Sod for backyard','Flower beds','Leaf pickup'],
    cleaning: ['Move-out deep clean','Weekly clean, 3 bedrooms','Office cleaning quote','After-party cleanup','Carpet stains','Airbnb turnover'],
    auto: ['Brake job','Check engine light on','Oil change, this week','AC blowing warm','Tire won\u2019t hold air','Inspection sticker'],
    salon: ['Color and cut, first visit','Bridal party of 4','Asked about Sunday walk-ins','Beard trim and line-up','Highlights touch-up','Kids\u2019 cuts for 2'],
    dental: ['Cracked tooth, in pain','New patient cleaning','Asked if you take their insurance','Crown fell off','Teeth whitening','Kid\u2019s first checkup'],
    law: ['Car wreck, new case','Will and trust question','Divorce consult','Got fired, wants advice','New insurance quote','Landlord won\u2019t fix leak'],
    restaurant: ['Table for 12, birthday','Catering for 40 people','Asked if you have gluten free','Table for 2, Friday 7 PM','Private room for a party','Asked about Sunday brunch'],
    other: ['New customer, needs a callback','Price question','Asked your hours','Wants to book a visit','Follow-up on an order','Asked for a quote']
  };
  var NAMES = ['Dana R.','Marcus T.','Linda K.','Teresa M.','Rob K.','Jenny L.','Priya S.','Chris D.','Andre W.','Mark P.','Keisha B.','Tom H.','Rosa G.','Ben F.','Alicia V.','Jamal C.'];
  var COUNTS = { 1: [4, 3, 1], 7: [23, 21, 9], 30: [96, 88, 37] }; // caught, texted, booked

  var state = load();
  var range = 7;

  // ---------- setup ----------
  function buildSetup() {
    var bc = $('#biz-choices'); bc.innerHTML = '';
    B.forEach(function (b) {
      var t = document.createElement('button'); t.type = 'button'; t.textContent = b.label; t.dataset.id = b.id;
      t.setAttribute('aria-pressed', 'false');
      t.addEventListener('click', function () {
        $$('button', bc).forEach(function (x) { x.setAttribute('aria-pressed', String(x === t)); });
        var tk = $('#s-ticket'); if (!tk.dataset.touched) tk.value = b.ticket;
      });
      bc.appendChild(t);
    });
    $('#s-ticket').addEventListener('input', function () { this.dataset.touched = '1'; });
    var dd = $('#days'); dd.innerHTML = '';
    DAYS.forEach(function (d, i) {
      var t = document.createElement('button'); t.type = 'button'; t.textContent = d; t.dataset.day = d;
      t.setAttribute('aria-pressed', String(i < 5));
      t.addEventListener('click', function () { t.setAttribute('aria-pressed', String(t.getAttribute('aria-pressed') !== 'true')); });
      dd.appendChild(t);
    });
    var bk = $('#book-choices'); bk.innerHTML = '';
    BOOK.forEach(function (name) {
      var t = document.createElement('button'); t.type = 'button'; t.textContent = name; t.setAttribute('aria-pressed', 'false');
      t.addEventListener('click', function () {
        $$('button', bk).forEach(function (x) { x.setAttribute('aria-pressed', String(x === t)); });
        $('#book-link-wrap').hidden = name !== 'Another booking page';
        $('#addon').hidden = !(name === PAPER || name === NONE);
      });
      bk.appendChild(t);
    });
    if (state) fillSetup(state);
  }
  function fillSetup(s) {
    $$('#biz-choices button').forEach(function (x) { x.setAttribute('aria-pressed', String(x.dataset.id === s.biz)); });
    $('#s-name').value = s.name || ''; $('#s-ticket').value = s.ticket || ''; $('#s-ticket').dataset.touched = '1';
    $$('#days button').forEach(function (x) { x.setAttribute('aria-pressed', String(s.days.indexOf(x.dataset.day) > -1)); });
    $('#s-open').value = s.open; $('#s-close').value = s.close;
    $$('input[name=mode]').forEach(function (r) { r.checked = r.value === s.mode; });
    $$('#book-choices button').forEach(function (x) { x.setAttribute('aria-pressed', String(x.textContent === s.book)); });
    $('#book-link-wrap').hidden = s.book !== 'Another booking page'; $('#s-booklink').value = s.bookLink || '';
    $('#addon').hidden = !(s.book === PAPER || s.book === NONE); $('#s-addon').checked = !!s.addon;
    $('#s-email').value = s.email || ''; $('#s-cell').value = s.cell || '';
  }

  $('#setup-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var st = $('.setup-go .status');
    var bizBtn = $('#biz-choices button[aria-pressed="true"]');
    var bookBtn = $('#book-choices button[aria-pressed="true"]');
    var email = $('#s-email').value.trim();
    function bad(msg, el) { st.className = 'status bad'; st.textContent = msg; if (el) el.focus(); }
    if (!bizBtn) return bad('Pick what kind of business it is.', $('#biz-choices button'));
    var days = $$('#days button[aria-pressed="true"]').map(function (x) { return x.dataset.day; });
    if (!days.length) return bad('Pick at least one day you’re open.', $('#days button'));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return bad('Please type a real email address.', $('#s-email'));
    var b = bizById(bizBtn.dataset.id);
    var s = {
      biz: b.id, name: $('#s-name').value.trim() || b.biz, ticket: Math.max(1, +$('#s-ticket').value || b.ticket),
      days: days, open: $('#s-open').value || '09:00', close: $('#s-close').value || '17:00',
      mode: ($('input[name=mode]:checked') || {}).value || 'after',
      book: bookBtn ? bookBtn.textContent : NONE, addon: !!$('#s-addon').checked && !$('#addon').hidden, bookLink: $('#s-booklink').value.trim(), email: email, cell: $('#s-cell').value.trim()
    };
    state = s; save(s);
    st.className = 'status'; st.textContent = 'Saving…';
    if (!$('#setup-form [name=website]').value) {
      window.ZM_SAVE({
        email: s.email, business_name: s.name, business_type: b.label, phone: s.cell,
        hours: hoursText(s) + ' · ' + (s.mode === 'after' ? 'answer after close' : 'answer when I don’t pick up'),
        booking_tool: s.book + (s.bookLink ? ' ' + s.bookLink : '') + (s.addon ? ' + wants calendar add-on' : ''), source: 'owner-screen-setup'
      }).then(function (ok) { if (ok) window.ZM_TRACK(); });
    }
    st.textContent = '';
    showDash();
    window.scrollTo(0, 0);
  });

  function hoursText(s) {
    var d = s.days.length === 7 ? 'Every day' : s.days.join(', ');
    return d + ', ' + fmtTime(s.open) + ' to ' + fmtTime(s.close);
  }

  // ---------- dashboard ----------
  function showDash() {
    $('#setup').hidden = true; $('#dash').hidden = false; $('[data-action="edit"]').hidden = false;
    render();
  }
  function showSetup() {
    $('#dash').hidden = true; $('#setup').hidden = false; $('[data-action="edit"]').hidden = true;
    buildSetup();
  }
  $('[data-action="edit"]').addEventListener('click', function () { showSetup(); window.scrollTo(0, 0); });
  $$('.range button').forEach(function (b) {
    b.addEventListener('click', function () {
      range = +b.dataset.range;
      $$('.range button').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      render();
    });
  });

  function render() {
    var s = state, b = bizById(s.biz), c = COUNTS[range];
    var label = range === 1 ? 'last night' : range === 7 ? 'this week' : 'this month';
    $('#dash-type').textContent = b.label;
    $('#dash-h').textContent = s.name;
    $('#dash-sub').textContent = 'Here’s what came in ' + label + ' while you were busy or closed.';
    $('[data-k="caught"]').textContent = c[0];
    $('[data-k="texts"]').textContent = c[1];
    $('[data-k="booked"]').textContent = c[2];
    var unit = b.unit || 'jobs';
    $('[data-k="bookedlabel"]').textContent = unit + ' booked';
    $('[data-k="saved"]').textContent = money(c[2] * s.ticket);
    $('[data-k="savedhow"]').textContent = c[2] + ' ' + unit + ' × ' + money(s.ticket);

    var list = CALLS[s.biz] || CALLS.other, out = [], books = [];
    var show = Math.min(c[0], 6);
    var times = ['9:42 PM','8:15 PM','7:03 PM','6:58 AM','10:20 PM','5:40 PM'];
    for (var i = 0; i < show; i++) {
      var who = NAMES[(i * 3 + s.biz.length) % NAMES.length];
      var what = list[i % list.length];
      var status = i === 0 && b.urgent ? ['hot','Call back first'] : (i % 3 === 1 ? ['ok','Booked'] : (i % 3 === 2 ? ['', 'Call back'] : ['ok','Texted back']));
      if (i === 0 && !b.urgent) status = ['hot','Call back first'];
      out.push('<li><div class="call-row"><span class="call-who">' + esc(who) + '</span><span class="badge ' + status[0] + '">' + esc(status[1]) + '</span></div>' +
        '<span class="call-what">' + esc(what) + '</span><span class="call-time">' + times[i] + (range === 1 ? '' : ' · ' + (i < 2 ? 'Yesterday' : (i + 1) + ' days ago')) + '</span>' +
        '<div class="call-acts"><button type="button" disabled title="Works once your line is connected">Call back</button><button type="button" disabled title="Works once your line is connected">Read the call</button></div></li>');
      if (status[1] === 'Booked') books.push([who, what]);
    }
    $('#calls').innerHTML = out.join('');
    $('#calls-count').textContent = 'Showing ' + show + ' of ' + c[0];
    var slots = ['Tomorrow 10:00 AM','Thu 2:30 PM','Sat 11:00 AM'];
    $('#bookings').innerHTML = books.length ? books.map(function (x, j) {
      return '<li><span>' + esc(x[0]) + ' &middot; ' + esc(x[1]) + '</span><em>' + slots[j % slots.length] + '</em></li>';
    }).join('') : '<li><span>No bookings yet</span></li>';
    var paper = s.book === PAPER || s.book === NONE;
    $('#book-dest').textContent = paper
      ? (s.addon ? 'These go on the simple calendar we keep for you, and we text you each one so you can write it in your notebook.' : 'We text you each one so you can write it in your notebook.')
      : 'These go straight to your ' + s.book + (s.bookLink ? ' (' + s.bookLink + ')' : '') + '.';
    $('#setup-sum').innerHTML =
      '<dt>Business</dt><dd>' + esc(b.label) + '</dd>' +
      '<dt>Open</dt><dd>' + esc(hoursText(s)) + '</dd>' +
      '<dt>Answers</dt><dd>' + (s.mode === 'after' ? 'After you close' : 'Any time you don’t pick up') + '</dd>' +
      '<dt>Bookings</dt><dd>' + esc(s.book) + (s.addon ? ' + calendar add-on' : '') + '</dd>' +
      '<dt>Urgent calls</dt><dd>' + esc(s.cell || 'Add your cell') + '</dd>';
  }

  if (state) showDash(); else showSetup();
})();
