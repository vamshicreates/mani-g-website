// Builds the site into dist/: copies the static pages, then turns Mani's Substack + Medium essays
// into on-site article pages (no outbound links to either platform). Runs on every Vercel deploy.
// Env overrides (for local tests): SUBSTACK_URL, MEDIUM_FEED_URL ("off" to skip), MAX_POSTS.
import { mkdir, rm, cp, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const SUB = (process.env.SUBSTACK_URL || 'https://manikanthgelli.substack.com').replace(/\/$/, '');
const MED = process.env.MEDIUM_FEED_URL || 'https://medium.com/feed/@gellimanikanth';
const MAX = +(process.env.MAX_POSTS || 27);
const OUT = 'dist';
const H = { 'user-agent': 'Mozilla/5.0 (compatible; mani-g-site-build)', accept: '*/*' };
const get = async (u, kind = 'text') => {
  const r = await fetch(u, { headers: H });
  if (!r.ok) throw new Error(`${r.status} ${u}`);
  return kind === 'json' ? r.json() : kind === 'buf' ? [Buffer.from(await r.arrayBuffer()), r.headers.get('content-type') || ''] : r.text();
};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plain = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, '');
const attr = (tag, n) => (tag.match(new RegExp(`\\b${n}="([^"]*)"`, 'i')) || [])[1] || '';

const images = new Map();
async function saveImg(src) {
  if (images.has(src)) return images.get(src);
  let local = null;
  try {
    const [buf, ct] = await get(src, 'buf');
    const ext = /png/.test(ct) ? 'png' : /webp/.test(ct) ? 'webp' : /gif/.test(ct) ? 'gif' : 'jpg';
    local = `/blog/img/${createHash('sha1').update(src).digest('hex').slice(0, 12)}.${ext}`;
    await writeFile(`${OUT}${local}`, buf);
  } catch (e) { console.warn('image skipped:', src.slice(0, 80), e.message); }
  images.set(src, local);
  return local;
}

async function clean(html) {
  html = html.replace(/<(script|style|svg|button|iframe)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(p|div)\b[^>]*class="[^"]*(button-wrapper|subscription-widget)[^"]*"[\s\S]*?<\/\1>/gi, '');
  const figs = [...new Set(html.match(/<figure[\s\S]*?<\/figure>/gi) || [])];
  for (const f of figs) {
    const img = f.match(/<img[^>]*>/i)?.[0];
    const src = img && attr(img, 'src');
    const local = src && !/\/_\/stat|\/stat\?/.test(src) ? await saveImg(src.replace(/&amp;/g, '&')) : null;
    const cap = (f.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i) || [])[1];
    html = html.split(f).join(local ? `<figure><img src="${local}" alt="${esc(attr(img, 'alt'))}" loading="lazy">${cap && plain(cap) ? `<figcaption>${esc(plain(cap))}</figcaption>` : ''}</figure>` : '');
  }
  html = html.replace(/<a\b[^>]*href="https?:\/\/([^"\/]*\.)?(substack\.com|medium\.com)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi, '$3');
  const OK = new Set('p h2 h3 h4 strong em b i u ul ol li blockquote a img figure figcaption br hr code pre'.split(' '));
  html = html.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g, (m, close, tag, attrs) => {
    tag = tag.toLowerCase();
    if (!OK.has(tag)) return '';
    if (close) return `</${tag}>`;
    if (tag === 'a') { const h = attr(attrs, 'href'); return /^https?:\/\//.test(h) ? `<a href="${esc(h.replace(/&amp;/g, '&'))}" target="_blank" rel="noopener">` : '<a>'; }
    if (tag === 'img') return m.includes('/blog/img/') ? m : '';
    return `<${tag}>`;
  });
  return html.replace(/<(p|h2|h3|h4|li|blockquote)>\s*(<br>)?\s*<\/\1>/g, '').replace(/<a>\s*<\/a>/g, '').trim();
}

