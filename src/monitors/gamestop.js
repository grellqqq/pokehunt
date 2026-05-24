// GameStop monitor — uses Constructor.io search API for product discovery
// GameStop uses Cloudflare managed challenge which blocks node-fetch to their site directly.
// Constructor.io (ac.cnstrc.com) is their search backend and doesn't require Cloudflare cookies.
//
// Stock detection strategy:
// Constructor.io doesn't include lifecycleStatus in per-result data, but it IS available
// as a facet filter. So we use a two-phase approach:
// 1. Fetch all Pokemon TCG products (Active + Pre-Release) to discover the product catalog
// 2. Fetch only lifecycleStatus=Active products to determine which are in stock
// Products in the Active set = in stock. Everything else = out of stock.
import fetch from 'node-fetch';
import { BaseMonitor } from '../base-monitor.js';
import { getRandomUserAgent } from '../config.js';

class GameStopMonitor extends BaseMonitor {
  constructor() {
    super({ retailerKey: 'gamestop' });
    this.api = this.retailerConfig.api;
  }

  getHeaders() {
    return {
      'User-Agent': getRandomUserAgent(),
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'Origin': 'https://www.gamestop.com',
      'Referer': 'https://www.gamestop.com/',
    };
  }

  /**
   * Two-phase product discovery:
   * 1. Browse Pokemon TCG category for Active + Pre-Release products (catalog discovery)
   * 2. Separate query for Active-only to determine in-stock status
   */
  async fetchCategoryProducts() {
    const allProducts = new Map();

    // Phase 1: Discover products from browse + search
    for (const browsePath of this.retailerConfig.browsePaths) {
      this.log(`Browsing: "${browsePath.name}"`);
      try {
        const products = await this.fetchConstructorApi('browse', browsePath.groupId, null);
        this.log(`Found ${products.length} products for "${browsePath.name}"`);
        for (const p of products) {
          if (!allProducts.has(p.id)) allProducts.set(p.id, p);
        }
      } catch (err) {
        this.error(`Browse failed for "${browsePath.name}": ${err.message}`);
      }
      await this.sleep(2000);
    }

    for (const term of this.retailerConfig.searchTerms) {
      this.log(`Searching: "${term}"`);
      try {
        const products = await this.fetchConstructorApi('search', null, term);
        this.log(`Found ${products.length} products for "${term}"`);
        for (const p of products) {
          if (!allProducts.has(p.id)) allProducts.set(p.id, p);
        }
      } catch (err) {
        this.error(`Search failed for "${term}": ${err.message}`);
      }
      await this.sleep(2000);
    }

    if (allProducts.size === 0) return [];

    // Phase 2: Check which products are Active (= in stock)
    this.log(`Checking Active status for ${allProducts.size} products...`);
    const activeIds = await this.fetchActiveProductIds();
    this.log(`${activeIds.size} products currently Active (in stock)`);

    // Mark products as in-stock if they're in the Active set
    for (const product of allProducts.values()) {
      product.inStock = activeIds.has(product.id);
    }

    return [...allProducts.values()];
  }

  /**
   * Fetch all product IDs with lifecycleStatus=Active in the Pokemon TCG category.
   * These are the products currently purchasable on GameStop.
   */
  async fetchActiveProductIds() {
    const activeIds = new Set();

    try {
      const url = this.buildBrowseUrl('tcg-trading-cards', {
        'filters[lifecycleStatus]': 'Active',
        'filters[franchise]': 'Pokemon',
      });

      const res = await fetch(url.toString(), {
        headers: this.getHeaders(),
      });

      if (!res.ok) return activeIds;

      const data = await res.json();
      const results = data?.response?.results || [];
      for (const r of results) {
        const id = r.data?.id;
        if (id) activeIds.add(String(id));
      }
    } catch (err) {
      this.warn(`Active status check failed: ${err.message}`);
    }

    // Also check search-based Active results
    try {
      const url = this.buildSearchUrl('pokemon tcg', {
        'filters[lifecycleStatus]': 'Active',
      });

      const res = await fetch(url.toString(), {
        headers: this.getHeaders(),
      });

      if (!res.ok) return activeIds;

      const data = await res.json();
      const results = data?.response?.results || [];
      for (const r of results) {
        const id = r.data?.id;
        if (id) activeIds.add(String(id));
      }
    } catch {
      // Non-critical — browse check is primary
    }

    return activeIds;
  }

