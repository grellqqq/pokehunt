// PokeHunt Configuration
// All retailer configs, webhook URLs, proxy settings, and monitored SKUs

// Auto-load .env when present (Node 20.6+); no-op if the file or API is missing
try { process.loadEnvFile('.env'); } catch {}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name} (see .env.example)`);
  return v;
}

export const config = {
  // Webshare rotating residential proxy
  proxy: {
    url: requireEnv('PROXY_URL'),
  },

  // Polling intervals (milliseconds)
  // Per-retailer overrides can be set via retailerConfig.intervals
  intervals: {
    categorySweep: 30_000,  // 30s default for broad category monitoring
    focusedSku: 10_000,     // 10s for specific high-demand SKUs
    errorBackoff: {
      initial: 30_000,      // 30s after first error
      max: 300_000,         // 5min max backoff
      multiplier: 2,
    },
  },

  // Discord webhook rate limiting
  discord: {
    minInterval: 2_000,     // 2s between webhook sends per channel
    maxRetries: 3,
  },

  // Product filtering
  filters: {
    // Max price in dollars — safety net for scalper-priced items
    // Primary filtering is seller-based (Walmart.com / Target 1P only)
    // Booster boxes retail ~$144, premium collections $80-100+
    maxPrice: 155,

    // Product name blocklist — skip non-TCG items and Japanese products
    // Matched case-insensitively against product name
    nameBlocklist: [
      'binder', 'album', 'sleeve', 'playmat', 'deck box', 'card holder',
      'storage', 'protector', 'portfolio', 'plush',
      'toy', 'japanese', 'japanese version',
      'dice', 'daypack', 'backpack', 'bag', 'marker',
    ],

    // Regex patterns for more precise blocking
    nameBlocklistPatterns: [
      /\bjp\b/i,           // "JP" as a standalone word
      /\bjpn\b/i,          // "JPN" as a standalone word
      /\bpin\b(?!\s*collection)/i,  // "pin" but not "pin collection"
    ],
  },

  // Retailer-specific configs
  retailers: {
    target: {
      name: 'Target',
      color: 0xCC0000,  // Target red
      webhookUrl: requireEnv('DISCORD_WEBHOOK_TARGET'),
      // Target Redsky API is rate-sensitive — use longer intervals
      intervals: {
        categorySweep: 60_000,  // 60s — each sweep makes ~7 API calls
        focusedSku: 15_000,
      },
      api: {
        baseUrl: 'https://redsky.target.com/redsky_aggregations/v1',
        // Key from Target's frontend JS bundle — single key for all redsky endpoints
        // Verify periodically: fetch target.com, search for 40-char hex near "redsky"
        searchKey: '9f36aeafbe60771e321a7cc95a78140772ab3e96',
        fulfillmentKey: 'ff457966e64d5e877fdbad070f276d18ecec4a01',
      },
      // Search keywords for category sweep
      searchTerms: ['pokemon+trading+cards', 'pokemon+tcg'],
      // Specific TCINs for focused monitoring (add high-demand products here)
      focusedSkus: [
        // ETB: currently a 3P reseller listing — monitor checks vendor and price, only alerts on 1P
        { tcin: '1010148053', name: 'ME2.5 Ascended Heroes Elite Trainer Box', firstPartyOnly: true, maxPrice: 60 },
        { tcin: '95225595', name: 'First Partner Illustration Collection Series 1' },
        { tcin: '95093989', name: 'ME2.5 Ascended Heroes First Partners Deluxe Pin Collection' },
        { tcin: '95093982', name: 'ME2.5 Ascended Heroes Premium Poster Collection Mega Gardevoir' },
        { tcin: '95093981', name: 'ME2.5 Ascended Heroes Premium Poster Collection Mega Lucario' },
      ],
    },

    bestbuy: {
      name: 'Best Buy',
      color: 0x0046BE,  // Best Buy blue
      webhookUrl: requireEnv('DISCORD_WEBHOOK_BESTBUY'),
      api: {
        // Internal frontend API (no key needed)
        searchUrl: 'https://www.bestbuy.com/site/searchpage.jsp',
        fulfillmentUrl: 'https://www.bestbuy.com/api/tcfb/model.json',
      },
      searchTerms: ['pokemon TCG', 'pokemon trading cards'],
      focusedSkus: [
        // Example: { sku: '6562098', name: 'Pokemon TCG Classic' }
      ],
    },

    walmart: {
      name: 'Walmart',
      color: 0x0071DC,  // Walmart blue
      webhookUrl: requireEnv('DISCORD_WEBHOOK_WALMART'),
      api: {
        searchUrl: 'https://www.walmart.com/search',
      },
      searchTerms: ['pokemon cards', 'pokemon TCG'],
      focusedSkus: [
        { itemId: '19009204107', name: 'Pokemon ME2.5 Ascended Heroes Premium Poster Collection' },
        { itemId: '19012610850', name: 'Pokemon ME2.5 Ascended Heroes Deluxe Pin Collection' },
      ],
    },

    gamestop: {
      name: 'GameStop',
      color: 0xE11919,  // GameStop red
      webhookUrl: requireEnv('DISCORD_WEBHOOK_GAMESTOP'),
      // Constructor.io is lenient on rate limits — moderate intervals
      intervals: {
        categorySweep: 45_000,  // 45s per sweep
        focusedSku: 15_000,
      },
      api: {
        // Constructor.io search/browse API — GameStop's search backend
        // No Cloudflare protection on this endpoint
        baseUrl: 'https://ac.cnstrc.com',
        key: 'key_FIW9YAimY77z5QEf',
      },
      // Browse paths for category discovery (group_id from GameStop's category tree)
      browsePaths: [
        { groupId: 'tcg-trading-cards', name: 'TCG Trading Cards' },
      ],
      // Keyword searches for additional discovery
      searchTerms: ['pokemon tcg', 'pokemon trading cards'],
      focusedSkus: [
        // Example: { sku: '12345', name: 'Pokemon ETB' }
      ],
    },

    pokemoncenter: {
      name: 'Pokémon Center',
      color: 0xFFCB05,  // Pokemon yellow
      webhookUrl: requireEnv('DISCORD_WEBHOOK_POKEMONCENTER'),
      // Bloomreach Discovery API is fairly generous — moderate intervals
      intervals: {
        categorySweep: 45_000,  // 45s per sweep
        focusedSku: 15_000,
      },
      api: {
        // Bloomreach Discovery API — Pokemon Center's search backend
        // No Cloudflare/DataDome protection on this endpoint (unlike pokemoncenter.com itself)
        // auth_key from frontend JS bundle — verify periodically
        baseUrl: 'https://core.dxpapi.com/api/v1/core/',
        accountId: '6284',
        authKey: '5XMWvjGaF3YdYve0zYm3',
        domainKey: 'pokemon',
      },
      // Category IDs for browse (from Bloomreach catalog)
      categories: [
        { id: 'tcg-cards', name: 'TCG Cards' },
        { id: 'tcg-expansions', name: 'TCG Expansions' },
      ],
      // Keyword searches for additional discovery
      searchTerms: ['pokemon tcg booster', 'pokemon elite trainer box', 'pokemon tcg collection'],
      focusedSkus: [
        // Example: { pid: '290-85049', name: 'Prismatic Evolutions ETB' }
      ],
    },
  },
};

// Rotating user agents to mimic real browser traffic
export const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
];

export function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}