async function fromSubstack() {
  let cur = null, list = [];
  for (let i = 0; i < 20; i++) {
    const j = await get(`${SUB}/api/v1/archive?sort=new&limit=12${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`, 'json');
    list.push(...(j.posts || []));
    if (!j.nextCursor) break;
    cur = j.nextCursor;
  }
  list = list.filter((p) => p.slug && p.audience === 'everyone' && p.type === 'newsletter');
  const out = [];
  for (const a of list) {
    const r = await get(`${SUB}/api/v1/posts/${a.slug}`, 'json');
    const p = r.post || r;
    if (!p.body_html) continue;
    out.push({ slug: a.slug, title: p.title || a.title, subtitle: p.subtitle || p.description || '', date: p.post_date || a.post_date, raw: p.body_html });
  }
  return out;
}

async function fromMedium(have) {
  if (MED === 'off') return [];
  try {
    const xml = await get(MED);
    const cd = (s) => s.replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '');
    const out = [];
    for (const [, it] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const title = plain(cd((it.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''));
      const date = new Date((it.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]).toISOString();
      const link = (it.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
      const raw = cd((it.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/) || [])[1] || '');
      const dup = have.some((p) => norm(p.title) === norm(title) || Math.abs(new Date(p.date) - new Date(date)) < 3 * 3600e3);
      if (!title || !raw || dup) continue;
      out.push({ slug: link.split('?')[0].split('/').pop().replace(/-[0-9a-f]{10,12}$/, ''), title, subtitle: '', date, raw });
    }
    return out;
  } catch (e) { console.warn('Medium skipped:', e.message); return []; }
}

