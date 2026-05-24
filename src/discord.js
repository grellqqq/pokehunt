// Discord webhook sender with rate limiting and rich embeds
import fetch from 'node-fetch';
import { config } from './config.js';

// Per-webhook rate limiting: track last send time
const lastSendTime = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Rate-limit sends to avoid Discord 429s
async function waitForRateLimit(webhookUrl) {
  const last = lastSendTime.get(webhookUrl) || 0;
  const elapsed = Date.now() - last;
  if (elapsed < config.discord.minInterval) {
    await sleep(config.discord.minInterval - elapsed);
  }
}

/**
 * Build a direct add-to-cart URL for supported retailers.
 * Returns null if not supported or ID unavailable.
 * @param {object} product - { retailer, id, url }
 */
function buildCartUrl(product) {
  const id = product.id;
  switch (product.retailer) {
    case 'Walmart':
      // Walmart affiliate cart URL: supports usItemId
      return id ? `https://affil.walmart.com/cart/addToCart?items=${id}` : null;
    case 'Target':
      // Target add-to-cart via RedSky — no reliable public ATC URL; product page is best
      return id ? `https://www.target.com/p/-/A-${id}` : null;
    case 'Best Buy':
      // Best Buy ATC URL pattern
      return id ? `https://www.bestbuy.com/site/olspage.jsp?skuId=${id}&type=product&id=${id}` : null;
    case 'GameStop':
    case 'Pokémon Center':
      // No reliable ATC URL patterns for these
      return null;
    default:
      return null;
  }
}

/**
 * Send a rich embed to a Discord webhook
 * @param {string} webhookUrl
 * @param {object} product - { name, price, url, image, retailer, color, sku, id }
 * @param {'in_stock'|'back_in_stock'|'low_stock'} alertType
 */
export async function sendStockAlert(webhookUrl, product, alertType = 'in_stock') {
  await waitForRateLimit(webhookUrl);

  const titles = {
    in_stock: '🟢 IN STOCK',
    back_in_stock: '🔄 BACK IN STOCK',
    low_stock: '🟡 LOW STOCK',
  };

  const cartUrl = buildCartUrl(product);

  const embed = {
    title: `${titles[alertType] || '🟢 IN STOCK'} — ${product.name}`,
    url: product.url,
    color: product.color || 0x00FF00,
    fields: [
      { name: 'Retailer', value: product.retailer, inline: true },
      { name: 'Price', value: product.price ? `$${product.price}` : 'N/A', inline: true },
    ],
    timestamp: new Date().toISOString(),
    footer: { text: 'PokeHunt Stock Monitor' },
  };

  if (product.sku) {
    embed.fields.push({ name: 'SKU', value: product.sku, inline: true });
  }

  // Add direct links field: product page + cart shortcut (if available)
  const links = [`[🛍️ Product Page](${product.url})`];
  if (cartUrl) {
    links.push(`[🛒 Add to Cart](${cartUrl})`);
  }
  embed.fields.push({ name: 'Links', value: links.join('  •  '), inline: false });

  if (product.image) {
    embed.thumbnail = { url: product.image };
  }

  const body = {
    username: 'PokeHunt',
    embeds: [embed],
  };

  for (let attempt = 0; attempt < config.discord.maxRetries; attempt++) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      lastSendTime.set(webhookUrl, Date.now());

      if (res.ok) {
        return true;
      }

      // Discord rate limit — wait and retry
      if (res.status === 429) {
        const data = await res.json();
        const retryAfter = (data.retry_after || 5) * 1000;
        console.warn(`[Discord] Rate limited, waiting ${retryAfter}ms`);
        await sleep(retryAfter);
        continue;
      }

      console.error(`[Discord] Webhook returned ${res.status}: ${await res.text()}`);
      return false;
    } catch (err) {
      console.error(`[Discord] Send failed (attempt ${attempt + 1}):`, err.message);
      if (attempt < config.discord.maxRetries - 1) {
        await sleep(2000 * (attempt + 1));
      }
    }
  }

  return false;
}

// Send a simple text message (for status updates, errors)
export async function sendStatusMessage(webhookUrl, message) {
  await waitForRateLimit(webhookUrl);

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'PokeHunt',
        content: message,
      }),
    });

    lastSendTime.set(webhookUrl, Date.now());
    return res.ok;
  } catch (err) {
    console.error(`[Discord] Status message failed:`, err.message);
    return false;
  }
}
