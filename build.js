// Builds the static site into dist/.
// - Puts the brand name from brand.json on every page ({{BRAND}}).
// - Adds the Meta and TikTok pixels ONLY when META_PIXEL_ID / TIKTOK_PIXEL_ID are set
//   on the Vercel project. With no IDs, nothing is added and nothing is tracked.
const fs = require('fs');
const path = require('path');
const brand = JSON.parse(fs.readFileSync(path.join(__dirname, 'brand.json'), 'utf8')).name;
const meta = (process.env.META_PIXEL_ID || '').replace(/[^0-9]/g, '');
const tiktok = (process.env.TIKTOK_PIXEL_ID || '').replace(/[^A-Za-z0-9]/g, '');

let pixels = '';
if (meta) {
  pixels += `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${meta}');fbq('track','PageView');</script>\n`;
}
if (tiktok) {
  pixels += `<script>!function(w,d,t){w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e},ttq.load=function(e,n){var i="https://analytics.tiktok.com/i18n/pixel/events.js";ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=i,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};var o=document.createElement("script");o.type="text/javascript",o.async=!0,o.src=i+"?sdkid="+e+"&lib="+t;var a=document.getElementsByTagName("script")[0];a.parentNode.insertBefore(o,a)};ttq.load('${tiktok}');ttq.page();}(window,document,'ttq');</script>\n`;
}

const src = path.join(__dirname, 'src');
const out = path.join(__dirname, 'dist');
fs.rmSync(out, { recursive: true, force: true });
(function copy(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const f of fs.readdirSync(from)) {
    const a = path.join(from, f), b = path.join(to, f);
    if (fs.statSync(a).isDirectory()) { copy(a, b); continue; }
    if (/\.(html|js|css|xml|txt|webmanifest|svg)$/.test(f)) {
      let s = fs.readFileSync(a, 'utf8').split('{{BRAND}}').join(brand);
      if (f.endsWith('.html')) s = s.replace('<!--PIXELS-->', pixels);
      fs.writeFileSync(b, s);
    } else fs.copyFileSync(a, b);
  }
})(src, out);
console.log('built', brand, meta ? 'meta-pixel' : 'no-meta-pixel', tiktok ? 'tiktok-pixel' : 'no-tiktok-pixel');

if (require('./lib/preview')()) {
  const index = path.join(out, 'index.html');
  const html = fs.readFileSync(index, 'utf8')
    .replace('<head>', '<head><meta name="robots" content="noindex">')
    .replace('Jake will contact you about a test call. No charge or subscription.',
      'Preview only. This form does not submit or save your information.')
    .replace('<form id="signup">', '<form id="signup" data-preview>');
  fs.writeFileSync(index, html);
}
