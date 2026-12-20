import { CURRENCIES } from './money.js';

function json(v, fallback) {
  try { return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}

// Public sandbox credentials published by eSewa for their UAT environment. Not secret.
const ESEWA_TEST = { productCode: 'EPAYTEST', secret: '8gBm/:&EnhH.1/q(' };

/**
 * All settings come from environment variables (see .env.example).
 * A provider is enabled only when it is configured; nothing is "on" by accident.
 */
export function loadConfig(env = process.env, overrides = {}) {
  const port = Number(env.PORT) || 3000;
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');

  const esewaEnv = (env.ESEWA_ENV || '').toLowerCase();
  const khaltiEnv = (env.KHALTI_ENV || 'live').toLowerCase();

  const config = {
    publicUrl,
    secureCookies: publicUrl.startsWith('https://'),
    trustProxy: env.TRUST_PROXY ? Number(env.TRUST_PROXY) || env.TRUST_PROXY : false,
    currencies: CURRENCIES,
    // e.g. SHIPPING_FEES='{"NPR":150,"USD":5}' (major units). Missing = free delivery.
    shippingFees: json(env.SHIPPING_FEES, {}),
    pendingOrderMinutes: Number(env.PENDING_ORDER_MINUTES) || 30,
    manualHoldMinutes: Number(env.MANUAL_QR_HOLD_MINUTES) || 120,
    courierWebhookSecret: env.COURIER_WEBHOOK_SECRET || '',
    // Shared secret between the public Cloudflare Worker and this server (see deploy/worker).
    proxySecret: env.PROXY_SECRET || '',

    esewa: {
      enabled: esewaEnv === 'test' || (esewaEnv === 'live' && !!env.ESEWA_PRODUCT_CODE && !!env.ESEWA_SECRET_KEY),
      live: esewaEnv === 'live',
      productCode: env.ESEWA_PRODUCT_CODE || (esewaEnv === 'test' ? ESEWA_TEST.productCode : ''),
      secret: env.ESEWA_SECRET_KEY || (esewaEnv === 'test' ? ESEWA_TEST.secret : ''),
    },
    khalti: {
      enabled: !!env.KHALTI_SECRET_KEY,
      live: khaltiEnv !== 'test',
      secret: env.KHALTI_SECRET_KEY || '',
    },
    // Fonepay / bank QR: customer scans a static QR; staff confirm the payment.
    manualQr: {
      enabled: !!env.MANUAL_QR_IMAGE_URL,
      label: env.MANUAL_QR_LABEL || 'Fonepay / bank QR',
      imageUrl: env.MANUAL_QR_IMAGE_URL || '',
      note: env.MANUAL_QR_NOTE || 'Scan the QR, pay the exact amount and put the order number in the remarks.',
    },
    cod: { enabled: env.COD_ENABLED !== 'false' },
    ...overrides,
  };
  return config;
}
