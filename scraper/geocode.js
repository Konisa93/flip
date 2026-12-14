// Βρίσκει τη θέση κάθε αγγελίας από τη διεύθυνσή της, σε data/listings.json (πεδίο geo).
//
// Οι συντεταγμένες του Intrum (lat/lng) είναι μετατοπισμένες έως και χιλιόμετρα, οπότε
// χρησιμεύουν μόνο για να διαλέξουμε ανάμεσα σε συνώνυμες περιοχές.
// geo.acc: "address" (κτίριο ή οδός), "hood" ή "area" (κέντρο γειτονιάς ή δήμου, κατά προσέγγιση).
//
// Χρήση: node scraper/geocode.js [--limit 50] [--all]

const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'data', 'listings.json');
const API = 'https://nominatim.openstreetmap.org/search';
const ALL = process.argv.includes('--all');
const iLimit = process.argv.indexOf('--limit');
const LIMIT = iLimit > 0 ? Number(process.argv[iLimit + 1]) : Infinity;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const km = (a, b) => {
  const dy = (a.lat - b.lat) * 111.2, dx = (a.lng - b.lng) * 111.2 * Math.cos(a.lat * Math.PI / 180);
  return Math.hypot(dx, dy);
};

// Όροι χρήσης του Nominatim: έως 1 αίτημα το δευτερόλεπτο, χωρίς επαναλήψεις του ίδιου.
const cache = new Map();
let last = 0;
async function search(q, near, maxKm) {
  const d = maxKm / 111.2, dx = d / Math.cos(near.lat * Math.PI / 180);
  const box = [near.lng - dx, near.lat + d, near.lng + dx, near.lat - d].map((v) => v.toFixed(3)).join(',');
  const url = `${API}?${new URLSearchParams({ q, format: 'jsonv2', countrycodes: 'gr', limit: '10', 'accept-language': 'el', viewbox: box, bounded: '1' })}`;
  if (!cache.has(url)) {
    for (let attempt = 1; ; attempt++) {
      await sleep(Math.max(0, last + 1100 - Date.now()));
      last = Date.now();
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'listing-geocoder/1.0' }, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        cache.set(url, (await r.json()).map((x) => ({ lat: Number(x.lat), lng: Number(x.lon), cat: x.category, type: x.type })));
        break;
      } catch (e) {
        if (attempt === 3) throw e;
        await sleep(10000 * attempt);
      }
    }
  }
  return cache.get(url);
}
const nearest = (list, p, maxKm) => list.map((x) => ({ x, d: km(x, p) })).filter((o) => o.d <= maxKm).sort((a, b) => a.d - b.d)[0]?.x;

// «ΜΙΛΗΤΟΥ 60 & ΡΟΔΟΠΗΣ» → «ΜΙΛΗΤΟΥ 60». Θέσεις και Ο.Τ. δεν είναι οδοί.
function street(address) {
  const s = (address || '').replace(/\(.*?\)/g, ' ').split(/\s*(?:&|,| και | ΚΑΙ | - )\s*/)[0]
    .replace(/^(οδ[οό]ς|οδού)\s+/i, '').replace(/(\d+)\s*[-–/]\s*\d+.*$/, '$1').replace(/(\d+)\s*[Α-Ωα-ω]?$/, '$1').trim();
  return s.length < 4 || /^(θ[εέ]ση|ο\.?\s?τ\.?\s|οικισμ|δημοτικ|αγροτικ|επαρχιακ|ανών|χωρίς)/i.test(s) ? null : s;
}

const PLACE = new Set(['place', 'boundary']);
const places = async (q, near, maxKm) => nearest((await search(q, near, maxKm)).filter((x) => PLACE.has(x.cat)), near, maxKm);
// «Κολωνός - Κολοκυνθούς» → και τα δύο μέρη χωριστά· «Ηράκλειο Κρήτης» → «Ηράκλειο».
// Σκέτο «Τούμπα» είναι στο OSM χωριό 12 χλμ. μακριά από τη συνοικία της Θεσσαλονίκης.
const names = (name) => name === 'Τούμπα' ? ['Άνω Τούμπα'] : [...new Set([name, ...name.split(/\s+-\s+/), name.replace(/^Παλαιό\s+|\s+(Κρήτης|Αττικής|Θεσσαλονίκης|Βόλου)$/, '')])];

async function findArea(l, raw) {
  for (const q of names(l.area.name)) { const hit = await places(q, raw, 30); if (hit) return hit; }
  return null;
}
async function findHood(l, area, raw) {
  if (!l.neighborhood || /^Κέντρο$/.test(l.neighborhood.name)) return null;
  const hood = l.neighborhood.name;
  if (!area) return places(hood, raw, 20);
  // Πρώτα μέσα στον δήμο: η ίδια ονομασία υπάρχει συχνά και στον διπλανό.
  return await places(`${hood}, ${names(l.area.name).at(-1)}`, area, 15) || await places(hood, area, 3);
}

async function locate(l) {
  if (l.lat == null || !l.area) return null;
  const raw = { lat: l.lat, lng: l.lng };
  const area = await findArea(l, raw), hood = await findHood(l, area, raw), center = hood || area;
  if (!center) return null;
  const st = street(l.address), bare = st?.replace(/^(λεωφ[οό]ρος|λεωφ\.?|λ\.)\s*/i, '');
  for (const [q, maxKm] of st ? [...new Set([st, bare])].flatMap((x) => [[`${x}, ${names(l.area.name).at(-1)}`, 6], [x, 2.5]]) : []) {
    const hit = nearest((await search(q, center, maxKm)).filter((x) => !PLACE.has(x.cat)), center, maxKm);
    if (hit) return { lat: hit.lat, lng: hit.lng, acc: 'address' };
  }
  return { lat: center.lat, lng: center.lng, acc: hood ? 'hood' : 'area' };
}

(async () => {
  const db = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const save = () => fs.writeFileSync(OUT, JSON.stringify(db, null, 1));
  // Νέα αγγελία ή αγγελία που άλλαξε διεύθυνση.
  const key = (l) => [l.address, l.neighborhood?.name, l.area?.name].join('|');
  const queue = db.listings.filter((l) => !l.removedAt && (ALL || l.geo?.key !== key(l))).slice(0, LIMIT);
  console.log(`Αγγελίες για εντοπισμό: ${queue.length}`);
  const n = {};
  for (const [i, l] of queue.entries()) {
    const g = await locate(l);
    l.geo = { ...(g || { lat: null, lng: null, acc: 'none' }), key: key(l) };
    n[l.geo.acc] = (n[l.geo.acc] || 0) + 1;
    if ((i + 1) % 25 === 0) { save(); console.log(`${i + 1}/${queue.length}`, n); }
  }
  save();
  console.log('Τέλος:', n);
})().catch((e) => { console.error(e); process.exit(1); });
