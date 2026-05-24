// Best Buy monitor — scrapes search page HTML for product data
// Products are embedded in a React Server Components state blob with GraphQL-like types
import fetch from 'node-fetch';
import { BaseMonitor } from '../base-monitor.js';
import { getProxyAgent } from '../proxy.js';
import { getRandomUserAgent } from '../config.js';

class BestBuyMonitor extends BaseMonitor {
  constructor() {
    super({ retailerKey: 'bestbuy' });
    this.api = this.retailerConfig.api;
  }

  getHeaders() {
    return {
      'User-Agent': getRandomUserAgent(),
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
      'Referer': 'https://www.bestbuy.com/',
      'sec-ch-ua': '"Chromium";v="131", "Not A(Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'same-origin',
    };
  }

  /**
   * Fetch search page with retry.
   * Tries direct first (Akamai less strict on read GETs), then proxy fallback.
   */
  async fetchSearchPage(term) {
    const url = `${this.api.searchUrl}?st=${encodeURIComponent(term)}&cp=1`;
    const maxRetries = 4;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      // First attempt direct, rest through proxy with fresh IPs
      const useProxy = attempt > 0;

      try {
        const opts = {
          headers: this.getHeaders(),
          signal: controller.signal,
          redirect: 'follow',
        };
        if (useProxy) opts.agent = getProxyAgent();

        const res = await fetch(url, opts);
        clearTimeout(timeout);
        const html = await res.text();

        // Validate we got a real response with product data
        if (html.length > 100000 && html.includes('__typename')) {
          return html;
        }

        this.warn(`Attempt ${attempt + 1} (${useProxy ? 'proxy' : 'direct'}): Got ${html.length} chars (no product data)`);
      } catch (err) {
        clearTimeout(timeout);
        this.warn(`Attempt ${attempt + 1} (${useProxy ? 'proxy' : 'direct'}): ${err.message}`);
      }

      if (attempt < maxRetries - 1) await this.sleep(3000);
    }

