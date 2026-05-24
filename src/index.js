// PokeHunt — Pokemon TCG Retail Stock Monitor
// Launches Target, Best Buy, and Walmart monitors in parallel
import { TargetMonitor } from './monitors/target.js';
import { BestBuyMonitor } from './monitors/bestbuy.js';
import { WalmartMonitor } from './monitors/walmart.js';
import { GameStopMonitor } from './monitors/gamestop.js';
import { PokemonCenterMonitor } from './monitors/pokemoncenter.js';
import { sendStatusMessage } from './discord.js';
import { config } from './config.js';
import { proxyHealth } from './proxy-health.js';

const monitors = [];

async function start() {
  console.log('');
  console.log('  ╔═══════════════════════════════════╗');
  console.log('  ║     PokeHunt Stock Monitor v1.1    ║');
  console.log('  ║ Target • BestBuy • Walmart • GS • PC║');
  console.log('  ╚═══════════════════════════════════╝');
  console.log('');

  // Parse CLI args: node src/index.js [target] [bestbuy] [walmart]
  const args = process.argv.slice(2).map(a => a.toLowerCase());
  const runAll = args.length === 0;

  const monitorConfigs = [
    { key: 'target', Class: TargetMonitor, enabled: runAll || args.includes('target') },
    { key: 'bestbuy', Class: BestBuyMonitor, enabled: runAll || args.includes('bestbuy') },
    { key: 'walmart', Class: WalmartMonitor, enabled: runAll || args.includes('walmart') },
    { key: 'gamestop', Class: GameStopMonitor, enabled: runAll || args.includes('gamestop') },
    { key: 'pokemoncenter', Class: PokemonCenterMonitor, enabled: runAll || args.includes('pokemoncenter') },
  ];

  const enabledMonitors = monitorConfigs.filter(m => m.enabled);

  if (enabledMonitors.length === 0) {
    console.log('Usage: node src/index.js [target] [bestbuy] [walmart] [gamestop] [pokemoncenter]');
    console.log('  No arguments = run all monitors');
    process.exit(1);
  }

  console.log(`Starting ${enabledMonitors.length} monitor(s): ${enabledMonitors.map(m => m.key).join(', ')}\n`);

  // Proxy health circuit breaker — notify Discord when proxy goes down or recovers
  const allWebhooks = () => {
    const urls = new Set();
    for (const retailer of Object.values(config.retailers)) {
      urls.add(retailer.webhookUrl);
    }
    return [...urls];
  };

  proxyHealth.on('down', () => {
    const msg = '⛔ **PokeHunt: Proxy Down** — Bright Data returned 407 (account suspended / no funds). All monitors paused. Will auto-resume once proxy is healthy.';
    for (const url of allWebhooks()) {
      sendStatusMessage(url, msg).catch(() => {});
    }
  });

  proxyHealth.on('restored', () => {
    const msg = '✅ **PokeHunt: Proxy Restored** — Bright Data proxy is healthy again. All monitors resuming automatically.';
    for (const url of allWebhooks()) {
      sendStatusMessage(url, msg).catch(() => {});
    }
  });

  // Create and start all monitors
  const promises = [];

  for (const { key, Class } of enabledMonitors) {
    const monitor = new Class();
    monitors.push(monitor);
    promises.push(
      monitor.start().catch(err => {
        console.error(`[${key}] Monitor crashed:`, err);
      })
    );
  }

  // Stats reporting every 5 minutes
  setInterval(() => {
    console.log('\n--- Monitor Stats ---');
    for (const monitor of monitors) {
      const stats = monitor.getStats();
      console.log(`  ${stats.retailer}: ${stats.tracked} tracked, ${stats.inStock} in stock, ${stats.errors} errors`);
    }
    console.log('');
  }, 300_000);

  await Promise.all(promises);
}

// Graceful shutdown
function shutdown(signal) {
  console.log(`\n${signal} received. Shutting down...`);
  for (const monitor of monitors) {
    monitor.stop();
  }

  // Send shutdown notification to all webhooks
  const webhooks = new Set();
  for (const retailer of Object.values(config.retailers)) {
    webhooks.add(retailer.webhookUrl);
  }

  Promise.all(
    [...webhooks].map(url =>
      sendStatusMessage(url, '🔴 **PokeHunt Monitor Stopped**').catch(() => {})
    )
  ).then(() => {
    process.exit(0);
  });

  // Force exit after 5s
  setTimeout(() => process.exit(0), 5000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
