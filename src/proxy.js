// Proxy agent setup for Bright Data residential proxy rotation
import { HttpsProxyAgent } from 'https-proxy-agent';
import { config } from './config.js';

// Bright Data uses self-signed certs — disable TLS verification for proxy connections
// This only affects the proxy tunnel, not the target site's TLS
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

let sharedAgent = null;

// Reusable proxy agent (same IP for the session)
export function getProxyAgent() {
  if (!sharedAgent) {
    sharedAgent = new HttpsProxyAgent(config.proxy.url);
  }
  return sharedAgent;
}

// Fresh proxy agent — forces new IP on Bright Data rotating gateway
export function getFreshProxyAgent() {
  return new HttpsProxyAgent(config.proxy.url);
}
