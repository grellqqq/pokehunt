// Walmart monitor — scrapes search page HTML for __NEXT_DATA__ product data
// Walmart uses HUMAN Security (PerimeterX) — requires residential proxies and browser-like headers
import fetch from 'node-fetch';
import { randomUUID } from 'node:crypto';
import { BaseMonitor } from '../base-monitor.js';
import { getFreshProxyAgent } from '../proxy.js';
import { config, getRandomUserAgent } from '../config.js';

class WalmartMonitor extends BaseMonitor {
  constructor() {
    super({ retailerKey: 'walmart' });
    this.api = this.retailerConfig.api;
    this.storeId = '2648'; // Default Walmart store
    this.zip = '10001';
  }

  getHeaders() {
    const ua = getRandomUserAgent();
    return {
      'User-Agent': ua,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
      'Referer': 'https://www.walmart.com/',
      'Cookie': this.buildLocationCookies(),
    };
  }

  /**
   * Build location cookies required for accurate stock data
   */
  buildLocationCookies() {
    const acid = randomUUID();
    const timestamp = Date.now();

    const locGuestData = Buffer.from(JSON.stringify({
      intent: 'SHIPPING',
      storeIntent: 'PICKUP',
      mergeFlag: true,
      is498: false,
      pickup: {
        nodeId: this.storeId,
        timestamp,
      },
      postalCode: {
        base: this.zip,
        timestamp,
      },
      validateKey: `prod:v2:${acid}`,
    })).toString('base64url');

    return [
      `ACID=${acid}`,
      `hasACID=true`,
      `hasLocData=1`,
      `assortmentStoreId=${this.storeId}`,
      `locGuestData=${locGuestData}`,
    ].join('; ');
  }

  /**
   * Fetch Walmart search page with retry and fresh proxy each time
   */
  async fetchSearchPage(term) {
    const url = `${this.api.searchUrl}?q=${term.replace(/\s+/g, '+')}&sort=best_seller&page=1&affinityOverride=default`;
    const maxRetries = 4;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);

      try {
        const res = await fetch(url, {
          headers: this.getHeaders(),
          agent: getFreshProxyAgent(),
          signal: controller.signal,
          redirect: 'follow',
        });

        clearTimeout(timeout);
        const html = await res.text();

        // Check for valid response
        if (html.includes('__NEXT_DATA__') || html.includes('itemStacks')) {
          return html;
        }

        // Check for bot detection
        if (html.includes('Press & Hold') || html.includes('robot') || html.includes('blocked')) {
          this.warn(`Attempt ${attempt + 1}: Bot detection triggered`);
        } else {
          this.warn(`Attempt ${attempt + 1}: ${html.length} chars, no product data`);
        }
      } catch (err) {
        clearTimeout(timeout);
        this.warn(`Attempt ${attempt + 1}: ${err.message}`);
      }

