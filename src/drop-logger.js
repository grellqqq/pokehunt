// Drop time logger — records every in-stock event with timestamp and retailer
// Persists to data/drop-log.json for later pattern analysis
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_PATH = join(__dirname, '../data/drop-log.json');

function loadLog() {
  try {
    return JSON.parse(readFileSync(LOG_PATH, 'utf8'));
  } catch {
    return [];
  }
}

function saveLog(entries) {
  mkdirSync(join(__dirname, '../data'), { recursive: true });
  writeFileSync(LOG_PATH, JSON.stringify(entries, null, 2));
}

/**
 * Record a stock event.
 * @param {object} opts
 * @param {string} opts.retailer     - e.g. 'Target'
 * @param {string} opts.productId    - SKU/TCIN
 * @param {string} opts.productName
 * @param {string|null} opts.price
 * @param {'in_stock'|'back_in_stock'} opts.eventType
 */
export function logDrop({ retailer, productId, productName, price, eventType }) {
  const now = new Date();
  const entry = {
    ts: now.toISOString(),
    // Break out time parts for easy pattern analysis later
    hour_utc: now.getUTCHours(),
    minute_utc: now.getUTCMinutes(),
    day_of_week: now.toUTCString().slice(0, 3), // Mon, Tue, etc.
    hour_est: ((now.getUTCHours() - 5 + 24) % 24), // naive EST (UTC-5)
    retailer,
    productId,
    productName,
    price: price || null,
    eventType,
  };

  const log = loadLog();
  log.push(entry);
  saveLog(log);
}

/**
 * Print a simple pattern summary to stdout.
 * Call with: node src/drop-logger.js
 */
export function printSummary() {
  const log = loadLog();
  if (log.length === 0) {
    console.log('No drops logged yet.');
    return;
  }

  console.log(`\n=== Drop Pattern Summary (${log.length} events) ===\n`);

  // Group by retailer
  const byRetailer = {};
  for (const e of log) {
    if (!byRetailer[e.retailer]) byRetailer[e.retailer] = [];
    byRetailer[e.retailer].push(e);
  }

  for (const [retailer, events] of Object.entries(byRetailer)) {
    console.log(`${retailer} (${events.length} drops):`);

    // Hour distribution (EST)
    const hourCounts = {};
    for (const e of events) {
      hourCounts[e.hour_est] = (hourCounts[e.hour_est] || 0) + 1;
    }
    const sortedHours = Object.entries(hourCounts).sort((a, b) => b[1] - a[1]);
    console.log('  Most common hours (EST):');
    for (const [hour, count] of sortedHours.slice(0, 5)) {
      const bar = '█'.repeat(count);
      console.log(`    ${String(hour).padStart(2, '0')}:xx  ${bar} (${count})`);
    }

    // Day of week distribution
    const dayCounts = {};
    for (const e of events) {
      dayCounts[e.day_of_week] = (dayCounts[e.day_of_week] || 0) + 1;
    }
    console.log('  By day:', Object.entries(dayCounts).map(([d, c]) => `${d}:${c}`).join(', '));
    console.log();
  }
}

// Allow running standalone: node src/drop-logger.js
const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/drop-logger.js');
if (isMain) {
  printSummary();
}
