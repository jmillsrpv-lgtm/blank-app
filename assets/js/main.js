/* ZERØ POINT ØS — launch site behaviour */
(function () {
  'use strict';

  var reducedMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  var reduced = reducedMQ.matches;
  var fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  /* ---------------------------------------------------------------
     Opening sequence — inline, muted, never a blocking splash.
     Primary: the master Firefly video. Fallback: the real frames
     extracted from it, played in order. Poster covers both.
     --------------------------------------------------------------- */
  function initOpening() {
    var stage = document.querySelector('[data-cinema]');
    if (!stage) return;

    var video  = stage.querySelector('video');
    var frames = Array.prototype.slice.call(stage.querySelectorAll('.seqframe'));
    var playBtn = document.querySelector('[data-play]');
    var timer = null, idx = 0, usingFrames = false;

    function showFrame(i) {
      frames.forEach(function (f, n) { f.classList.toggle('on', n === i); });
    }
    function stopFrames() { if (timer) { clearInterval(timer); timer = null; } }

    /* Only ever used if the video genuinely cannot play. */
    function runFrames() {
      if (usingFrames || !frames.length) return;
      usingFrames = true;
      frames.forEach(function (f) {
        if (!f.getAttribute('src') && f.dataset.src) f.src = f.dataset.src;
      });
      if (video) video.style.display = 'none';
      if (playBtn) playBtn.hidden = true;
      stopFrames();
      if (reduced) { showFrame(frames.length - 1); return; }
      idx = 0; showFrame(0);
      timer = setInterval(function () {
        idx += 1;
        if (idx >= frames.length - 1) { idx = frames.length - 1; stopFrames(); }
        showFrame(idx);
      }, 1100);
    }

    /* After the opening plays once, hold on its last frame and turn the
       compass dial slowly. The dial is a crop of that exact last frame,
       laid over the video at the same spot, so the hand-off is seamless. */
    var DIAL = { src: '/assets/media/hero-dial.webp', w: 720, h: 1280, cx: 357, cy: 556, r: 230 };
    var dial = null;
    function placeDial() {
      if (!dial || !video) return;
      var W = stage.clientWidth, H = stage.clientHeight;
      if (!W || !H) return;
      var k = Math.max(W / DIAL.w, H / DIAL.h);
      var pos = (getComputedStyle(video).objectPosition || '50% 50%').split(' ');
      var px = parseFloat(pos[0]) / 100, py = parseFloat(pos[1] || pos[0]) / 100;
      if (isNaN(px)) px = 0.5; if (isNaN(py)) py = 0.5;
      var ox = (W - DIAL.w * k) * px, oy = (H - DIAL.h * k) * py;
      var d = DIAL.r * 2 * k;
      dial.style.width = d + 'px';
      dial.style.height = d + 'px';
      dial.style.left = (ox + (DIAL.cx - DIAL.r) * k) + 'px';
      dial.style.top = (oy + (DIAL.cy - DIAL.r) * k) + 'px';
    }
    function holdOnCompass() {
      if (dial || usingFrames || reduced) return;
      dial = document.createElement('div');
      dial.className = 'hero-dial';
      dial.setAttribute('aria-hidden', 'true');
      var img = new Image();
      img.alt = '';
      img.decoding = 'async';
      img.onload = function () {
        placeDial();
        requestAnimationFrame(function () { dial.classList.add('on'); });
      };
      img.src = DIAL.src;
      dial.appendChild(img);
      stage.appendChild(dial);
      window.addEventListener('resize', placeDial, { passive: true });
    }

    function offerPlay() {
      if (!playBtn || usingFrames) return;
      playBtn.hidden = false;
    }

    function tryPlay() {
      if (!video) return;
      var p;
      try { p = video.play(); } catch (e) { offerPlay(); return; }
      if (p && typeof p.then === 'function') {
        p.then(function () {
          if (playBtn) playBtn.hidden = true;
        })['catch'](function () {
          /* Autoplay refused (Low Power Mode, data saver, policy).
             The poster still shows — offer a one-tap start rather than
             silently falling back to a slideshow. */
          offerPlay();
        });
      }
    }

    if (!video) { runFrames(); return; }

    video.loop = false;
    video.removeAttribute('loop');
    video.addEventListener('ended', holdOnCompass);

    /* Fall back only on a real failure, never on a slow connection:
       the poster covers the wait. */
    video.addEventListener('error', runFrames);
    stage.querySelectorAll('source').forEach(function (src) {
      src.addEventListener('error', runFrames);
    });

    if (reduced) {
      /* Respect the setting: do not start motion unasked, but never leave
         it as a dead end — one tap plays it. */
      video.removeAttribute('autoplay');
      video.autoplay = false;
      try { video.pause(); } catch (e) {}
      offerPlay();
    } else {
      tryPlay();
      /* Safari sometimes resolves play() but stays paused until the tab
         is interacted with or becomes visible. */
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && video.paused && !usingFrames && !reduced) tryPlay();
      });
    }

    if (playBtn) {
      playBtn.addEventListener('click', function () {
        playBtn.hidden = true;
        video.loop = false;
        try { video.currentTime = 0; } catch (e) {}
        var p = video.play();
        if (p && typeof p.catch === 'function') p['catch'](function () { runFrames(); });
      });
    }
  }

  /* ---------------------------------------------------------------
     Header is transparent over the opening video, solid once scrolled.
     --------------------------------------------------------------- */
  function initHeader() {
    var hdr = document.querySelector('.site-header');
    var hero = document.querySelector('.hero');
    if (!hdr || !hero) return;
    var ticking = false;
    function update() {
      ticking = false;
      hdr.classList.toggle('stuck', window.scrollY > 40);
    }
    window.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    }, { passive: true });
    update();
  }

  /* ---------------------------------------------------------------
     Ecosystem navigator -> showcase panels.
     A real tablist: arrow keys, Home/End, roving tabindex, deep links.
     --------------------------------------------------------------- */
  function initNavigator() {
    var list = document.querySelector('[data-tablist]');
    if (!list) return;

    var tabs = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
    var panels = tabs.map(function (t) { return document.getElementById(t.getAttribute('aria-controls')); });

    function select(i, focus, push) {
      if (i < 0 || i >= tabs.length) return;
      tabs.forEach(function (t, n) {
        var on = n === i;
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.setAttribute('tabindex', on ? '0' : '-1');
        if (!panels[n]) return;
        panels[n].hidden = !on;
        /* Reveal animations run on IntersectionObserver, which never fires
           for content inside a panel that was display:none when observed.
           Reveal the newly shown panel's contents directly. */
        if (on) {
          if (panels[n].classList.contains('rv')) panels[n].classList.add('in');
          Array.prototype.forEach.call(panels[n].querySelectorAll('.rv'), function (el) {
            el.style.transitionDelay = '0s';
            el.classList.add('in');
          });
        }
      });
      if (focus) tabs[i].focus();
      if (push) {
        var slug = tabs[i].getAttribute('data-slug');
        if (slug && history.replaceState) history.replaceState(null, '', '#' + slug);
      }
    }

    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () { select(i, false, true); });
      tab.addEventListener('keydown', function (e) {
        var n = null;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (i + 1) % tabs.length;
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') n = 0;
        else if (e.key === 'End') n = tabs.length - 1;
        if (n !== null) { e.preventDefault(); select(n, true, true); }
      });
    });

    function fromHash() {
      var h = (location.hash || '').replace('#', '');
      if (!h) return false;
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i].getAttribute('data-slug') === h) { select(i, false, false); return true; }
      }
      return false;
    }

    if (!fromHash()) select(0, false, false);
    window.addEventListener('hashchange', fromHash);

    /* Links elsewhere on the page that open a showcase panel. */
    document.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('a[data-product]') : null;
      if (!a) return;
      var slug = a.getAttribute('data-product');
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i].getAttribute('data-slug') === slug) { select(i, false, true); break; }
      }
    });
  }

  /* ---------------------------------------------------------------
     Scroll-triggered reveals, staggered within a group.
     --------------------------------------------------------------- */
  function initReveal() {
    var items = Array.prototype.slice.call(document.querySelectorAll('.rv'));
    if (!items.length) return;

    if (reduced || !('IntersectionObserver' in window)) {
      items.forEach(function (el) { el.classList.add('in'); });
      return;
    }

    /* Children of a staggered group come in one after another. */
    Array.prototype.forEach.call(document.querySelectorAll('[data-stagger]'), function (group) {
      var kids = Array.prototype.filter.call(group.children, function (c) {
        return c.classList && c.classList.contains('rv');
      });
      kids.forEach(function (el, n) { el.style.transitionDelay = Math.min(n * 90, 450) + 'ms'; });
    });

    var pending = items.slice();

    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { reveal(en.target); }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });

    function reveal(el) {
      el.classList.add('in');
      io.unobserve(el);
      var i = pending.indexOf(el);
      if (i > -1) pending.splice(i, 1);
      if (!pending.length) window.removeEventListener('scroll', onScroll);
    }

    /* Safety net: a fast flick-scroll can outrun the observer callback and
       leave content stranded at opacity 0. After scrolling settles, reveal
       anything that has already reached the viewport regardless. */
    var sweeping = false;
    function sweep() {
      sweeping = false;
      var h = window.innerHeight || 0;
      pending.slice().forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.top < h && r.bottom > -h) reveal(el);
      });
    }
    function onScroll() {
      if (sweeping) return;
      sweeping = true;
      requestAnimationFrame(sweep);
    }
    window.addEventListener('scroll', onScroll, { passive: true });

    items.forEach(function (el) { io.observe(el); });
  }

  /* ---------------------------------------------------------------
     Pointer-reactive surfaces: cursor-tracking glow and a subtle tilt.
     Skipped entirely for touch and reduced-motion.
     --------------------------------------------------------------- */
  function initPointer() {
    if (reduced || !fine) return;
    var nodes = Array.prototype.slice.call(document.querySelectorAll('[data-react]'));
    if (!nodes.length) return;

    nodes.forEach(function (el) {
      var raf = null, mx = 50, my = 50, rx = 0, ry = 0;
      var tilts = el.hasAttribute('data-tilt');
      var max = parseFloat(el.getAttribute('data-tilt')) || 4;

      function paint() {
        raf = null;
        el.style.setProperty('--mx', mx + '%');
        el.style.setProperty('--my', my + '%');
        if (tilts) {
          el.style.setProperty('--rx', rx.toFixed(2) + 'deg');
          el.style.setProperty('--ry', ry.toFixed(2) + 'deg');
        }
      }

      el.addEventListener('pointermove', function (e) {
        if (e.pointerType !== 'mouse') return;
        var r = el.getBoundingClientRect();
        if (!r.width || !r.height) return;
        var px = (e.clientX - r.left) / r.width;
        var py = (e.clientY - r.top) / r.height;
        mx = px * 100; my = py * 100;
        rx = (0.5 - py) * 2 * max;
        ry = (px - 0.5) * 2 * max;
        if (tilts) el.classList.add('tilt-on');
        if (!raf) raf = requestAnimationFrame(paint);
      });

      el.addEventListener('pointerleave', function () {
        rx = 0; ry = 0;
        el.classList.remove('tilt-on');
        if (!raf) raf = requestAnimationFrame(paint);
      });
    });
  }

  /* ---------------------------------------------------------------
     Enquiry forms.
     POST to /api/lead, which delivers by email. If that is not
     configured or fails, fall back to a pre-filled mail client.
     Nothing ever reports success that was not actually accepted.
     --------------------------------------------------------------- */
  function initForms() {
    Array.prototype.forEach.call(document.querySelectorAll('form[data-mailto]'), function (form) {
      var status = form.querySelector('.form-status');
      var submit = form.querySelector('[type="submit"]');
      var to = form.getAttribute('data-mailto');

      function say(msg, state) {
        if (!status) return;
        status.textContent = msg;
        if (state) status.setAttribute('data-state', state);
        else status.removeAttribute('data-state');
      }

      function collect() {
        var data = { kind: form.getAttribute('data-kind') || 'enquiry' };
        var lines = [];
        Array.prototype.forEach.call(form.elements, function (el) {
          if (!el.name || el.type === 'submit') return;
          data[el.name] = el.value;
          if (el.name === 'company') return; /* honeypot */
          var label = el.id ? form.querySelector('label[for="' + el.id + '"]') : null;
          lines.push((label ? label.textContent.trim() : el.name) + ': ' + (el.value || '—'));
        });
        return { data: data, lines: lines };
      }

      function mailtoFallback(lines) {
        window.location.href = 'mailto:' + to +
          '?subject=' + encodeURIComponent(form.getAttribute('data-subject') || 'Website enquiry') +
          '&body=' + encodeURIComponent(lines.join('\n'));
        say('Opening your email app with this message ready to send to ' + to + '.');
      }

      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!form.reportValidity()) return;
        var c = collect();

        if (!window.fetch) { mailtoFallback(c.lines); return; }
        say('Sending…');
        if (submit) submit.disabled = true;

        window.fetch('/api/lead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(c.data)
        }).then(function (r) {
          if (r && r.ok) {
            form.reset();
            say('Sent. We have your request and will reply to the address you gave.');
          } else {
            mailtoFallback(c.lines);
          }
        })['catch'](function () {
          mailtoFallback(c.lines);
        }).then(function () {
          if (submit) submit.disabled = false;
        });
      });
    });
  }

  /* ---------------------------------------------------------------
     Presale and plan CTAs preselect the matching option on the
     early-access form, so the request says which plan they want.
     --------------------------------------------------------------- */
  function initPlanPrefill() {
    document.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('[data-plan]') : null;
      if (!a) return;
      var want = a.getAttribute('data-plan');
      var sel = document.getElementById('ea-plan');
      if (!sel) return;
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === want) { sel.selectedIndex = i; break; }
      }
    });
  }

  /* ---------------------------------------------------------------
     Product screen recordings.
     preload="none" so nothing downloads until a clip is actually
     reached; it plays while on screen and pauses when it leaves, so a
     phone is not decoding video it cannot see. Reduced motion gets the
     poster and a one-tap play rather than a dead frame.
     --------------------------------------------------------------- */
  function initClips() {
    var clips = Array.prototype.slice.call(document.querySelectorAll('[data-clip]'));
    if (!clips.length) return;

    clips.forEach(function (v) {
      var btn = v.parentNode.querySelector('[data-clip-play]');

      function offer() { if (btn) btn.hidden = false; }
      function start() {
        var p = v.play();
        if (p && typeof p.then === 'function') {
          p.then(function () { if (btn) btn.hidden = true; })['catch'](offer);
        }
      }
      if (btn) {
        btn.addEventListener('click', function () { btn.hidden = true; start(); });
      }
      if (reduced) { offer(); return; }

      if (!('IntersectionObserver' in window)) { start(); return; }
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) { start(); }
          else if (!v.paused) { v.pause(); }
        });
      }, { threshold: 0.35 });
      io.observe(v);
    });
  }

  /* ---------------------------------------------------------------
     Dated offer copy.
     A deadline hard-coded into a static page becomes a false scarcity
     claim the morning after it passes. Anything inside a [data-deadline]
     block marked [data-dl-only] is withdrawn once that moment is past,
     and the [data-dl-past] wording takes its place, so the page can
     never advertise a deadline that has already gone.
     --------------------------------------------------------------- */
  function initDeadline() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-deadline]'), function (host) {
      var when = Date.parse(host.getAttribute('data-deadline'));
      if (isNaN(when) || Date.now() < when) return;
      host.setAttribute('data-expired', '');
      Array.prototype.forEach.call(host.querySelectorAll('[data-dl-only]'), function (el) { el.hidden = true; });
      Array.prototype.forEach.call(host.querySelectorAll('[data-dl-past]'), function (el) { el.hidden = false; });
    });
  }

  /* ---------------------------------------------------------------
     Mark the current page in the nav
     --------------------------------------------------------------- */
  function initNav() {
    var here = location.pathname.replace(/\/index\.html$/, '/').replace(/\/$/, '') || '/';
    Array.prototype.forEach.call(document.querySelectorAll('[data-nav] a'), function (a) {
      var href = a.getAttribute('href') || '';
      if (href.charAt(0) === '#' || href.indexOf('#') === 0) return;
      var path = href.split('#')[0].replace(/\.html$/, '').replace(/^\./, '').replace(/\/$/, '') || '/';
      if (path === here && !(here === '/' && href.indexOf('#') > -1)) {
        a.setAttribute('aria-current', 'page');
      }
    });
  }

  /* Inline links that jump the reader to another product tab. */
  function initTabJump() {
    document.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-goto-tab]') : null;
      if (!b) return;
      var tab = document.getElementById(b.getAttribute('data-goto-tab'));
      if (!tab) return;
      tab.click();
      tab.focus();
      tab.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
    });
  }

  /* ------------------------------------------------------------
     TEMPORARY Square pay option. Remove after the first Stripe sales.
     To turn it on: paste Jake's real Square payment link below.
     Until then the "Pay with Square" buttons show on previews only,
     never on the live site, so nobody hits a dead button.
     ------------------------------------------------------------ */
  var SQUARE_PAY_URL = 'SQUARE_LINK_GOES_HERE';
  function initSquarePay() {
    var real = /^https:\/\//.test(SQUARE_PAY_URL);
    var preview = /^zero-point-os-launch-[a-z0-9-]+-rpv3\.vercel\.app$/.test(location.hostname) && location.hostname !== 'zero-point-os-launch-rpv3.vercel.app';
    Array.prototype.forEach.call(document.querySelectorAll('[data-square-pay]'), function (a) {
      if (real) { a.href = SQUARE_PAY_URL; a.hidden = false; return; }
      if (preview) { a.hidden = false; a.title = 'Preview only: Square link not added yet'; a.addEventListener('click', function (e) { e.preventDefault(); }); }
    });
  }

  function boot() {
    initSquarePay();
    initOpening();
    initHeader();
    initNavigator();
    initReveal();
    initPointer();
    initForms();
    initPlanPrefill();
    initDeadline();
    initClips();
    initNav();
    initTabJump();
    document.documentElement.classList.add('js-ready');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
