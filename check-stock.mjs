// Quick stock check script — queries all retailer APIs and prints out-of-stock products
import fetch from 'node-fetch';
import { config, getRandomUserAgent } from './src/config.js';
import { getFreshProxyAgent } from './src/proxy.js';

const headers = () => ({
  'User-Agent': getRandomUserAgent(),
  'Accept': 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
});

// ── Pokémon Center (Bloomreach) ──────────────────────────────────────────────
async function checkPokemonCenter() {
  const api = config.retailers.pokemoncenter.api;
  const allProducts = new Map();
  const searches = [
    { type: 'category', q: 'tcg-cards' },
    { type: 'category', q: 'tcg-expansions' },
    { type: 'keyword', q: 'pokemon tcg booster' },
    { type: 'keyword', q: 'pokemon elite trainer box' },
    { type: 'keyword', q: 'pokemon tcg collection' },
  ];

  for (const s of searches) {
    try {
      const url = new URL(api.baseUrl);
      url.searchParams.set('account_id', api.accountId);
      url.searchParams.set('auth_key', api.authKey);
      url.searchParams.set('domain_key', api.domainKey);
      url.searchParams.set('fl', 'pid,title,price,sale_price,thumb_image,availability_status');
      url.searchParams.set('url', 'https://www.pokemoncenter.com');
      url.searchParams.set('_br_uid_2', `uid=${Date.now()}:v=12.0:ts=${Date.now()}:hc=1`);
      url.searchParams.set('request_type', 'search');
      url.searchParams.set('search_type', s.type === 'category' ? 'category' : 'keyword');
      url.searchParams.set('q', s.q);
      url.searchParams.set('rows', '48');
      url.searchParams.set('start', '0');

      const res = await fetch(url.toString(), { headers: headers() });
      if (!res.ok) continue;
      const data = await res.json();
      const docs = data?.response?.docs || [];
      for (const doc of docs) {
        if (!doc.pid) continue;
        allProducts.set(doc.pid, {
          name: doc.title || 'Unknown',
          price: doc.sale_price || doc.price,
          inStock: doc.availability_status === 'IN_STOCK',
          retailer: 'Pokémon Center',
        });
      }
    } catch (e) {
      console.error(`PC error (${s.q}): ${e.message}`);
    }
  }
  return [...allProducts.values()];
}

// ── GameStop (Constructor.io) ────────────────────────────────────────────────
async function checkGameStop() {
  const api = config.retailers.gamestop.api;
  const allProducts = new Map();

  const searches = [
    { type: 'browse', groupId: 'tcg-trading-cards', label: 'TCG Trading Cards' },
    { type: 'search', q: 'pokemon tcg' },
    { type: 'search', q: 'pokemon trading cards' },
  ];

  for (const s of searches) {
    try {
      let url;
      if (s.type === 'browse') {
        url = new URL(`${api.baseUrl}/browse/group_id/${s.groupId}`);
        url.searchParams.set('filters[franchise]', 'Pokemon');
      } else {
        url = new URL(`${api.baseUrl}/search/${encodeURIComponent(s.q)}`);
      }
      url.searchParams.set('key', api.key);
      url.searchParams.set('i', String(Math.floor(Math.random() * 1e9)));
      url.searchParams.set('s', '1');
      url.searchParams.set('num_results_per_page', '48');
      url.searchParams.set('page', '1');
      url.searchParams.set('filters[condition]', 'New');

      const res = await fetch(url.toString(), {
        headers: { ...headers(), 'Origin': 'https://www.gamestop.com', 'Referer': 'https://www.gamestop.com/' },
        agent: getFreshProxyAgent(),
      });
      if (!res.ok) { console.error(`GS ${s.label || s.q}: ${res.status}`); continue; }
      const data = await res.json();
      const results = data?.response?.results || [];
      for (const r of results) {
        const d = r.data || {};
        if (!d.id) continue;
        allProducts.set(String(d.id), {
          name: r.value || 'Unknown',
          price: d.price,
          inStock: false, // will update
          retailer: 'GameStop',
          url: d.url ? `https://www.gamestop.com${d.url}` : null,
        });
      }
    } catch (e) {
      console.error(`GS error (${s.label || s.q}): ${e.message}`);
    }
  }

  // Check which are Active
  try {
    const url = new URL(`${api.baseUrl}/browse/group_id/tcg-trading-cards`);
    url.searchParams.set('key', api.key);
    url.searchParams.set('i', String(Math.floor(Math.random() * 1e9)));
    url.searchParams.set('s', '1');
    url.searchParams.set('num_results_per_page', '48');
    url.searchParams.set('page', '1');
    url.searchParams.set('filters[condition]', 'New');
    url.searchParams.set('filters[franchise]', 'Pokemon');
    url.searchParams.set('filters[lifecycleStatus]', 'Active');
    const res = await fetch(url.toString(), {
      headers: { ...headers(), 'Origin': 'https://www.gamestop.com', 'Referer': 'https://www.gamestop.com/' },
      agent: getFreshProxyAgent(),
    });
    if (res.ok) {
      const data = await res.json();
      for (const r of (data?.response?.results || [])) {
        const id = String(r.data?.id);
        if (allProducts.has(id)) allProducts.get(id).inStock = true;
      }
    }
  } catch (e) {
    console.error(`GS active check error: ${e.message}`);
  }

  return [...allProducts.values()];
}

