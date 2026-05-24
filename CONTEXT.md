# ~/pokehunt — PokeHunt Pokemon TCG Stock Monitor
<!-- AUTHORITATIVE SOURCE — update this file whenever significant changes are made -->

## What It Is
Node.js stock monitor watching Target, Best Buy, Walmart, GameStop, and Pokemon Center for Pokemon TCG product availability. Sends Discord webhook alerts when items come in stock.

## What It Does
- Polls retailer APIs on configurable intervals (10-60s per retailer)
- Filters by price, seller (1P only for Target/Walmart), and product name blocklist
- Sends Discord notifications with product name, price, and link
- Uses rotating residential proxy (Webshare) to avoid rate limiting
- Proxy circuit breaker: pauses all monitors if proxy goes down

## Key Files
- src/index.js — main entry point, launches all monitors in parallel
- src/config.js — all retailer configs, webhook URLs, proxy settings, watched SKUs
- src/monitors/ — per-retailer monitor classes
- src/discord.js — Discord webhook sender with rate limiting
- src/proxy.js / src/proxy-health.js — proxy management and circuit breaker

## Currently Monitored
- Target: ME2.5 Ascended Heroes ETB, First Partner Illustration Collection, pin/poster collections (focused SKUs)
- Walmart: ME2.5 Poster + Pin collections (focused SKUs)
- Best Buy / GameStop / Pokemon Center: category sweeps only

## Current Status (as of 2026-03-26)
- Running (PID 151129, started Mar 20)
- All 5 monitors active
- Proxy: Webshare rotating residential (p.webshare.io:80)
- Discord webhooks configured per retailer (separate channels)

## How to Run
```bash
cd /root/pokehunt
node src/index.js           # all monitors
node src/index.js target    # specific retailer
npm run pm2:start           # via pm2
```

## Notes
- Proxy credentials and Discord webhook URLs are loaded from .env (see .env.example)
- Target API key (searchKey) may need periodic refresh from Target's frontend JS
- maxPrice: 155 safety filter prevents scalper alerts
