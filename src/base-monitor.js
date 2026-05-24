// Base monitor class — handles polling loop, state diffing, backoff, notifications
import { config } from './config.js';
import { sendStockAlert, sendStatusMessage } from './discord.js';
import { proxyHealth } from './proxy-health.js';
import { logDrop } from './drop-logger.js';

export class BaseMonitor {
  /**
   * @param {object} opts
   * @param {string} opts.retailerKey - Key in config.retailers (e.g. 'target')
   * @param {string} opts.name - Display name
   */
  constructor({ retailerKey }) {
    const retailerConfig = config.retailers[retailerKey];
    if (!retailerConfig) {
      throw new Error(`Unknown retailer: ${retailerKey}`);
    }

    this.retailerKey = retailerKey;
    this.name = retailerConfig.name;
    this.color = retailerConfig.color;
    this.webhookUrl = retailerConfig.webhookUrl;
    this.retailerConfig = retailerConfig;

    // Stock state: Map<productId, { inStock, lastSeen, product }>
    this.stockState = new Map();

    // Warmup: first cycle populates state without sending alerts
    this.warmedUp = false;

    // Error backoff tracking
    this.consecutiveErrors = 0;
    this.currentBackoff = config.intervals.errorBackoff.initial;

    // Running state
    this.running = false;
    this.categoryTimer = null;
    this.skuTimer = null;
  }

  log(msg, ...args) {
    const ts = new Date().toISOString().slice(11, 23);
    console.log(`[${ts}] [${this.name}] ${msg}`, ...args);
  }

  warn(msg, ...args) {
    const ts = new Date().toISOString().slice(11, 23);
    console.warn(`[${ts}] [${this.name}] ⚠ ${msg}`, ...args);
  }

  error(msg, ...args) {
    const ts = new Date().toISOString().slice(11, 23);
    console.error(`[${ts}] [${this.name}] ✖ ${msg}`, ...args);
  }

  // Override in subclass: fetch all products from category search
  async fetchCategoryProducts() {
    throw new Error('fetchCategoryProducts() must be implemented');
  }

  // Override in subclass: check stock for a specific SKU
  async fetchSkuStock(sku) {
    throw new Error('fetchSkuStock() must be implemented');
  }

  /**
   * Filter products based on config blocklist and max price.
   * Removes non-TCG accessories, Japanese products, and scalper-priced items.
   */
  filterProducts(products) {
    const { nameBlocklist, nameBlocklistPatterns, maxPrice } = config.filters;
    const before = products.length;

    const filtered = products.filter(product => {
      const nameLower = product.name.toLowerCase();

      // Check simple blocklist terms
      for (const term of nameBlocklist) {
        if (nameLower.includes(term)) {
          return false;
        }
      }

      // Check regex patterns
      for (const pattern of nameBlocklistPatterns) {
        if (pattern.test(product.name)) {
          return false;
        }
      }

      // Max price filter — skip scalper-priced items
      if (maxPrice && product.price) {
        const price = parseFloat(product.price);
        if (!isNaN(price) && price > maxPrice) {
          return false;
        }
      }

      return true;
    });

    const removed = before - filtered.length;
    if (removed > 0) {
      this.log(`Filtered out ${removed} products (blocklist/price)`);
    }

    return filtered;
  }

  /**
   * Process products from a category sweep.
   * Diffs against known state, sends alerts for new in-stock items.
   * During warmup (first cycle), populates state without sending alerts.
   * @param {Array<object>} products - [{ id, name, price, url, image, inStock }]
   */
  async processProducts(products) {
    let newInStock = 0;
    let backInStock = 0;

    for (const product of products) {
      const prev = this.stockState.get(product.id);

      if (product.inStock) {
        if (!prev || !prev.inStock) {
          const alertType = prev ? 'back_in_stock' : 'in_stock';
          if (prev) backInStock++;
          else newInStock++;

          if (this.warmedUp) {
            // Normal mode: send Discord alerts for stock changes
            this.log(`${alertType.toUpperCase()}: ${product.name} ($${product.price || '?'})`);

            await sendStockAlert(this.webhookUrl, {
              name: product.name,
              price: product.price,
              url: product.url,
              image: product.image,
              retailer: this.name,
              color: this.color,
              sku: product.id,
              id: product.id,
            }, alertType);

            // Log drop time for pattern analysis
            logDrop({
              retailer: this.name,
              productId: product.id,
              productName: product.name,
              price: product.price,
              eventType: alertType,
            });
          }
        }

        this.stockState.set(product.id, {
          inStock: true,
          lastSeen: Date.now(),
          product,
        });
      } else {
        // Track out-of-stock items so we can detect restocks
        if (prev && prev.inStock && this.warmedUp) {
          this.log(`OUT OF STOCK: ${product.name}`);
        }
        this.stockState.set(product.id, {
          inStock: false,
          lastSeen: Date.now(),
          product,
        });
      }
    }

    if (this.warmedUp && (newInStock || backInStock)) {
      this.log(`Found ${newInStock} new + ${backInStock} restocked (${products.length} total scanned)`);
    }
  }

