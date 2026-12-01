// Rewrites data/collections.json from ShopMy posts read in Erin's own browser.
// Input on stdin, either form:
//   - one post per line: id|picks|createdAt|imageFileName|name
//   - a JSON array of posts with id, name, image, total_num_pins, createdAt, private and isArchived
// Keeps the 8 newest public posts that have picks, newest first.
// Usage: node scripts/shop-cards.mjs < posts.json
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const input = (await readFile('/dev/stdin', 'utf8')).trim();
const posts = input.startsWith('[')
  ? JSON.parse(input)
  : input.split('\n').filter(Boolean).map((line) => {
    const [id, pins, createdAt, image, ...name] = line.split('|');
    return { id: id.trim(), total_num_pins: Number(pins), createdAt, image, name: name.join('|') };
  });
const photo = (src) => {
  const key = String(src).split('/').pop();
  const spec = { bucket: 'production-shopmyshelf-uploads', key, edits: { resize: { width: 640, fit: 'cover', withoutEnlargement: true } } };
  return 'https://img.shopmy.us/' + Buffer.from(JSON.stringify(spec)).toString('base64');
};
const cards = posts
  .filter((c) => !c.private && !c.isArchived && c.image && c.total_num_pins > 0)
  .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  .slice(0, 8)
  .map((c) => ({
    name: String(c.name || '').replace(/^post on\s+/i, '').trim() || 'My picks',
    url: `https://shopmy.us/shop/collections/${c.id}`,
    count: `${c.total_num_pins} pick${c.total_num_pins === 1 ? '' : 's'}`,
    photo: photo(c.image),
  }));
if (!cards.length) throw new Error('No public posts with picks; leaving data/collections.json unchanged.');
const file = path.join(root, 'data/collections.json');
const before = await readFile(file, 'utf8');
const after = JSON.stringify(cards, null, 2) + '\n';
if (before === after) { console.log('No change.'); process.exit(0); }
await writeFile(file, after);
console.log(`Wrote ${cards.length} cards: ${cards.map((c) => c.name).join(' / ')}`);