  /**
   * Unified Constructor.io API fetch — handles both browse and search
   */
  async fetchConstructorApi(mode, groupId, searchTerm) {
    const extraFilters = {};
    // Include Active and Pre-Release products for monitoring
    // (We want to track Pre-Release so we detect when they go Active)

    let url;
    if (mode === 'browse') {
      url = this.buildBrowseUrl(groupId, extraFilters);
    } else {
      url = this.buildSearchUrl(searchTerm, extraFilters);
    }

    const res = await fetch(url.toString(), {
      headers: this.getHeaders(),
    });

    if (!res.ok) {
      throw new Error(`Constructor.io ${mode} returned ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    const results = data?.response?.results || [];
    return this.parseResults(results);
  }

  buildBrowseUrl(groupId, extraFilters = {}) {
    const url = new URL(`${this.api.baseUrl}/browse/group_id/${groupId}`);
    url.searchParams.set('key', this.api.key);
    url.searchParams.set('i', this.generateClientId());
    url.searchParams.set('s', '1');
    url.searchParams.set('num_results_per_page', '48');
    url.searchParams.set('page', '1');
    url.searchParams.set('filters[condition]', 'New');
    url.searchParams.set('filters[franchise]', 'Pokemon');
    for (const [k, v] of Object.entries(extraFilters)) {
      url.searchParams.set(k, v);
    }
    return url;
  }

  buildSearchUrl(term, extraFilters = {}) {
    const url = new URL(`${this.api.baseUrl}/search/${encodeURIComponent(term)}`);
    url.searchParams.set('key', this.api.key);
    url.searchParams.set('i', this.generateClientId());
    url.searchParams.set('s', '1');
    url.searchParams.set('num_results_per_page', '48');
    url.searchParams.set('page', '1');
    url.searchParams.set('filters[condition]', 'New');
    for (const [k, v] of Object.entries(extraFilters)) {
      url.searchParams.set(k, v);
    }
    return url;
  }

  /**
   * Parse Constructor.io results into normalized product format.
   * inStock is set to false initially — updated by the Active check in fetchCategoryProducts.
   */
  parseResults(results) {
    const products = [];

    for (const result of results) {
      try {
        const data = result.data || {};
        const id = data.id;
        if (!id) continue;

        const name = result.value || 'Unknown';
        const price = data.price || null;
        const image = data.image_url || null;
        const productUrl = data.url
          ? `https://www.gamestop.com${data.url}`
          : `https://www.gamestop.com/search/?q=${encodeURIComponent(name)}`;

        products.push({
          id: String(id),
          name,
          price: price != null ? String(price) : null,
          url: productUrl,
          image,
          inStock: false, // Updated by Active check
        });
      } catch {
        // Skip malformed results
      }
    }

    return products;
  }

  /**
   * Check stock for a specific SKU using Constructor.io search
   */
  async fetchSkuStock(sku) {
    const searchId = sku.sku || sku.id || sku.name;
    const url = new URL(`${this.api.baseUrl}/search/${encodeURIComponent(searchId)}`);
    url.searchParams.set('key', this.api.key);
    url.searchParams.set('i', this.generateClientId());
    url.searchParams.set('s', '1');
    url.searchParams.set('num_results_per_page', '5');
    url.searchParams.set('page', '1');

    const res = await fetch(url.toString(), {
      headers: this.getHeaders(),
    });

    if (!res.ok) {
      throw new Error(`Constructor.io search returned ${res.status}`);
    }

    const data = await res.json();
    const results = data?.response?.results || [];
    if (results.length === 0) return null;

    const parsed = this.parseResults(results);
    const match = parsed.find(p => p.id === String(sku.sku || sku.id)) || parsed[0];
    if (!match) return null;

    // Check if this specific product is Active
    const activeIds = await this.fetchActiveProductIds();
    match.inStock = activeIds.has(match.id);

    return match;
  }

  generateClientId() {
    return String(Math.floor(Math.random() * 1_000_000_000));
  }
}

export { GameStopMonitor };

// Allow running standalone: node src/monitors/gamestop.js
const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/monitors/gamestop.js');
if (isMain) {
  const monitor = new GameStopMonitor();
  process.on('SIGINT', () => { monitor.stop(); });
  process.on('SIGTERM', () => { monitor.stop(); });
  monitor.start().catch(err => {
    console.error('GameStop monitor crashed:', err);
    process.exit(1);
  });
}