  // Reset error backoff on success
  resetBackoff() {
    this.consecutiveErrors = 0;
    this.currentBackoff = config.intervals.errorBackoff.initial;
  }

  // Calculate next backoff delay
  getBackoffDelay() {
    this.consecutiveErrors++;
    const delay = this.currentBackoff;
    this.currentBackoff = Math.min(
      this.currentBackoff * config.intervals.errorBackoff.multiplier,
      config.intervals.errorBackoff.max
    );
    return delay;
  }

  // Category sweep loop
  async categorySweepLoop() {
    while (this.running) {
      // If proxy circuit is open, wait here until it recovers (no hammering retailers)
      await proxyHealth.waitForProxy();
      if (!this.running) break;

      try {
        const rawProducts = await this.fetchCategoryProducts();
        const products = this.filterProducts(rawProducts);
        await this.processProducts(products);
        proxyHealth.reportProxySuccess();
        this.resetBackoff();

        // After first successful cycle, transition from warmup to live
        if (!this.warmedUp && products.length > 0) {
          const inStock = [...this.stockState.values()].filter(s => s.inStock).length;
          this.warmedUp = true;
          this.log(`Warmup complete: tracking ${this.stockState.size} products (${inStock} in stock). Now alerting on changes only.`);
          await sendStatusMessage(
            this.webhookUrl,
            `✅ **${this.name} Monitor Warmed Up** — Tracking ${this.stockState.size} products (${inStock} currently in stock). Alerting on changes only.`
          );
        }

        const sweepInterval = this.retailerConfig.intervals?.categorySweep || config.intervals.categorySweep;
        await this.sleep(sweepInterval);
      } catch (err) {
        // Detect proxy 407 (no funds / account suspended) — report to circuit breaker
        if (err.message && err.message.includes('407')) {
          proxyHealth.reportProxyError();
          // Don't apply normal backoff — the circuit breaker handles pausing
          this.warn(`Proxy error (407) reported to circuit breaker. Pausing until proxy recovers.`);
          continue;
        }

        const delay = this.getBackoffDelay();
        this.error(`Category sweep failed (attempt ${this.consecutiveErrors}): ${err.message}`);
        if (this.consecutiveErrors === 1) {
          this.error(err.stack);
        }
        this.warn(`Backing off for ${delay / 1000}s`);
        await this.sleep(delay);
      }
    }
  }

  // Focused SKU monitoring loop
  async focusedSkuLoop() {
    const skus = this.retailerConfig.focusedSkus;
    if (!skus || skus.length === 0) return;

    // Wait for warmup to complete before running focused checks
    // But don't wait more than 5 minutes — if category sweep is stuck (bot blocked etc),
    // we still want focused SKU monitoring to run independently
    const warmupDeadline = Date.now() + 5 * 60 * 1000;
    while (this.running && !this.warmedUp && Date.now() < warmupDeadline) {
      await this.sleep(2000);
    }
    if (!this.warmedUp) {
      this.warn('Warmup timed out — starting focused SKU monitoring anyway');
    }

    const skuInterval = this.retailerConfig.intervals?.focusedSku || config.intervals.focusedSku;
    this.log(`Focused monitoring: ${skus.length} SKUs at ${skuInterval / 1000}s interval`);

    while (this.running) {
      for (const sku of skus) {
        if (!this.running) break;
        try {
          const product = await this.fetchSkuStock(sku);
          if (product) {
            const filtered = this.filterProducts([product]);
            if (filtered.length > 0) {
              await this.processProducts(filtered);
            }
          }
          this.resetBackoff();
        } catch (err) {
          this.error(`SKU check failed (${sku.name || sku.id}): ${err.message}`);
        }
        // Small delay between individual SKU checks
        await this.sleep(1000);
      }
      await this.sleep(skuInterval);
    }
  }

  async start() {
    this.running = true;
    this.log('Starting monitor...');

    await sendStatusMessage(
      this.webhookUrl,
      `🟢 **${this.name} Monitor Started** — Watching for Pokemon TCG stock`
    );

    // Run category sweep and focused SKU monitoring in parallel
    const loops = [this.categorySweepLoop()];
    if (this.retailerConfig.focusedSkus?.length > 0) {
      loops.push(this.focusedSkuLoop());
    }

    await Promise.all(loops);
  }

  stop() {
    this.running = false;
    this.log('Stopping monitor...');
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Get stats for debugging
  getStats() {
    let inStock = 0;
    let outOfStock = 0;
    for (const [, state] of this.stockState) {
      if (state.inStock) inStock++;
      else outOfStock++;
    }
    return {
      retailer: this.name,
      tracked: this.stockState.size,
      inStock,
      outOfStock,
      errors: this.consecutiveErrors,
    };
  }
}
