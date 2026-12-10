/* ZERØ POINT ØS — launch site behaviour */
(function () {
  'use strict';

  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------------------------------------------------------------
     Opening sequence.
     Primary: the master Firefly .mp4 (drop it at assets/media/firefly-master.mp4).
     Fallback: the real frames supplied with the brief, played in source order.
     --------------------------------------------------------------- */
  function initOpening() {
    var stage = document.querySelector('[data-cinema]');
    if (!stage) return;

    var video  = stage.querySelector('video');
    var frames = Array.prototype.slice.call(stage.querySelectorAll('.seqframe'));
    var replay = document.querySelector('[data-replay]');
    var timer  = null;
    var idx    = 0;
    var usingFrames = false;

    function showFrame(i) {
      frames.forEach(function (f, n) { f.classList.toggle('on', n === i); });
    }

    function stopFrames() { if (timer) { clearInterval(timer); timer = null; } }

    function runFrames() {
      if (!frames.length) return;
      usingFrames = true;
      if (video) video.style.display = 'none';
      stopFrames();
      if (reduced) { showFrame(frames.length - 1); return; }
      idx = 0;
      showFrame(0);
      timer = setInterval(function () {
        idx += 1;
        if (idx >= frames.length) { stopFrames(); showFrame(frames.length - 1); return; }
        showFrame(idx);
      }, 1100);
    }

    function restart() {
      if (usingFrames || !video) { runFrames(); return; }
      try { video.currentTime = 0; video.play(); } catch (e) { runFrames(); }
    }

    if (video) {
      // If the master video is absent or unplayable, fall back to the frame sequence.
      video.addEventListener('error', runFrames, { once: true });
      video.addEventListener('stalled', runFrames, { once: true });
      if (reduced) {
        video.removeAttribute('autoplay');
        video.pause();
      } else {
        var p = video.play();
        if (p && typeof p.catch === 'function') p.catch(runFrames);
      }
      // No readable data shortly after load -> fall back.
      setTimeout(function () {
        if (!usingFrames && video.readyState === 0) runFrames();
      }, 1800);
    } else {
      runFrames();
    }

    if (replay) replay.addEventListener('click', restart);
  }

  /* ---------------------------------------------------------------
     Ecosystem compass -> product chapters.
     Nodes are a real tablist: arrow keys, Home/End, Enter/Space, deep links.
     --------------------------------------------------------------- */
  function initCompass() {
    var list = document.querySelector('[data-tablist]');
    if (!list) return;

    var tabs   = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
    var panels = tabs.map(function (t) { return document.getElementById(t.getAttribute('aria-controls')); });

    function select(i, focus, push) {
      if (i < 0 || i >= tabs.length) return;
      tabs.forEach(function (t, n) {
        var on = n === i;
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.setAttribute('tabindex', on ? '0' : '-1');
        if (panels[n]) {
          panels[n].hidden = !on;
          /* Reveal animations are driven by IntersectionObserver, which never
             fires for content inside a panel that was hidden at observe time.
             Reveal the newly shown panel's elements directly. */
          if (on) {
            Array.prototype.forEach.call(panels[n].querySelectorAll('.rv'), function (el) {
              el.classList.add('in');
            });
            if (panels[n].classList.contains('rv')) panels[n].classList.add('in');
          }
        }
      });
      if (focus) tabs[i].focus();
      if (push) {
        var id = tabs[i].dataset.slug;
        if (id && history.replaceState) history.replaceState(null, '', '#' + id);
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

    // Deep link: #deal-compass, #o-sign, #compass-relay, #underdog, #zero-point-os
    function fromHash() {
      var h = (location.hash || '').replace('#', '');
      if (!h) return false;
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i].dataset.slug === h) { select(i, false, false); return true; }
      }
      return false;
    }

    if (!fromHash()) select(0, false, false);
    window.addEventListener('hashchange', fromHash);

    // Links elsewhere on the page that target a product chapter.
    document.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('a[data-product]') : null;
      if (!a) return;
      var slug = a.dataset.product;
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i].dataset.slug === slug) { select(i, false, true); break; }
      }
    });
  }

  /* ---------------------------------------------------------------
     Reveal on scroll
     --------------------------------------------------------------- */
  function initReveal() {
    var items = document.querySelectorAll('.rv');
    if (!items.length) return;
    if (reduced || !('IntersectionObserver' in window)) {
      items.forEach(function (el) { el.classList.add('in'); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    items.forEach(function (el) { io.observe(el); });
  }

  /* ---------------------------------------------------------------
     Enquiry forms.
     No backend is wired yet, so submission composes a real, pre-filled
     message to the published address. Nothing claims to have been sent.
     Swap `endpoint` in for a POST target when one exists.
     --------------------------------------------------------------- */
  function initForms() {
    Array.prototype.forEach.call(document.querySelectorAll('form[data-mailto]'), function (form) {
      var status = form.querySelector('.form-status');
      var submit = form.querySelector('[type="submit"]');
      var to = form.dataset.mailto;

      function collect() {
        var data = { kind: form.dataset.kind || 'enquiry' };
        var lines = [];
        Array.prototype.forEach.call(form.elements, function (el) {
          if (!el.name || el.type === 'submit') return;
          data[el.name] = el.value;
          if (el.name === 'company') return; /* honeypot, not shown to humans */
          var label = form.querySelector('label[for="' + el.id + '"]');
          lines.push((label ? label.textContent.trim() : el.name) + ': ' + (el.value || '—'));
        });
        return { data: data, lines: lines };
      }

      function mailtoFallback(lines) {
        window.location.href = 'mailto:' + to +
          '?subject=' + encodeURIComponent(form.dataset.subject || 'Website enquiry') +
          '&body=' + encodeURIComponent(lines.join('\n'));
        if (status) status.textContent = 'Opening your email app with this message ready to send to ' + to + '.';
      }

      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!form.reportValidity()) return;
        var c = collect();

        if (!window.fetch) { mailtoFallback(c.lines); return; }
        if (status) status.textContent = 'Sending…';
        if (submit) submit.disabled = true;

        window.fetch('/api/lead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(c.data)
        }).then(function (r) {
          if (r && r.ok) {
            form.reset();
            if (status) status.textContent = 'Sent. We have your request and will reply to the address you gave.';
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
     Mark current page in nav
     --------------------------------------------------------------- */
  function initNav() {
    var here = location.pathname.replace(/\/index\.html$/, '/').replace(/\/$/, '') || '/';
    Array.prototype.forEach.call(document.querySelectorAll('[data-nav] a'), function (a) {
      var href = a.getAttribute('href') || '';
      if (href.charAt(0) === '#') return;
      var path = href.replace(/\.html$/, '').replace(/^\./, '').replace(/\/$/, '') || '/';
      if (path === here || (here === '/' && (href === '/' || href === 'index.html'))) {
        a.setAttribute('aria-current', 'page');
      }
    });
  }

  function boot() {
    initOpening();
    initCompass();
    initReveal();
    initForms();
    initNav();
    document.documentElement.classList.add('js-ready');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