const fmt = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const page = (p, prev, next) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)} | Mani G</title>
<meta name="description" content="${esc(p.excerpt)}">
<meta property="og:title" content="${esc(p.title)}"><meta property="og:description" content="${esc(p.excerpt)}"><meta property="og:image" content="/images/og.jpg"><meta property="og:type" content="article">
<meta name="theme-color" content="#F5B83D">
<link rel="preload" as="font" type="font/woff2" href="/fonts/figtree.woff2" crossorigin>
<link rel="preload" as="font" type="font/woff2" href="/fonts/forum.woff2" crossorigin>
<style>
@font-face{font-family:Figtree;font-weight:300 900;font-display:swap;src:url(/fonts/figtree.woff2) format("woff2")}
@font-face{font-family:Forum;font-weight:400;font-display:swap;src:url(/fonts/forum.woff2) format("woff2")}
:root{--sun:#F5B83D;--ink:#0b0b0b}*{box-sizing:border-box;min-width:0}html{scroll-behavior:smooth}
body{margin:0;background:#fff;color:var(--ink);font:20px/1.75 Forum,Georgia,serif;overflow-x:clip}a{color:inherit}
.wrap{max-width:1240px;margin:0 auto;padding:0 max(5vw,16px)}
.top{position:sticky;top:0;z-index:50;background:var(--sun)}.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px;height:68px}
.logo{font:800 21px Figtree,sans-serif;letter-spacing:-.04em;text-decoration:none}.logo span{font-weight:300}
.btn{display:inline-flex;align-items:center;min-height:44px;padding:0 20px;border-radius:999px;font:500 15px Figtree,sans-serif;text-decoration:none;background:var(--ink);color:#fff}
.head{background:var(--sun);padding:clamp(40px,7vw,96px) 0 clamp(50px,8vw,110px);border-radius:0 0 50% 50%/0 0 clamp(40px,8vw,120px) clamp(40px,8vw,120px)}
.head .meta{font:600 14px Figtree,sans-serif;margin:0 0 18px}.head a.back{font:500 15px Figtree,sans-serif;text-decoration:none;display:inline-block;margin-bottom:28px}
h1{font:300 clamp(36px,6vw,72px)/1.04 Figtree,sans-serif;letter-spacing:-.04em;margin:0;max-width:20ch;text-wrap:balance}
.sub{font:300 clamp(18px,2vw,24px)/1.4 Figtree,sans-serif;margin:22px 0 0;max-width:46ch}
article{max-width:700px;margin:0 auto;padding:clamp(40px,6vw,80px) max(5vw,16px)}
article p{margin:0 0 1.15em}article h2,article h3,article h4{font-family:Figtree,sans-serif;font-weight:600;letter-spacing:-.02em;line-height:1.2;margin:1.8em 0 .6em}
article h2{font-size:30px}article h3{font-size:23px}article h4{font-size:19px}
article blockquote{margin:1.6em 0;padding:4px 0 4px 20px;border-left:4px solid var(--sun);font-size:22px}article blockquote p{margin:0}
article ul,article ol{padding-left:1.3em;margin:0 0 1.2em}article li{margin-bottom:.5em}article li p{margin:0}
article figure{margin:2em 0}article img{width:100%;height:auto;border-radius:14px;display:block}article figcaption{font:400 14px Figtree,sans-serif;color:#666;margin-top:8px}
article a{text-underline-offset:4px}
.pn{display:grid;grid-template-columns:1fr 1fr;gap:14px;max-width:700px;margin:0 auto;padding:0 max(5vw,16px) 70px}
.pn a{display:block;text-decoration:none;border:1px solid #e3e3e3;border-radius:20px;padding:18px 20px;font:400 18px/1.3 Figtree,sans-serif}.pn a:hover{background:#fff6dd}
.pn small{display:block;font:600 12px Figtree,sans-serif;color:#9a6b05;margin-bottom:6px}.pn .n{text-align:right;grid-column:2}
footer{background:var(--ink);color:#bdbdbd;padding:44px 0;font:400 14px Figtree,sans-serif}footer .wrap{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px}footer a{text-decoration:none;color:#fff}
@media(max-width:560px){.pn{grid-template-columns:1fr}.pn .n{grid-column:1}.top .btn{display:none}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
</style></head><body>
<header class="top"><div class="wrap"><a class="logo" href="/" aria-label="Mani G, home">Mani<span> G</span></a><a class="btn" href="/#letters">All essays</a></div></header>
<section class="head"><div class="wrap"><a class="back" href="/#letters">← Letters from Mani</a><p class="meta">${esc(fmt(p.date))} · ${p.mins} min read</p><h1>${esc(p.title)}</h1>${p.subtitle ? `<p class="sub">${esc(p.subtitle)}</p>` : ''}</div></section>
<article>${p.html}</article>
<nav class="pn" aria-label="More essays">${prev ? `<a href="/blog/${prev.slug}/"><small>Older essay</small>${esc(prev.title)}</a>` : '<span></span>'}${next ? `<a class="n" href="/blog/${next.slug}/"><small>Newer essay</small>${esc(next.title)}</a>` : ''}</nav>
<footer><div class="wrap"><span>© 2026 Mani G. All rights reserved.</span><a href="/">Mani G</a><span>Built by <a href="https://vamshicreates.tech" target="_blank" rel="noopener">Vamshi Creates</a></span></div></footer>
</body></html>`;

await rm(OUT, { recursive: true, force: true });
await mkdir(`${OUT}/blog/img`, { recursive: true });
await cp('index.html', `${OUT}/index.html`);
await cp('images', `${OUT}/images`, { recursive: true });
await cp('fonts', `${OUT}/fonts`, { recursive: true });

const sub = await fromSubstack();
const all = [...sub, ...(await fromMedium(sub))].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, MAX);
if (!all.length) throw new Error('No essays fetched; keeping the previous deployment.');

const posts = [];
for (const a of all) {
  const html = await clean(a.raw);
  const text = plain(html);
  const firstP = plain((html.match(/<p>([\s\S]*?)<\/p>/) || [])[1] || text);
  posts.push({ slug: a.slug, title: a.title, subtitle: a.subtitle, date: a.date, mins: Math.max(1, Math.round(text.split(/\s+/).length / 220)), excerpt: (a.subtitle || firstP).slice(0, 200), html });
}
await Promise.all(posts.map(async (p, i) => {
  await mkdir(`${OUT}/blog/${p.slug}`, { recursive: true });
  await writeFile(`${OUT}/blog/${p.slug}/index.html`, page(p, posts[i + 1], posts[i - 1]));
}));
const list = posts.map(({ html, ...p }) => p);
await writeFile(`${OUT}/blog/posts.json`, JSON.stringify(list));
// inline the essay list into the home page so it renders without an extra request
const home = await readFile(`${OUT}/index.html`, 'utf8');
const marker = '<script type="application/json" id="posts-data">[]</script>';
if (!home.includes(marker)) throw new Error('posts-data marker missing in index.html');
await writeFile(`${OUT}/index.html`, home.replace(marker, () => `<script type="application/json" id="posts-data">${JSON.stringify(list).replace(/</g, '\\u003c')}</script>`));
console.log(`Built ${posts.length} essays (${sub.length} from Substack), ${images.size} images.`);
