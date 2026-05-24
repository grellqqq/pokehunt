// Proxy health circuit breaker
// Detects proxy 407 errors (no funds / account suspended) and pauses all monitors.
// Probes the proxy in the background every 30s — auto-resumes when proxy recovers.
// Sends Discord alerts when the proxy goes down or comes back up.

import { EventEmitter } from 'events';
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { config } from './config.js';
import { sendStatusMessage } from './discord.js';

const PROBE_URL = 'https://httpbin.org/ip';   // neutral probe — works with any proxy provider
const PROBE_INTERVAL_MS = 30_000;             // check every 30s when down
const ERROR_THRESHOLD = 3;                    // consecutive 407s before circuit opens
const TIMESTAMP = () => new Date().toISOString().slice(11, 23);

// Pick one webhook to send proxy alerts to (use the first one configured)
function getAlertWebhook() {
  const retailers = Object.values(config.retailers);
  return retailers.find(r => r.webhookUrl)?.webhookUrl || null;
}

class ProxyHealthMonitor extends EventEmitter {
  constructor() {
    super();
    this.isDown = false;
    this.consecutiveErrors = 0;
    this._probeTimer = null;
    this._waiters = [];   // resolve fns from waitForProxy()
  }

  /**
   * Call this whenever a fetch returns a 407 (proxy auth / account suspended).
   * After ERROR_THRESHOLD hits, opens the circuit and starts probing.
   */
  reportProxyError() {
    this.consecutiveErrors++;
    if (!this.isDown && this.consecutiveErrors >= ERROR_THRESHOLD) {
      this._markDown();
    }
  }

  /**
   * Call this on any successful proxy fetch.
   * Resets error count; if circuit was open, marks it restored.
   */
  reportProxySuccess() {
    const wasDown = this.isDown;
    this.consecutiveErrors = 0;
    if (wasDown) {
      this._markRestored();
    }
  }

  /**
   * Returns a Promise that resolves immediately if proxy is healthy,
   * or waits until the proxy is restored before resolving.
   * Monitors should await this before each sweep cycle.
   */
  waitForProxy() {
    if (!this.isDown) return Promise.resolve();
    return new Promise(resolve => {
      this._waiters.push(resolve);
    });
  }

  _markDown() {
    this.isDown = true;
    console.error(`[${TIMESTAMP()}] [ProxyHealth] ⛔ Proxy circuit OPEN — proxy returned 407 ${ERROR_THRESHOLD} times. All proxy-dependent monitors paused.`);
    this.emit('down');
    this._startProbing();

    // Alert Discord
    const webhook = getAlertWebhook();
    if (webhook) {
      sendStatusMessage(webhook,
        `⛔ **Proxy Down** — Got 407 errors ${ERROR_THRESHOLD}+ times. Target & Walmart monitoring paused.\n` +
        `Check your proxy account balance. Auto-resumes when proxy recovers.`
      ).catch(() => {});
    }
  }

  _markRestored() {
    this.isDown = false;
    this._stopProbing();
    console.log(`[${TIMESTAMP()}] [ProxyHealth] ✅ Proxy circuit CLOSED — proxy is healthy. Resuming all monitors.`);
    this.emit('restored');
    // Wake up all waiting monitors
    const waiters = this._waiters.splice(0);
    for (const resolve of waiters) resolve();

    // Alert Discord
    const webhook = getAlertWebhook();
    if (webhook) {
      sendStatusMessage(webhook,
        `✅ **Proxy Restored** — Proxy is healthy again. Target & Walmart monitoring resumed.`
      ).catch(() => {});
    }
  }

  _startProbing() {
    if (this._probeTimer) return;
    // Probe immediately, then on interval
    this._probe();
    this._probeTimer = setInterval(() => this._probe(), PROBE_INTERVAL_MS);
  }

  _stopProbing() {
    if (this._probeTimer) {
      clearInterval(this._probeTimer);
      this._probeTimer = null;
    }
  }

  async _probe() {
    try {
      const agent = new HttpsProxyAgent(config.proxy.url);
      const res = await fetch(PROBE_URL, {
        agent,
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        console.log(`[${TIMESTAMP()}] [ProxyHealth] Probe succeeded (${res.status}) — proxy is back online.`);
        this._markRestored();
      } else if (res.status === 407) {
        console.warn(`[${TIMESTAMP()}] [ProxyHealth] Probe returned 407 — proxy still down. Retrying in ${PROBE_INTERVAL_MS / 1000}s.`);
      } else {
        // Non-407 non-2xx (e.g. network blip) — don't treat as recovered yet
        console.warn(`[${TIMESTAMP()}] [ProxyHealth] Probe returned ${res.status} — waiting.`);
      }
    } catch (err) {
      console.warn(`[${TIMESTAMP()}] [ProxyHealth] Probe failed: ${err.message} — retrying in ${PROBE_INTERVAL_MS / 1000}s.`);
    }
  }
}

// Singleton — all monitors share one circuit breaker
export const proxyHealth = new ProxyHealthMonitor();