      if (attempt < maxRetries - 1) await this.sleep(5000);
    }

    throw new Error('Failed to fetch Walmart search page after retries');
  }

  /**
   * Search Walmart and parse products from __NEXT_DATA__ JSON
   */
  async fetchCategoryProducts() {
    const allProducts = new Map();

    for (const term of this.retailerConfig.searchTerms) {
      this.log(`Searching: "${term}"`);

      try {
        const html = await this.fetchSearchPage(term);
        const products = this.parseSearchPage(html);
        this.log(`Found ${products.length} products for "${term}"`);

        for (const p of products) {
          if (!allProducts.has(p.id)) {
            allProducts.set(p.id, p);
          }
        }
      } catch (err) {
        this.error(`Search failed for "${term}": ${err.message}`);
      }

      await this.sleep(5000);
    }

    return [...allProducts.values()];
  }

  /**
   * Parse products from Walmart search page HTML
   */
  parseSearchPage(html) {
    const products = [];

    // Method 1: Extract from __NEXT_DATA__ script
    const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (nextDataMatch) {
      try {
        const nextData = JSON.parse(nextDataMatch[1]);
        const items = this.extractItemsFromNextData(nextData);
        products.push(...items);
      } catch (err) {
        this.warn(`Failed to parse __NEXT_DATA__: ${err.message}`);
      }
    }

    // Method 2: If __NEXT_DATA__ didn't work, try regex extraction
    if (products.length === 0) {
      const regexProducts = this.extractFromHtmlRegex(html);
      products.push(...regexProducts);
    }

    return products;
  }

  /**
   * Extract products from parsed __NEXT_DATA__ JSON
   */
  extractItemsFromNextData(nextData) {
    const products = [];

    try {
      // Primary path — confirmed working
      const searchResult = nextData?.props?.pageProps?.initialData?.searchResult;
      const itemStacks = searchResult?.itemStacks || [];

      for (const stack of itemStacks) {
        const items = stack.items || stack.products || [];
        for (const item of items) {
          const parsed = this.parseWalmartItem(item);
          if (parsed) products.push(parsed);
        }
      }
    } catch (err) {
      this.warn(`Error navigating __NEXT_DATA__: ${err.message}`);
    }

    return products;
  }

  /**
   * Parse a single Walmart item into normalized format
   */
  parseWalmartItem(item) {
    try {
      // Filter out ads and non-product entries
      if (item.__typename && item.__typename !== 'Product') return null;
      if (!item.id && !item.usItemId && !item.itemId) return null;

      // Only show products sold by Walmart.com (skip third-party marketplace sellers)
      // sellerType: 'INTERNAL' = Walmart 1P, 'EXTERNAL' = 3P marketplace
      const sellerType = item.sellerType || '';
      const sellerName = item.sellerName || '';

      // Explicit 3P check via sellerType
      if (sellerType === 'EXTERNAL') {
        this.log(`Skipping 3P listing (sellerType=EXTERNAL): "${sellerName || 'unknown seller'}"`);
        return null;
      }

      // If sellerName is present and not Walmart.com, skip it
      if (sellerName && sellerName !== 'Walmart.com') {
        this.log(`Skipping 3P listing (sellerName="${sellerName}")`);
        return null;
      }

      // If neither field confirms Walmart.com 1P, skip — better to miss than to false-alert
      if (!sellerType && !sellerName) {
        this.log(`Skipping item ${item.usItemId || item.id}: no seller info, cannot confirm Walmart.com 1P`);
        return null;
      }

      const id = String(item.usItemId || item.id || item.itemId);
      const name = item.name || item.title || 'Unknown';

      // Price extraction — linePrice is "$44.84", strip the dollar sign
      const priceInfo = item.priceInfo || {};
      const rawPrice = priceInfo.linePrice || priceInfo.itemPrice || null;
      const price = rawPrice
        ? String(rawPrice).replace(/[^0-9.]/g, '') || null
        : priceInfo.currentPrice?.price
          ? String(priceInfo.currentPrice.price)
          : null;

      const image = item.imageInfo?.thumbnailUrl
        || item.image
        || item.thumbnailUrl
        || null;
      const canonicalUrl = item.canonicalUrl || item.productPageUrl;
      const url = canonicalUrl
        ? `https://www.walmart.com${canonicalUrl}`
        : `https://www.walmart.com/ip/${id}`;

      // Availability check
      const availStatus = item.availabilityStatusV2?.value
        || item.availabilityStatus
        || item.availabilityStatusDisplayValue
        || '';

      const inStock = availStatus === 'IN_STOCK'
        || availStatus === 'AVAILABLE'
        || item.canAddToCart === true
        || (item.showAtc === true);

      return {
        id,
        name,
        price: price ? String(price) : null,
        url,
        image,
        inStock,
        availStatus,
      };
    } catch {
      return null;
    }
  }

  /**
   * Fallback: Extract products from HTML using regex patterns
   */
  extractFromHtmlRegex(html) {
    const products = [];

    // Find usItemId positions and extract surrounding context
    const itemPattern = /"usItemId"\s*:\s*"(\d+)"/g;
    let m;
    const seen = new Set();

    while ((m = itemPattern.exec(html)) !== null) {
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);

      // Get surrounding context — look back 500 and forward 3000 chars
      const context = html.slice(Math.max(0, m.index - 500), m.index + 3000);

      // Only include Walmart.com 1P items — skip 3P sellers and anything without seller info
      const sellerTypeMatch = context.match(/"sellerType"\s*:\s*"([^"]+)"/);
      const sellerMatch = context.match(/"sellerName"\s*:\s*"([^"]+)"/);

      if (sellerTypeMatch && sellerTypeMatch[1] === 'EXTERNAL') continue;
      if (sellerMatch && sellerMatch[1] !== 'Walmart.com') continue;
      // Require at least one seller signal confirming Walmart.com 1P
      if (!sellerTypeMatch && !sellerMatch) continue;

      // Product name — must be a non-numeric string (avoid matching numeric fields)
      const nameMatch = context.match(/"name"\s*:\s*"([A-Za-z][^"]{5,})"/);
      if (!nameMatch) continue;
      const name = nameMatch[1].replace(/\\u[\da-fA-F]{4}/g, c =>
        String.fromCharCode(parseInt(c.slice(2), 16))
      );

      const priceMatch = context.match(/"linePrice"\s*:\s*"\$?([\d.]+)"/)
        || context.match(/"price"\s*:\s*([\d.]+)/);
      const imageMatch = context.match(/"thumbnailUrl"\s*:\s*"(https:\/\/[^"]+)"/);
      const availMatch = context.match(/"availabilityStatusV2"[^}]*"value"\s*:\s*"([A-Z_]+)"/)
        || context.match(/"availabilityStatus"\s*:\s*"([A-Z_]+)"/);
      const urlMatch = context.match(/"canonicalUrl"\s*:\s*"(\/ip\/[^"]+)"/);

      const availStatus = availMatch ? availMatch[1] : '';
      const inStock = availStatus === 'IN_STOCK' || availStatus === 'AVAILABLE';

      products.push({
        id,
        name,
        price: priceMatch ? priceMatch[1] : null,
        url: urlMatch ? `https://www.walmart.com${urlMatch[1]}` : `https://www.walmart.com/ip/${id}`,
        image: imageMatch ? imageMatch[1] : null,
        inStock,
        availStatus,
      });
    }

    return products;
  }

  /**
   * Check stock for a specific item (focused SKU monitoring)
   */
  async fetchSkuStock(sku) {
    const url = `https://www.walmart.com/ip/${sku.itemId}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const res = await fetch(url, {
        headers: this.getHeaders(),
        agent: getFreshProxyAgent(),
        signal: controller.signal,
        redirect: 'follow',
      });

      clearTimeout(timeout);
      const html = await res.text();

      // Parse __NEXT_DATA__ from product page
      const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!nextDataMatch) return null;

      const nextData = JSON.parse(nextDataMatch[1]);
      const product = nextData?.props?.pageProps?.initialData?.data?.product;
      if (!product) return null;

      // Only alert on Walmart.com 1P listings — skip third-party marketplace sellers
      // sellerType is a top-level field: 'EXTERNAL' = 3P, 'INTERNAL' = Walmart.com 1P
      const sellerType = product.sellerType || '';
      const sellerDisplayName = product.sellerDisplayName || product.sellerName || '';
      if (sellerType === 'EXTERNAL') {
        this.log(`SKU ${sku.itemId}: skipping third-party seller "${sellerDisplayName}"`);
        return null;
      }

      const price = product.priceInfo?.currentPrice?.price || null;

      // Also enforce max price filter (catches overpriced reseller listings even if seller name matches)
      if (price && parseFloat(price) > config.filters.maxPrice) {
        this.log(`SKU ${sku.itemId}: skipping overpriced listing ($${price})`);
        return null;
      }

      const availStatus = product.availabilityStatus?.value
        || product.availabilityStatus
        || '';
      const inStock = availStatus === 'IN_STOCK' || availStatus === 'AVAILABLE';

      return {
        id: sku.itemId,
        name: sku.name || product.name || `Walmart Item ${sku.itemId}`,
        price: price ? String(price) : null,
        url,
        image: product.imageInfo?.thumbnailUrl || null,
        inStock,
        availStatus,
      };
    } catch (err) {
      clearTimeout(timeout);
      throw err;
    }
  }
}

export { WalmartMonitor };

// Allow running standalone: node src/monitors/walmart.js
const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/monitors/walmart.js');
if (isMain) {
  const monitor = new WalmartMonitor();
  process.on('SIGINT', () => { monitor.stop(); });
  process.on('SIGTERM', () => { monitor.stop(); });
  monitor.start().catch(err => {
    console.error('Walmart monitor crashed:', err);
    process.exit(1);
  });
}
