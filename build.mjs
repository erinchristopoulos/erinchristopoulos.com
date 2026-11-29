// Builds erinchristopoulos.com into ./dist.
// No dependencies: needs Node 20 or newer (built-in fetch).
//
// Pulls, on every build:
//   - the newest essays (and their covers) from the A Little Less RSS feed
//   - the featured posts and newest photos from Instagram, when IG_ACCESS_TOKEN is set
//   - the newest ShopMy posts from the Outfits and Posts sections
// Everything else comes from ./data and ./static.
//
// Local test without network:  FEED_FILE=test/feed.xml COVERS_DIR=test/covers node build.mjs

import { readFile, writeFile, mkdir, cp, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
const run = promisify(execFile);

const root = path.dirname(new URL(import.meta.url).pathname);
const dist = path.join(root, 'dist');
const cfg = JSON.parse(await readFile(path.join(root, 'data/config.json'), 'utf8'));
const collections = JSON.parse(await readFile(path.join(root, 'data/collections.json'), 'utf8'));
const igFallback = JSON.parse(await readFile(path.join(root, 'data/instagram-fallback.json'), 'utf8'));

const AR = '<svg class="ar" aria-hidden="true" viewBox="0 0 16 12"><path d="M0 6h14M9 1l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const decode = (s) => String(s ?? '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .trim();

async function fetchWithRetry(url, opts = {}, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { 'user-agent': 'erinchristopoulos.com site builder', ...(opts.headers || {}) } });
      if (r.ok) return r;
      last = new Error(`${r.status} ${r.statusText} for ${url.split('?')[0]}`);
    } catch (e) { last = e; }
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  throw last;
}

// Saves a remote image into dist/img and returns its path on the site.
// If the download fails, the page links the remote image directly so nothing breaks.
async function saveImage(url, name) {
  try {
    const r = await fetchWithRetry(url);
    const type = r.headers.get('content-type') || '';
    const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
    const file = `img/${name}.${ext}`;
    await writeFile(path.join(dist, file), Buffer.from(await r.arrayBuffer()));
    return file;
  } catch (e) {
    console.warn(`  could not save ${name}: ${e.message}`);
    return url;
  }
}

// ---------- essays (RSS) ----------
async function getEssays() {
  const xml = process.env.FEED_FILE
    ? await readFile(path.join(root, process.env.FEED_FILE), 'utf8')
    : await (await fetchWithRetry(cfg.substackFeed)).text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const it = m[1];
    const tag = (t) => decode((it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1]);
    const enclosure = (it.match(/<enclosure[^>]*url="([^"]+)"/) || [])[1];
    return { title: tag('title'), link: tag('link'), date: new Date(tag('pubDate')), cover: enclosure ? decode(enclosure) : null };
  }).filter((e) => e.title && e.link);
  const essays = items.slice(0, cfg.essays);
  for (const [i, e] of essays.entries()) {
    if (!e.cover) continue;
    const id = path.basename(e.cover).slice(0, 8);
    if (process.env.COVERS_DIR && existsSync(path.join(root, process.env.COVERS_DIR, `${id}.jpg`))) {
      await cp(path.join(root, process.env.COVERS_DIR, `${id}.jpg`), path.join(dist, `img/essay-${i + 1}.jpg`));
      e.image = `img/essay-${i + 1}.jpg`;
    } else {
      const sized = `https://substackcdn.com/image/fetch/w_960,c_limit,f_jpg,q_auto:good,fl_progressive:steep/${encodeURIComponent(e.cover)}`;
      e.image = await saveImage(sized, `essay-${i + 1}`);
    }
  }
  return essays;
}

// ---------- Instagram ----------
// Downloads a Reel and cuts a short, silent preview: 6 seconds, 480px wide, H.264.
// Returns the local path, or null when the video can't be fetched or ffmpeg isn't there.
async function saveVideo(url, name) {
  const tmp = path.join(os.tmpdir(), `${name}-src.mp4`);
  try {
    const r = await fetchWithRetry(url);
    await writeFile(tmp, Buffer.from(await r.arrayBuffer()));
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-t', '6', '-i', tmp, '-an',
      '-vf', 'scale=480:-2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(dist, `img/${name}.mp4`)]);
    return `img/${name}.mp4`;
  } catch (e) {
    console.warn(`  no preview for ${name} (${e.message.split('\n')[0]})`);
    return null;
  } finally {
    await rm(tmp, { force: true });
  }
}

