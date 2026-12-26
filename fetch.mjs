#!/usr/bin/env node
// Fetches every feed in sources.json and writes one de-duplicated list of recent items.
// Runs on GitHub Actions.
// Usage: node news-feed/fetch.mjs [--out path] [--hours 30] [--per-feed 30]
// No dependencies: a small tolerant RSS/Atom reader is enough for headlines.
// It also saves the first ~3,000 characters of each article (`body`) so a reader's
// Ask Claude can answer from the article, not just the headline.

import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

export function decodeEntities(s) {
  if (!s) return '';
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&rsquo;|&lsquo;/g, "'").replace(/&rdquo;|&ldquo;/g, '"')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');
}

export function cleanText(s, max = 300) {
  // Decode twice: many feeds escape their HTML inside the description.
  let t = decodeEntities(decodeEntities(s || ''));
  t = t.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > max) t = t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
  return t;
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
}

function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1]);
  for (const a of links) {
    const rel = (a.match(/rel=["']([^"']+)/i) || [])[1] || 'alternate';
    const href = (a.match(/href=["']([^"']+)/i) || [])[1];
    if (href && rel === 'alternate') return href;
  }
  return '';
}

export function parseFeed(xml) {
  const items = [];
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) || xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks) {
    const isAtom = /^<entry/i.test(b);
    let title = cleanText(tag(b, 'title'), 220);
    let link = isAtom ? atomLink(b) : cleanText(tag(b, 'link'), 1000);
    if (!link) link = cleanText(tag(b, 'guid'), 1000);
    const when = tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date');
    const summary = cleanText(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'), 300);
    const source = cleanText(tag(b, 'source') || tag(b, 'News:Source'), 80); // Google News names the outlet here
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
    const ts = Date.parse(decodeEntities(when).trim());
    if (title && /^https?:\/\//.test(link)) {
      items.push({ title, link, summary, outlet: source, ts: Number.isFinite(ts) ? ts : null });
    }
  }
  return items;
}

export function normaliseUrl(u) {
  try {
    const url = new URL(u);
    for (const k of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref|from|src|cmpid|mod)/i.test(k)) url.searchParams.delete(k);
    }
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return u;
  }
}

export function feedUrl(f) {
  if (f.url) return f.url;
  const q = encodeURIComponent(`${f.gn} when:${f.when || '1d'}`);
  return `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;
}

// Bing News runs the same search when Google News refuses (it rate-limits bursts with 429/503).
export function bingUrl(f) {
  return `https://www.bing.com/news/search?q=${encodeURIComponent(f.gn)}&format=rss&setmkt=en-IN`;
}
// Bing links go through its own redirect; the real article link is its `url` parameter.
export function bingRealUrl(u) {
  try {
    const url = new URL(u);
    if (!/(^|\.)bing\.com$/.test(url.hostname)) return u;
    const real = url.searchParams.get('url');
    return real && /^https?:\/\//.test(real) ? real.replace(/^http:/, 'https:') : null;
  } catch {
    return null;
  }
}

const UA = 'Mozilla/5.0 (compatible; personal-news-reader/1.0; +https://github.com)';

async function fetchFeed(f, timeoutMs, url = feedUrl(f)) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { 'user-agent': UA, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
      redirect: 'follow',
    });
    const text = await res.text();
    if (!res.ok) return { status: res.status, items: [], error: `HTTP ${res.status}` };
    return { status: res.status, items: parseFeed(text) };
  } catch (e) {
    return { status: 0, items: [], error: String(e.name === 'AbortError' ? 'timeout' : e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

export function extractArticle(html, max = 3000) {
  if (!html) return '';
  // 1. JSON-LD articleBody (most news sites publish it).
  for (const m of html.matchAll(/"articleBody"\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
    try {
      const t = cleanText(JSON.parse(`"${m[1]}"`), max);
      if (t.length > 200) return t;
    } catch {}
  }
  // 2. Otherwise the page's longer paragraphs.
  const body = html.replace(/<(script|style|noscript|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  const paras = [];
  for (const m of body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = cleanText(m[1], 2000);
    if (t.length >= 60 && !/cookie|subscribe|sign up|newsletter|all rights reserved|download the app/i.test(t)) paras.push(t);
  }
  return cleanText(paras.join(' '), max);
}

export function extractImage(html, base) {
  if (!html) return '';
  const head = html.slice(0, 200000);
  for (const re of [
    /<meta[^>]+(?:property|name)=["'](?:og:image|og:image:url|og:image:secure_url|twitter:image|twitter:image:src)["'][^>]*>/gi,
  ]) {
    for (const m of head.matchAll(re)) {
      const c = (m[0].match(/content=["']([^"']+)/i) || [])[1];
      if (!c) continue;
      try {
        const u = new URL(decodeEntities(c), base);
        if (u.protocol === 'https:' && !/logo|placeholder|default[-_]?(share|image|og)|favicon/i.test(u.pathname)) return u.href;
      } catch {}
    }
  }
  return '';
}

async function fetchArticle(url, timeoutMs) {
  if (!/^https:\/\//.test(url) || /news\.google\.com/.test(url)) return {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' } });
    if (!res.ok || !/html/i.test(res.headers.get('content-type') || '')) return {};
    const html = (await res.text()).slice(0, 1_500_000);
    return { body: extractArticle(html), image: extractImage(html, res.url || url) };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// Google News feed links (news.google.com/rss/articles/<id>) only redirect through
// Google and look broken when shared. Ask Google for the real article URL: the article
// page carries a signature and timestamp, and one batchexecute call returns the URL.
// Any failure keeps the Google link.
export function gnewsId(url) {
  const m = /^https:\/\/news\.google\.com\/(?:rss\/)?articles\/([^?/#]+)/.exec(url || '');
  return m ? m[1] : null;
}

export function parseDecodeResponse(text) {
  for (const part of String(text).split('\n\n')) {
    try {
      const rows = JSON.parse(part);
      for (const r of rows) {
        if (r[0] === 'wrb.fr' && typeof r[2] === 'string') {
          const inner = JSON.parse(r[2]);
          if (typeof inner[1] === 'string' && /^https?:\/\//.test(inner[1])) return inner[1];
        }
      }
    } catch {}
  }
  return null;
}

async function decodeGoogleNews(url, timeoutMs) {
  const id = gnewsId(url);
  if (!id) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const page = await fetch(`https://news.google.com/rss/articles/${id}`, { signal: ctl.signal, headers: { 'user-agent': UA } });
    if (!page.ok) return null;
    const html = await page.text();
    const sg = /data-n-a-sg="([^"]+)"/.exec(html)?.[1];
    const ts = /data-n-a-ts="([^"]+)"/.exec(html)?.[1];
    if (!sg || !ts) return null;
    const req = [[['Fbv4je', `["garturlreq",[["X","X",["X","X"],null,null,1,1,"US:en",null,1,null,null,null,null,null,0,1],"X","X",1,[1,1,1],1,1,null,0,0,null,0],"${id}",${ts},"${sg}"]`, null, 'generic']]];
    const res = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
      method: 'POST', signal: ctl.signal,
      headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'f.req=' + encodeURIComponent(JSON.stringify(req)),
    });
    if (!res.ok) return null;
    const out = parseDecodeResponse(await res.text());
    return out && /^https:\/\//.test(out) && !/news\.google\.com/.test(out) ? normaliseUrl(out) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function pool(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < list.length) {
      const k = i++;
      out[k] = await fn(list[k]);
    }
  }));
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FIRST_HINTS = ['apparel', 'trade', 'cricket'];

// All feeds. Google News searches go two at a time with a pause (a burst of eight got a
// different handful refused each run in Dec 2026), priority topics first. A search that is
// still refused is tried once more, then on Bing News, and finally falls back to the
// previous fetch's items for that feed, so a topic never goes blank.
export async function fetchAll(feeds, { get, prevItems = [], gapMs = 700, retryMs = 20000 }) {
  const out = new Array(feeds.length);
  const idx = feeds.map((_, i) => i);
  const rank = (i) => (FIRST_HINTS.includes(feeds[i].hint) ? 0 : 1);
  const gn = idx.filter((i) => feeds[i].gn).sort((a, b) => rank(a) - rank(b));
  const google = async () => {
    await pool(gn, 2, async (i) => { out[i] = await get(feeds[i]); await sleep(gapMs); });
    const failed = gn.filter((i) => out[i].error);
    if (!failed.length) return;
    await sleep(retryMs);
    await pool(failed, 1, async (i) => { const r = await get(feeds[i]); if (!r.error) out[i] = { ...r, via: 'retry' }; await sleep(gapMs); });
    await pool(failed.filter((i) => out[i].error), 2, async (i) => {
      const r = await get(feeds[i], bingUrl(feeds[i]));
      const items = (r.items || []).map((it) => ({ ...it, link: bingRealUrl(it.link) })).filter((it) => it.link);
      if (items.length) out[i] = { status: r.status, items, via: 'bing' };
    });
  };
  await Promise.all([google(), pool(idx.filter((i) => !feeds[i].gn), 8, async (i) => { out[i] = await get(feeds[i]); })]);
  for (const i of idx) {
    if (!out[i].error) continue;
    const old = prevItems.filter((it) => it.feed === feeds[i].id);
    if (old.length) out[i] = { ...out[i], via: 'previous fetch', items: old.map((it) => ({ title: it.title, link: it.gnews || it.url, summary: it.summary, outlet: it.source, ts: Date.parse(it.published) || null })) };
  }
  return out;
}

export async function run({ hours = 30, perFeed = 30, now = Date.now(), timeoutMs = 20000, bodies = true, cache = {}, decodeMax = 120, extra = [], prevItems = [] } = {}) {
  const { feeds } = JSON.parse(await readFile(path.join(here, 'sources.json'), 'utf8'));
  const results = await fetchAll(feeds, { get: (f, url) => fetchFeed(f, timeoutMs, url), prevItems });
  const seen = new Map();
  const report = [];
  feeds.forEach((f, idx) => {
    const r = results[idx];
    let kept = 0;
    const cutoff = now - (f.hours || hours) * 3600e3;
    const fresh = r.items
      .filter((it) => it.ts === null || (it.ts >= cutoff && it.ts <= now + 3600e3))
      .slice(0, perFeed);
    for (const it of fresh) {
      const key = normaliseUrl(it.link);
      const tkey = it.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (seen.has(key) || seen.has(tkey)) continue;
      const id = createHash('sha1').update(key).digest('hex').slice(0, 10);
      const item = {
        id,
        title: it.title,
        url: it.link,
        source: it.outlet || f.name,
        feed: f.id,
        hint: f.hint,
        published: it.ts ? new Date(it.ts).toISOString() : null,
        summary: it.summary,
      };
      seen.set(key, item);
      seen.set(tkey, item);
      kept++;
    }
    report.push({ id: f.id, status: r.status, parsed: r.items.length, kept, ...(r.via ? { via: r.via } : {}), ...(r.error ? { error: r.error } : {}) });
  });
  const items = [...new Set(seen.values())].sort((a, b) => (b.published || '').localeCompare(a.published || ''));
  // Real links for Google News items (id stays the Google one, so photos and the story
  // store keep matching; the old link is kept as `gnews`). Google rate-limits its RSS
  // feeds if we ask too much (13 Dec 2026: ~800 calls in a few minutes got its feeds
  // 503 on the next run), so: reuse links found by earlier runs (`cache`), decode at
  // most `decodeMax` new ones (newest first), 2 at a time, and stop after 5 failures in a row.
  const cacheIn = cache || {};
  const cacheOut = {};
  let fails = 0, decoded = 0, reused = 0;
  const gn = items.filter((it) => gnewsId(it.url));
  const todo = [];
  for (const it of gn) {
    const real = cacheIn[gnewsId(it.url)];
    if (real) { cacheOut[gnewsId(it.url)] = real; it.gnews = it.url; it.url = real; reused++; } else todo.push(it);
  }
  await pool(todo.slice(0, decodeMax), 2, async (it) => {
    if (fails >= 5) return;
    const real = await decodeGoogleNews(it.url, 8000);
    if (real) { cacheOut[gnewsId(it.url)] = real; it.gnews = it.url; it.url = real; decoded++; fails = 0; } else fails++;
  });
  // Extra Google links asked for by hand (older stories still in the store), up to 40.
  for (const url of (extra || []).slice(0, 40)) {
    const id = gnewsId(url);
    if (!id || cacheOut[id] || cacheIn[id] || fails >= 5) continue;
    const real = await decodeGoogleNews(url, 8000);
    if (real) { cacheOut[id] = real; decoded++; fails = 0; } else fails++;
  }
  // keep older mappings too (stories stay in the store for a week)
  for (const [k, v] of Object.entries(cacheIn)) { if (Object.keys(cacheOut).length >= 4000) break; if (!cacheOut[k]) cacheOut[k] = v; }
  if (bodies) {
    const texts = await pool(items, 16, (it) => fetchArticle(it.url, 10000));
    items.forEach((it, k) => {
      if (texts[k].body) it.body = texts[k].body;
      if (texts[k].image) it.image = texts[k].image;
    });
  }
  return { generated_at: new Date(now).toISOString(), window_hours: hours, feeds: report, google_links: { total: gn.length, reused, decoded, left: gn.length - reused - decoded }, google_cache: cacheOut, items };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k, d) => {
    const i = process.argv.indexOf(k);
    return i > -1 ? process.argv[i + 1] : d;
  };
  const out = arg('--out', 'latest.json');
  let prev = {};
  try { prev = JSON.parse(await readFile(arg('--prev', '/nonexistent'), 'utf8')); } catch {}
  const cache = prev.google_cache || {};
  const data = await run({ hours: Number(arg('--hours', 30)), perFeed: Number(arg('--per-feed', 30)), cache, prevItems: prev.items || [], decodeMax: Number(arg('--decode-max', 120)), extra: (arg('--extra', '') || '').split(/[\s,]+/).filter(Boolean) });
  await writeFile(out, JSON.stringify(data));
  const ok = data.feeds.filter((f) => f.kept > 0).length;
  console.log(`google_links total=${data.google_links.total} reused=${data.google_links.reused} decoded=${data.google_links.decoded} left=${data.google_links.left} items=${data.items.length} with_body=${data.items.filter((i) => i.body).length} with_image=${data.items.filter((i) => i.image).length} feeds_with_items=${ok}/${data.feeds.length}`);
  for (const f of data.feeds) console.log(`${f.kept > 0 ? 'ok  ' : 'EMPTY'} ${f.id.padEnd(22)} status=${f.status} parsed=${f.parsed} kept=${f.kept}${f.via ? ' via=' + f.via : ''}${f.error ? ' ' + f.error : ''}`);
}
