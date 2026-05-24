// Target monitor — uses Redsky API for product search + fulfillment
import fetch from 'node-fetch';
import { BaseMonitor } from '../base-monitor.js';
import { getFreshProxyAgent } from '../proxy.js';
import { getRandomUserAgent } from '../config.js';

class TargetMonitor extends BaseMonitor {
  constructor() {
    super({ retailerKey: 'target' });
    this.api = this.retailerConfig.api;
    // Use a real physical store for fulfillment checks (Minneapolis Nicollet Mall)
    this.storeId = '1375';
    this.zip = '55403';
    this.state = 'MN';
  }

  getHeaders() {
    return {
      'User-Agent': getRandomUserAgent(),
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://www.target.com/',
      'Origin': 'https://www.target.com',
    };
  }

  /**
   * Two-step process:
   * 1. Search for Pokemon TCG products (get TCINs, names, prices, images)
   * 2. Batch-check fulfillment for all discovered TCINs
   */
  async fetchCategoryProducts() {
    // Step 1: Search to discover products
    const discoveredProducts = new Map();

    for (const keyword of this.retailerConfig.searchTerms) {
      const url = new URL(`${this.api.baseUrl}/web/plp_search_v2`);
      url.searchParams.set('key', this.api.searchKey);
      url.searchParams.set('keyword', keyword);
      url.searchParams.set('count', '24');
      url.searchParams.set('offset', '0');
      url.searchParams.set('channel', 'WEB');
      url.searchParams.set('page', `/s/${keyword}`);
      url.searchParams.set('page', `/s/${keyword}`);
      url.searchParams.set('visitor_id', this.generateVisitorId());
      url.searchParams.set('is_bot', 'false');
      url.searchParams.set('platform', 'desktop');
      url.searchParams.set('pricing_context', 'digital');
      url.searchParams.set('default_purchasability_filter', 'false'); // false = discover unlisted/pre-drop items too
      url.searchParams.set('pricing_store_id', this.storeId);
      url.searchParams.set('store_id', this.storeId);
      url.searchParams.set('has_store_id', 'true');
      url.searchParams.set('has_pricing_store_id', 'true');
      url.searchParams.set('zip', this.zip);
      url.searchParams.set('state', this.state);

      this.log(`Searching: "${keyword.replace(/\+/g, ' ')}"`);

      const res = await fetch(url.toString(), {
        headers: this.getHeaders(),
        agent: getFreshProxyAgent(),
      });

      if (!res.ok) {
        if (res.status === 407 || res.status === 429) {
          // API key suspended or rate limited — back off aggressively
          this.warn(`Rate limited (${res.status}) — backing off 5 minutes`);
          await this.sleep(300_000);
        }
        throw new Error(`Target search returned ${res.status}: ${res.statusText}`);
      }

      const data = await res.json();
      const items = data?.data?.search?.products || [];

      this.log(`Found ${items.length} products for "${keyword.replace(/\+/g, ' ')}"`);

      for (const item of items) {
        const parsed = this.parseSearchItem(item);
        if (parsed && !discoveredProducts.has(parsed.id)) {
          discoveredProducts.set(parsed.id, parsed);
        }
      }

      await this.sleep(1500);
    }

    // Step 2: Batch fulfillment check for all discovered TCINs
    const tcins = [...discoveredProducts.keys()];
    if (tcins.length === 0) return [];

    this.log(`Checking fulfillment for ${tcins.length} products...`);

    // Check in batches of 10
    for (let i = 0; i < tcins.length; i += 10) {
      const batch = tcins.slice(i, i + 10);
      await this.checkFulfillmentBatch(batch, discoveredProducts);
      if (i + 10 < tcins.length) await this.sleep(1000);
    }

    return [...discoveredProducts.values()];
  }