// Instagram is read through graph.facebook.com with a token that never expires
// (a Unified-login token, or a system-user token from the business portfolio).
async function fetchMedia(token) {
  const fields = 'id,media_type,permalink,thumbnail_url,media_url,timestamp,children{media_type,media_url,thumbnail_url}';
  const t = encodeURIComponent(token);
  const fb = process.env.IG_API_BASE || 'https://graph.facebook.com/v26.0';
  // Unified-login tokens can list the account; Page and system-user tokens use the saved ID.
  let id = cfg.igUserId;
  try {
    const a = await fetch(`${fb}/me/assigned_instagram_accounts?fields=id,username&access_token=${t}`);
    const { data: accounts = [] } = await a.json();
    id = (accounts.find((x) => x.username === cfg.igUsername) || accounts[0] || {}).id || id;
  } catch { /* keep the saved ID */ }
  // Read newest first, and keep paging (up to 2,000 posts) until every featured post is found.
  const want = cfg.featured || [];
  const all = [];
  let url = `${fb}/${id}/media?fields=${encodeURIComponent(fields)}&limit=50&access_token=${t}`;
  for (let page = 0; url && page < 40; page++) {
    const body = await (await fetchWithRetry(url)).json();
    all.push(...(body.data || []));
    const missing = want.filter((sc) => !all.some((m) => shortcode(m.permalink) === sc));
    if (!missing.length && all.length >= 40) break;
    url = body.paging?.next;
  }
  return all;
}