    throw new Error('Failed to fetch Best Buy search page after retries');
  }

  /**
   * Search Best Buy and parse products from embedded state data
   */
  async fetchCategoryProducts() {
    const allProducts = new Map();

    for (const term of this.retailerConfig.searchTerms) {
      this.log(`Searching: "${term}"`);

      try {
        const html = await this.fetchSearchPage(term);

        // Try primary extraction from the best state script
        const stateScript = this.extractStateScript(html);
        let products = [];

        if (stateScript) {
          products = this.parseProductsFromState(stateScript);
        }

        // Fallback: search ALL large scripts if primary found too few
        if (products.length < 3) {
          this.log(`Primary parse found only ${products.length}, trying all scripts...`);
          products = this.parseProductsFromAllScripts(html);
        }

        this.log(`Found ${products.length} products for "${term}"`);

        for (const p of products) {
          if (!allProducts.has(p.id)) {
            allProducts.set(p.id, p);
          }
        }
      } catch (err) {
        this.error(`Search failed for "${term}": ${err.message}`);
      }

      await this.sleep(3000);
    }

    return [...allProducts.values()];
  }

  /**
   * Extract the largest state script containing product data.
   * Best Buy embeds multiple large scripts — we need the one with the most skuId refs.
   */
  extractStateScript(html) {
    const scripts = html.match(/<script[^>]*>([\s\S]*?)<\/script>/g) || [];
    let best = null;
    let bestScore = 0;

    for (const script of scripts) {
      const content = script.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
      if (content.length < 30000) continue;

      const skuCount = (content.match(/"skuId"/g) || []).length;
      const hasTypename = content.includes('__typename');

      if (hasTypename && skuCount > bestScore) {
        bestScore = skuCount;
        best = content;
      }
    }

    return best;
  }

  /**
   * Parse products from the Best Buy RSC state blob.
   * Products sit in catalog sections with ProductName, fulfillment, and skuId data.
   * SKU IDs can be 7-11 digits (Best Buy moved to longer IDs).
   */
  parseProductsFromState(stateScript) {
    const products = [];

    // Strategy: find ProductName blocks and correlate with nearby data
    const namePattern = /"name"\s*:\s*\{\s*"__typename"\s*:\s*"ProductName"\s*,\s*"short"\s*:\s*"([^"]+)"/g;
    let m;

    while ((m = namePattern.exec(stateScript)) !== null) {
      const shortName = m[1].replace(/\\u0026/g, '&').replace(/\\u[\da-fA-F]{4}/g, c =>
        String.fromCharCode(parseInt(c.slice(2), 16))
      );
      const pos = m.index;

      // Look backward for seller+skuId pairs — each product listing has multiple
      // seller entries: "classification":"1P" (Best Buy direct) or "3P" (marketplace)
      const before = stateScript.slice(Math.max(0, pos - 5000), pos);
      const sellerSkuPairs = [...before.matchAll(/"classification"\s*:\s*"(\dP)"\s*\}\s*,\s*"skuId"\s*:\s*"(\d{7,11})"/g)];

      // Prefer the 1P (Best Buy direct) SKU; skip product if no 1P seller exists
      const firstPartySku = sellerSkuPairs.find(p => p[1] === '1P');
      if (!firstPartySku) continue; // Skip 3P-only products
      const sku = firstPartySku[2];

      // Look forward for fulfillment / button state data
      const after = stateScript.slice(pos, pos + 8000);

      // Button state (ADD_TO_CART, SOLD_OUT, SEE_DETAILS, COMING_SOON, etc.)
      const btnMatch = after.match(/"buttonState"\s*:\s*"([A-Z_]+)"/);
      const buttonState = btnMatch ? btnMatch[1] : null;

      // Price — search in a wide region around the product
      // Best Buy uses customerPrice/displayableCustomerPrice in the RSC blob
      const fullRegion = stateScript.slice(Math.max(0, pos - 3000), pos + 8000);
      const priceMatch = fullRegion.match(/"customerPrice"\s*:\s*([\d.]+)/)
        || fullRegion.match(/"displayableCustomerPrice"\s*:\s*([\d.]+)/)
        || fullRegion.match(/"displayableRegularPrice"\s*:\s*([\d.]+)/);

      // Image
      const imgMatch = fullRegion.match(/"(?:image|piscesHref)"\s*:\s*"(https:\/\/pisces[^"]+)"/)
        || fullRegion.match(/"src"\s*:\s*"(https:\/\/pisces[^"]+)"/);

      // URL
      const pdpMatch = fullRegion.match(/"pdpUrl"\s*:\s*"((?:https:\/\/www\.bestbuy\.com)?\/[^"]+)"/);
      const urlMatch = fullRegion.match(/"url"\s*:\s*"(\/site\/[^"]+\.p[^"]*)"/);

      // ADD_TO_CART = purchasable online, PRE_ORDER = can pre-order
      // IN_STORE_ONLY / SEE_DETAILS / SOLD_OUT / COMING_SOON = not available online
      const inStock = buttonState === 'ADD_TO_CART' || buttonState === 'PRE_ORDER';

      let productUrl;
      if (pdpMatch) {
        productUrl = pdpMatch[1].startsWith('http')
          ? pdpMatch[1]
          : `https://www.bestbuy.com${pdpMatch[1]}`;
      } else if (urlMatch) {
        productUrl = `https://www.bestbuy.com${urlMatch[1]}`;
      } else {
        productUrl = `https://www.bestbuy.com/site/${sku}.p?skuId=${sku}`;
      }

      products.push({
        id: sku,
        name: shortName,
        price: priceMatch ? priceMatch[1] : null,
        url: productUrl,
        image: imgMatch ? imgMatch[1] : null,
        inStock,
        buttonState,
      });
    }

    // Deduplicate by SKU (keep first occurrence which has most data)
    const seen = new Set();
    return products.filter(p => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  }

  /**
   * Fallback: extract products from all scripts in the page.
   * Searches all large scripts, not just the state script.
   */
  parseProductsFromAllScripts(html) {
    const products = [];
    const scripts = html.match(/<script[^>]*>([\s\S]*?)<\/script>/g) || [];

    for (const script of scripts) {
      const content = script.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
      if (content.length < 30000 || !content.includes('ProductName')) continue;

      const parsed = this.parseProductsFromState(content);
      products.push(...parsed);
    }

    // Deduplicate across scripts
    const seen = new Set();
    return products.filter(p => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  }

  /**
   * Check stock for a specific SKU by fetching its product page
   */
  async fetchSkuStock(sku) {
    const url = `https://www.bestbuy.com/site/${sku.sku}.p?skuId=${sku.sku}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const res = await fetch(url, {
        headers: this.getHeaders(),
        agent: getProxyAgent(),
        signal: controller.signal,
        redirect: 'follow',
      });

      clearTimeout(timeout);
      const html = await res.text();

      if (html.length < 10000) return null;

      // Look for button state in the product page
      const btnMatch = html.match(/"buttonState"\s*:\s*"([A-Z_]+)"/);
      const buttonState = btnMatch ? btnMatch[1] : null;

      const inStock = buttonState === 'ADD_TO_CART' || buttonState === 'PRE_ORDER';

      return {
        id: sku.sku,
        name: sku.name || `Best Buy SKU ${sku.sku}`,
        price: null,
        url,
        image: null,
        inStock,
        buttonState,
      };
    } catch (err) {
      clearTimeout(timeout);
      throw err;
    }
  }
}

export { BestBuyMonitor };

// Allow running standalone: node src/monitors/bestbuy.js
const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/monitors/bestbuy.js');
if (isMain) {
  const monitor = new BestBuyMonitor();
  process.on('SIGINT', () => { monitor.stop(); });
  process.on('SIGTERM', () => { monitor.stop(); });
  monitor.start().catch(err => {
    console.error('Best Buy monitor crashed:', err);
    process.exit(1);
  });
}