  /**
   * Check fulfillment status for a batch of TCINs
   */
  async checkFulfillmentBatch(tcins, productMap) {
    for (const tcin of tcins) {
      try {
        const url = new URL(`${this.api.baseUrl}/web/product_fulfillment_v1`);
        url.searchParams.set('key', this.api.searchKey);
        url.searchParams.set('tcin', tcin);
        url.searchParams.set('store_id', this.storeId);
        url.searchParams.set('pricing_store_id', this.storeId);
        url.searchParams.set('has_pricing_store_id', 'true');
        url.searchParams.set('zip', this.zip);
        url.searchParams.set('state', this.state);
        url.searchParams.set('is_bot', 'false');
        url.searchParams.set('visitor_id', this.generateVisitorId());
        url.searchParams.set('channel', 'WEB');

        const res = await fetch(url.toString(), {
          headers: this.getHeaders(),
          agent: getFreshProxyAgent(),
        });

        if (!res.ok && res.status !== 206) continue;

        const data = await res.json();
        const fulfillment = data?.data?.product?.fulfillment;
        if (!fulfillment) continue;

        const shipping = fulfillment.shipping_options?.availability_status;
        const pickup = fulfillment.store_options?.[0]?.order_pickup?.availability_status;
        const soldOut = fulfillment.sold_out;

        // Only count online-purchasable stock (shipping or order pickup)
        // Skip in_store_only — not useful for a stock monitor
        const inStock = !soldOut && (
          shipping === 'IN_STOCK'
          || shipping === 'LIMITED_STOCK'
          || pickup === 'IN_STOCK'
          || pickup === 'LIMITED_STOCK'
        );

        const product = productMap.get(tcin);
        if (product) {
          product.inStock = inStock;
          product.quantity = fulfillment.shipping_options?.available_to_promise_quantity || 0;
        }

        // Delay between individual fulfillment checks to avoid rate limiting
        await this.sleep(1500);
      } catch {
        // Skip failed individual checks
      }
    }
  }

  /**
   * Parse a search result item into our normalized format
   */
  parseSearchItem(item) {
    try {
      const tcin = item.tcin;
      if (!tcin) return null;

      // Skip third-party marketplace sellers — only show Target-sold products
      // 1P products have no product_vendors; 3P have vendor entries like "Collectors Emporium"
      const vendors = item.item?.product_vendors;
      if (vendors && vendors.length > 0) return null;

      const title = item.item?.product_description?.title || 'Unknown Product';
      const price = item.price?.formatted_current_price
        || item.price?.current_retail
        || null;
      const image = item.item?.enrichment?.images?.primary_image_url || null;
      const buyUrl = item.item?.enrichment?.buy_url;
      const url = buyUrl || `https://www.target.com/p/-/A-${tcin}`;

      return {
        id: tcin,
        name: this.cleanHtml(title),
        price: this.formatPrice(price),
        url,
        image,
        inStock: false, // Will be updated by fulfillment check
      };
    } catch {
      return null;
    }
  }