const shortcode = (link = '') => (link.match(/\/(?:p|reel|reels|tv)\/([^/?#]+)/) || [])[1];



async function getInstagram() {
  const token = process.env.IG_ACCESS_TOKEN;
  if (!token) {
    console.log('  no IG_ACCESS_TOKEN: using the saved posts');
    return { ...igFallback, work: [] };
  }
  try {
    const data = await fetchMedia(token);
    const cover = (m) => (m.media_type === 'VIDEO' ? m.thumbnail_url
      : m.media_url || m.children?.data?.map((c) => (c.media_type === 'VIDEO' ? c.thumbnail_url : c.media_url)).find(Boolean));
    const fmt = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

    // Grid: newest photos and carousels only. Reels stay off the grid because Meta's data
    // can't tell trial Reels from Reels on the profile.
    const grid = [];
    for (const [i, m] of data.filter((x) => x.media_type !== 'VIDEO' && cover(x)).slice(0, cfg.grid).entries()) {
      grid.push({ image: await saveImage(cover(m), `post-${i + 1}`), url: m.permalink, alt: `Instagram post from ${fmt(m.timestamp)}` });
    }

    // Work with me: the posts Erin picked for brands (config.featured), in her order.
    const work = [];
    for (const [i, sc] of (cfg.featured || []).entries()) {
      const m = data.find((x) => shortcode(x.permalink) === sc);
      if (!m) { console.warn(`  featured post ${sc} not found`); continue; }
      const isReel = m.media_type === 'VIDEO';
      work.push({
        image: await saveImage(cover(m), `work-${i + 1}`),
        video: isReel && m.media_url ? await saveVideo(m.media_url, `work-${i + 1}`) : null,
        url: m.permalink,
        alt: `${isReel ? 'Reel' : 'Post'} from ${fmt(m.timestamp)}`,
      });
    }
    console.log(`  read ${data.length} posts; ${grid.length} photos in the grid; ${work.length} of ${(cfg.featured || []).length} featured posts found, ${work.filter((w) => w.video).length} with video`);
    return { grid: grid.length ? grid : igFallback.grid, work };
  } catch (e) {
    console.warn(`  Instagram failed (${e.message}): using the saved posts`);
    return { ...igFallback, work: [] };
  }
}

// ---------- ShopMy ----------
// ShopMy has no official API, but its own shop page reads a public JSON feed that needs no sign-in:
//   apiv3.shopmy.us/api/Shop/Collections?Curator_id=…&Section_id=…
// Every build pulls the posts in cfg.shopmySections (Outfits and Posts), newest first, and saves
// each cover photo through ShopMy's image resizer. If ShopMy can't be reached, the cards saved in
// data/collections.json are shown instead. A post ID in cfg.shopmyHide is never shown.
const SHOPMY_API = process.env.SHOPMY_API || 'https://apiv3.shopmy.us/api';
const shopmyPhoto = (src, width = 640) => {
  const key = String(src).split('/').pop();
  const spec = { bucket: 'production-shopmyshelf-uploads', key, edits: { resize: { width, fit: 'cover', withoutEnlargement: true } } };
  return 'https://img.shopmy.us/' + Buffer.from(JSON.stringify(spec)).toString('base64');
};
const picks = (n) => `${n} pick${n === 1 ? '' : 's'}`;

async function savePhoto(url, i) {
  const local = process.env.SHOP_DIR && path.join(root, process.env.SHOP_DIR, `shop-${i + 1}-1.jpg`);
  if (local && existsSync(local)) {
    await cp(local, path.join(dist, `img/shop-${i + 1}.jpg`));
    return `img/shop-${i + 1}.jpg`;
  }
  return saveImage(url, `shop-${i + 1}`);
}

async function getShopmyPosts() {
  const hide = new Set((cfg.shopmyHide || []).map(String));
  const all = [];
  for (const section of cfg.shopmySections || []) {
    const url = `${SHOPMY_API}/Shop/Collections?Curator_id=${cfg.shopmyCurator}&Section_id=${section}&limit=40`;
    const body = await (await fetchWithRetry(url)).json();
    if (!body.success || !Array.isArray(body.collections)) throw new Error(`unexpected reply for section ${section}`);
    all.push(...body.collections);
  }
  const posts = all
    .filter((c) => !c.private && !c.isArchived && c.image && c.total_num_pins > 0 && !hide.has(String(c.id)))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, cfg.shopPosts || 8);
  if (!posts.length) throw new Error('no posts found');
  console.log(`  read ${all.length} ShopMy posts; showing ${posts.length}`);
  return Promise.all(posts.map(async (c, i) => {
    const name = String(c.name || '').replace(/^post on\s+/i, '').trim() || 'My picks';
    return { name, url: `https://shopmy.us/shop/collections/${c.id}`, count: picks(c.total_num_pins), photo: await savePhoto(shopmyPhoto(c.image), i) };
  }));
}

async function getShop() {
  try {
    return await getShopmyPosts();
  } catch (e) {
    console.warn(`  ShopMy failed (${e.message}): using the saved cards`);
    return Promise.all(collections.map(async (c, i) => ({ ...c, photo: c.photo && await savePhoto(c.photo, i) })));
  }
}

// ---------- render ----------
await rm(dist, { recursive: true, force: true });
await mkdir(path.join(dist, 'img'), { recursive: true });
await cp(path.join(root, 'static'), dist, { recursive: true });

console.log('essays…');
const essays = await getEssays();
console.log('instagram…');
const ig = await getInstagram();
console.log('shop…');
const shop = await getShop();

const essaysHtml = essays.map((e) => `    <a class="essay" href="${esc(e.link)}"><img src="${esc(e.image || '')}" alt="${esc(e.title)}" loading="lazy" width="960" height="691"></a>`).join('\n');
const tile = (r) => (r.video
  ? `    <a class="reel" href="${esc(r.url)}"><video muted playsinline loop preload="none" poster="${esc(r.image)}" src="${esc(r.video)}" aria-label="${esc(r.alt)}"></video></a>`
  : `    <a class="reel" href="${esc(r.url)}"><img src="${esc(r.image)}" alt="${esc(r.alt)}" loading="lazy"></a>`);
const workHtml = ig.work.length ? `  <div class="rail work">\n${ig.work.map(tile).join('\n')}\n  </div>` : '';
const gridHtml = ig.grid.map((g) => `    <a href="${esc(g.url)}"><img src="${esc(g.image)}" alt="${esc(g.alt || 'Instagram post')}" loading="lazy"></a>`).join('\n');
const shopHtml = shop.map((c) => `    <a class="coll${c.photo ? ' post' : ''}" href="${esc(c.url)}">
      ${c.photo
    ? `<img class="photo" src="${esc(c.photo)}" alt="${esc(c.name)}" loading="lazy">`
    : `<div class="type" aria-hidden="true">${esc(c.cover || c.name).split(' ').map((w) => `<span>${esc(w)}</span>`).join('')}</div>`}
      <div class="rule"></div>
      <div class="nm">${esc(c.name)}</div>
      <div class="lab">${esc(c.count)}</div>
    </a>`).join('\n');

const tpl = await readFile(path.join(root, 'src/template.html'), 'utf8');
const html = tpl
  .replaceAll('{{ESSAYS}}', essaysHtml)
  .replaceAll('{{WORK}}', workHtml)
  .replaceAll('{{COLLECTIONS}}', shopHtml)
  .replaceAll('{{GRID}}', gridHtml)
  .replaceAll('{{AR}}', AR)
  .replaceAll('{{DOMAIN}}', cfg.domain)
  .replaceAll('{{ARCHIVE}}', esc(cfg.substackArchive))
  .replaceAll('{{SUBSCRIBE}}', esc(cfg.substackSubscribe))
  .replaceAll('{{INSTAGRAM}}', esc(cfg.instagramProfile))
  .replaceAll('{{SHOP}}', esc(cfg.shopmyShop))
  .replaceAll('{{EMAIL}}', esc(cfg.email))
  .replaceAll('{{YEAR}}', String(new Date().getFullYear()))
  .replaceAll('{{BUILT}}', new Date().toISOString());

await writeFile(path.join(dist, 'index.html'), html);
await writeFile(path.join(dist, 'CNAME'), cfg.domain + '\n');
await writeFile(path.join(dist, '.nojekyll'), '');
console.log(`done: ${essays.length} essays, ${ig.work.length} featured, ${ig.grid.length} posts, ${shop.length} shop cards`);
