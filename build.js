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

const PREVIEW_META = '<meta name="robots" content="noindex,nofollow">';
const PREVIEW_BANNER =
  '<div class="preview-banner" role="status" data-preview-notice style="background:#fff3cd;color:#1f2328;border-bottom:1px solid #d4a72c;padding:8px 14px;font:600 13px/1.4 system-ui,sans-serif;text-align:center">Preview only — live APIs and form submissions are disabled.</div>';
const PREVIEW_FORM_NOTICE =
  '<p id="pilot-note" data-preview-notice>Preview only. This form does not submit or save your information.</p>';

function applyPreviewHtml(filename, html) {
  let out = String(html);
  // 1. Guarantee noindex on every HTML page, whether or not <head> is explicit.
  if (!/<meta\s[^>]*name=["']robots["']/i.test(out)) {
    if (/<head\b[^>]*>/i.test(out)) {
      out = out.replace(/<head\b[^>]*>/i, (m) => m + PREVIEW_META);
    } else if (/<html\b[^>]*>/i.test(out)) {
      out = out.replace(/<html\b[^>]*>/i, (m) => m + PREVIEW_META);
    } else {
      out = PREVIEW_META + out;
    }
  }
  // 2. Inject visible preview banner on pages without one yet.
  if (!out.includes("data-preview-notice")) {
    if (/<body\b[^>]*>/i.test(out)) {
      out = out.replace(/<body\b[^>]*>/i, (m) => m + PREVIEW_BANNER);
    } else if (/<article\b[^>]*>/i.test(out)) {
      out = out.replace(/<article\b[^>]*>/i, (m) => PREVIEW_BANNER + m);
    }
  }
  // 3. On signup form pages, mark #signup with data-preview and replace/inject notice regardless of copy edits.
  if (/<form\b[^>]*\bid=["']signup["']/i.test(out)) {
    out = out.replace(/<form\b([^>]*\bid=["']signup["'][^>]*)>/i, (full, attrs) =>
      /\bdata-preview\b/i.test(attrs) ? full : `<form${attrs} data-preview>`,
    );
    if (/<p\b[^>]*\bid=["']pilot-note["'][^>]*>[\s\S]*?<\/p>/i.test(out)) {
      out = out.replace(
        /<p\b[^>]*\bid=["']pilot-note["'][^>]*>[\s\S]*?<\/p>/i,
        PREVIEW_FORM_NOTICE,
      );
    } else {
      out = out.replace(
        /<form\b[^>]*\bid=["']signup["'][^>]*>/i,
        (m) => PREVIEW_FORM_NOTICE + "\n      " + m,
      );
    }
  }
  if (filename === "index.html") {
    if (
      !/<meta\s[^>]*name=["']robots["'][^>]*noindex/i.test(out) ||
      !out.includes("data-preview-notice") ||
      !/<form\b[^>]*\bid=["']signup["'][^>]*\bdata-preview\b/i.test(out)
    ) {
      throw new Error("Preview build failed to inject required noindex, preview notice, or form data-preview.");
    }
  }
  return out;
}

function build({ outDir = path.join(__dirname, "dist"), preview = require("./lib/preview")() } = {}) {
  const src = path.join(__dirname, "src");
  fs.rmSync(outDir, { recursive: true, force: true });
  (function copy(from, to) {
    fs.mkdirSync(to, { recursive: true });
    for (const f of fs.readdirSync(from)) {
      const a = path.join(from, f), b = path.join(to, f);
      if (fs.statSync(a).isDirectory()) { copy(a, b); continue; }
      if (/\.(html|js|css|xml|txt|webmanifest|svg)$/.test(f)) {
        let s = fs.readFileSync(a, "utf8").split("{{BRAND}}").join(brand);
        if (f.endsWith(".html")) {
          s = s.replace("<!--PIXELS-->", preview ? "" : pixels);
          if (preview) s = applyPreviewHtml(f, s);
        }
        fs.writeFileSync(b, s);
      } else fs.copyFileSync(a, b);
    }
  })(src, outDir);
  return { brand, meta: !preview && Boolean(meta), tiktok: !preview && Boolean(tiktok), preview };
}

if (require.main === module) {
  const res = build();
  console.log(
    "built",
    res.brand,
    res.meta ? "meta-pixel" : "no-meta-pixel",
    res.tiktok ? "tiktok-pixel" : "no-tiktok-pixel",
    res.preview ? "preview-only" : "",
  );
}

module.exports = { build, applyPreviewHtml };