  /**
   * Check stock for a specific TCIN (focused SKU monitoring).
   * If sku.firstPartyOnly is set, skips 3P marketplace sellers.
   * If sku.maxPrice is set, skips listings above that price (reseller guard).
   */
  async fetchSkuStock(sku) {
    // Use plp_search_v2 so we get vendor + price info alongside fulfillment
    const searchUrl = new URL(`${this.api.baseUrl}/web/plp_search_v2`);
    searchUrl.searchParams.set('key', this.api.searchKey);
    searchUrl.searchParams.set('keyword', sku.name || sku.tcin);
    searchUrl.searchParams.set('count', '24');
    searchUrl.searchParams.set('offset', '0');
    searchUrl.searchParams.set('channel', 'WEB');
    searchUrl.searchParams.set('page', `/s/${sku.name || sku.tcin}`);
    searchUrl.searchParams.set('visitor_id', this.generateVisitorId());
    searchUrl.searchParams.set('is_bot', 'false');
    searchUrl.searchParams.set('platform', 'desktop');
    searchUrl.searchParams.set('pricing_context', 'digital');
    searchUrl.searchParams.set('default_purchasability_filter', 'false');
    searchUrl.searchParams.set('pricing_store_id', this.storeId);
    searchUrl.searchParams.set('store_id', this.storeId);
    searchUrl.searchParams.set('has_store_id', 'true');
    searchUrl.searchParams.set('has_pricing_store_id', 'true');
    searchUrl.searchParams.set('zip', this.zip);
    searchUrl.searchParams.set('state', this.state);

    const searchRes = await fetch(searchUrl.toString(), {
      headers: this.getHeaders(),
      agent: getFreshProxyAgent(),
    });

    let vendorInfo = null;
    let priceInfo = null;

    if (searchRes.ok) {
      const searchData = await searchRes.json();
      const items = searchData?.data?.search?.products || [];
      const match = items.find(p => p.tcin === sku.tcin);
      if (match) {
        vendorInfo = match.item?.product_vendors || null;
        priceInfo = match.price?.current_retail || null;
      }
    }

    // 1P check: if firstPartyOnly is set, we MUST confirm 1P status before alerting.
    // If search didn't return the TCIN at all, we can't verify — skip to avoid false alerts.
    if (sku.firstPartyOnly) {
      if (vendorInfo === null) {
        // TCIN not found in search results — can't confirm 1P, skip
        this.log(`SKU ${sku.tcin} (${sku.name}) — not found in search, can't confirm 1P status, skipping`);
        return null;
      }
      if (vendorInfo.length > 0) {
        // Has vendor entries = 3P marketplace seller
        this.log(`SKU ${sku.tcin} (${sku.name}) — 3P seller (${vendorInfo[0]?.vendor_name}), skipping`);
        return null;
      }
    }

    // Price guard: if maxPrice is set and current price exceeds it, skip
    if (sku.maxPrice && priceInfo && priceInfo > sku.maxPrice) {
      this.log(`SKU ${sku.tcin} (${sku.name}) — price $${priceInfo} exceeds max $${sku.maxPrice}, skipping`);
      return null;
    }

    await this.sleep(1000);

    // Now check fulfillment
    const url = new URL(`${this.api.baseUrl}/web/product_fulfillment_v1`);
    url.searchParams.set('key', this.api.searchKey);
    url.searchParams.set('tcin', sku.tcin);
    url.searchParams.set('store_id', this.storeId);
    url.searchParams.set('pricing_store_id', this.storeId);
    url.searchParams.set('has_pricing_store_id', 'true');
    url.searchParams.set('zip', this.zip);
    url.searchParams.set('state', this.state);
    url.searchParams.set('is_bot', 'false');
    url.searchParams.set('visitor_id', this.generateVisitorId());
    url.searchParams.set('channel', 'WEB');

    const res = await fetch(url.toString(), {
      headers: this.getHeaders(),
      agent: getFreshProxyAgent(),
    });

    if (!res.ok && res.status !== 206) {
      throw new Error(`Target fulfillment returned ${res.status}`);
    }

    const data = await res.json();
    const product = data?.data?.product;
    if (!product) return null;

    const fulfillment = product.fulfillment || {};
    const shipping = fulfillment.shipping_options?.availability_status;
    const pickup = fulfillment.store_options?.[0]?.order_pickup?.availability_status;
    const soldOut = fulfillment.sold_out;

    const inStock = !soldOut && (
      shipping === 'IN_STOCK'
      || shipping === 'LIMITED_STOCK'
      || pickup === 'IN_STOCK'
      || pickup === 'LIMITED_STOCK'
    );

    return {
      id: sku.tcin,
      name: sku.name || `Target TCIN ${sku.tcin}`,
      price: priceInfo ? String(priceInfo) : null,
      url: `https://www.target.com/p/-/A-${sku.tcin}`,
      image: null,
      inStock,
      quantity: fulfillment.shipping_options?.available_to_promise_quantity || 0,
    };
  }

  cleanHtml(str) {
    return str
      // Decode all numeric HTML entities (&#233; &#8212; &#8217; etc.)
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/<[^>]*>/g, '');
  }

  formatPrice(price) {
    if (!price) return null;
    if (typeof price === 'number') return price.toFixed(2);
    const match = String(price).match(/[\d.]+/);
    return match ? match[0] : null;
  }

  generateVisitorId() {
    return String(Math.floor(Math.random() * 1_000_000_000));
  }
}

export { TargetMonitor };

// Allow running standalone: node src/monitors/target.js
const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/monitors/target.js');
if (isMain) {
  const monitor = new TargetMonitor();
  process.on('SIGINT', () => { monitor.stop(); });
  process.on('SIGTERM', () => { monitor.stop(); });
  monitor.start().catch(err => {
    console.error('Target monitor crashed:', err);
    process.exit(1);
  });
}
