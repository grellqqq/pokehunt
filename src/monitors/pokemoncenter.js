// Pokemon Center monitor — uses Bloomreach Discovery API for product search
// Pokemon Center (pokemoncenter.com) uses heavy Cloudflare/DataDome/Incapsula protection,
// but their Bloomreach Discovery search API at core.dxpapi.com is publicly accessible
// and returns full product data including availability_status (IN_STOCK / OUT_OF_STOCK).
//
// API details:
//   account_id: 6284
//   auth_key: 5XMWvjGaF3YdYve0zYm3  (from frontend JS bundle — may rotate)
//   domain_key: pokemon
//   search_type: keyword | category
//
// All products are first-party (Pokemon Center doesn't have marketplace sellers).
import fetch from 'node-fetch';
import { BaseMonitor } from '../base-monitor.js';
import { getRandomUserAgent } from '../config.js';

class PokemonCenterMonitor extends BaseMonitor {
  constructor() {
    super({ retailerKey: 'pokemoncenter' });
    this.api = this.retailerConfig.api;
  }

  getHeaders() {
    return {
      'User-Agent': getRandomUserAgent(),
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://www.pokemoncenter.com/',
      'Origin': 'https://www.pokemoncenter.com',
    };
  }

  /**
   * Build Bloomreach Discovery API URL with required params
   */
  buildApiUrl(extraParams = {}) {
    const url = new URL(this.api.baseUrl);
    url.searchParams.set('account_id', this.api.accountId);
    url.searchParams.set('auth_key', this.api.authKey);
    url.searchParams.set('domain_key', this.api.domainKey);
    url.searchParams.set('fl', 'pid,title,price,sale_price,thumb_image,availability_status,brand');
    url.searchParams.set('url', 'https://www.pokemoncenter.com');
    url.searchParams.set('_br_uid_2', this.generateBrUid());
    url.searchParams.set('ref_url', 'https://www.pokemoncenter.com');
    for (const [k, v] of Object.entries(extraParams)) {
      url.searchParams.set(k, v);
    }
    return url;
  }

  /**
   * Fetch all Pokemon TCG products from category browse + keyword searches.
   * Uses Bloomreach Discovery API (no Cloudflare protection on this endpoint).
   */
  async fetchCategoryProducts() {
    const allProducts = new Map();

    // Phase 1: Browse TCG categories to discover products
    for (const category of this.retailerConfig.categories) {
      this.log(`Browsing category: "${category.name}"`);
      try {
        const products = await this.fetchCategory(category.id);
        this.log(`Found ${products.length} products in "${category.name}"`);
        for (const p of products) {
          if (!allProducts.has(p.id)) allProducts.set(p.id, p);
        }
      } catch (err) {
        this.error(`Category browse failed for "${category.name}": ${err.message}`);
      }
      await this.sleep(1500);
    }

    // Phase 2: Keyword searches for additional discovery
    for (const term of this.retailerConfig.searchTerms) {
      this.log(`Searching: "${term}"`);
      try {
        const products = await this.fetchSearch(term);
        this.log(`Found ${products.length} products for "${term}"`);
        for (const p of products) {
          if (!allProducts.has(p.id)) allProducts.set(p.id, p);
        }
      } catch (err) {
        this.error(`Search failed for "${term}": ${err.message}`);
      }
      await this.sleep(1500);
    }

    return [...allProducts.values()];
  }

  /**
   * Browse a category via Bloomreach Discovery
   */
  async fetchCategory(categoryId) {
    // First fetch all products (to discover catalog), then we know stock from availability_status
    const url = this.buildApiUrl({
      request_type: 'search',
      search_type: 'category',
      q: categoryId,
      rows: '48',
      start: '0',
    });

    const res = await fetch(url.toString(), { headers: this.getHeaders() });
    if (!res.ok) {
      throw new Error(`Bloomreach category returned ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    return this.parseBloomreachResults(data);
  }

  /**
   * Keyword search via Bloomreach Discovery
   */
  async fetchSearch(term) {
    const url = this.buildApiUrl({
      request_type: 'search',
      search_type: 'keyword',
      q: term,
      rows: '48',
      start: '0',
    });

    const res = await fetch(url.toString(), { headers: this.getHeaders() });
    if (!res.ok) {
      throw new Error(`Bloomreach search returned ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    return this.parseBloomreachResults(data);
  }

  /**
   * Parse Bloomreach Discovery API response into normalized product format.
   */
  parseBloomreachResults(data) {
    const docs = data?.response?.docs || [];
    const products = [];

    for (const doc of docs) {
      try {
        const pid = doc.pid;
        if (!pid) continue;

        const title = doc.title || 'Unknown';
        const price = doc.sale_price || doc.price || null;
        const image = doc.thumb_image || null;
        const inStock = doc.availability_status === 'IN_STOCK';

        // Build product URL from PID — Pokemon Center URL pattern:
        // /product/{PID}/{slug} — we use a simplified version
        const slug = title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '');
        const url = `https://www.pokemoncenter.com/product/${pid}/${slug}`;

        products.push({
          id: pid,
          name: title,
          price: price != null ? String(price) : null,
          url,
          image,
          inStock,
        });
      } catch {
        // Skip malformed docs
      }
    }

    return products;
  }

  /**
   * Check stock for a specific SKU via Bloomreach search
   */
  async fetchSkuStock(sku) {
    const pid = sku.pid || sku.id;
    // Search by PID to get current status
    const url = this.buildApiUrl({
      request_type: 'search',
      search_type: 'keyword',
      q: pid,
      rows: '5',
      start: '0',
    });

    const res = await fetch(url.toString(), { headers: this.getHeaders() });
    if (!res.ok) {
      throw new Error(`Bloomreach search returned ${res.status}`);
    }

    const data = await res.json();
    const products = this.parseBloomreachResults(data);
    return products.find(p => p.id === pid) || products[0] || null;
  }

  generateBrUid() {
    // Bloomreach tracking UID — random value is fine for API access
    const uid = Math.floor(Math.random() * 10_000_000_000_000);
    return `uid=${uid}:v=12.0:ts=${Date.now()}:hc=1`;
  }
}

export { PokemonCenterMonitor };

// Allow running standalone: node src/monitors/pokemoncenter.js
const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/monitors/pokemoncenter.js');
if (isMain) {
  const monitor = new PokemonCenterMonitor();
  process.on('SIGINT', () => { monitor.stop(); });
  process.on('SIGTERM', () => { monitor.stop(); });
  monitor.start().catch(err => {
    console.error('Pokemon Center monitor crashed:', err);
    process.exit(1);
  });
}