// ── Best Buy ─────────────────────────────────────────────────────────────────
async function checkBestBuy() {
  // Best Buy's internal search — returns HTML so skip; note it's unreliable without browser
  // Instead just flag it
  return [{ retailer: 'Best Buy', note: 'scrape-only (HTML), skipped' }];
}

// ── Target ───────────────────────────────────────────────────────────────────
async function checkTarget() {
  // Target Redsky has been returning 404s — likely API key rotation needed
  return [{ retailer: 'Target', note: 'API returning 404s — search key may be stale' }];
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('Fetching current stock data...\n');

  const [pcProducts, gsProducts] = await Promise.all([
    checkPokemonCenter(),
    checkGameStop(),
  ]);

  const allProducts = [...pcProducts, ...gsProducts];

  const blocklist = config.filters.nameBlocklist;
  const blockPatterns = config.filters.nameBlocklistPatterns;
  const maxPrice = config.filters.maxPrice;

  function isBlocked(p) {
    if (!p.name) return false;
    const lower = p.name.toLowerCase();
    for (const t of blocklist) if (lower.includes(t)) return true;
    for (const re of blockPatterns) if (re.test(p.name)) return true;
    if (maxPrice && p.price && parseFloat(p.price) > maxPrice) return true;
    return false;
  }

  const filtered = allProducts.filter(p => !p.note && !isBlocked(p));
  const inStock = filtered.filter(p => p.inStock);
  const outOfStock = filtered.filter(p => !p.inStock);

  console.log('══════════════════════════════════════════════');
  console.log(`IN STOCK (${inStock.length})`);
  console.log('══════════════════════════════════════════════');
  if (inStock.length === 0) {
    console.log('  (none)');
  } else {
    for (const p of inStock) {
      console.log(`  [${p.retailer}] ${p.name}${p.price ? ` — $${p.price}` : ''}`);
    }
  }

  console.log('\n══════════════════════════════════════════════');
  console.log(`OUT OF STOCK (${outOfStock.length}) — watching for restocks`);
  console.log('══════════════════════════════════════════════');
  const byRetailer = {};
  for (const p of outOfStock) {
    if (!byRetailer[p.retailer]) byRetailer[p.retailer] = [];
    byRetailer[p.retailer].push(p);
  }
  for (const [retailer, products] of Object.entries(byRetailer)) {
    console.log(`\n  ${retailer}:`);
    for (const p of products) {
      console.log(`    • ${p.name}${p.price ? ` ($${p.price})` : ''}`);
    }
  }

  console.log('\n══════════════════════════════════════════════');
  console.log('RETAILER STATUS NOTES');
  console.log('══════════════════════════════════════════════');
  console.log('  Best Buy: HTML scrape only — not queried (monitor handles it in-process)');
  console.log('  Walmart: Proxy scrape only — heavy bot protection, frequent parse failures');
  console.log('  Target: Redsky API returning 404s — search API key likely needs rotation');
}

main().catch(console.error);
