import crypto from 'node:crypto';
import { fixed2, parseProviderAmount } from '../money.js';
import { safeEqual } from '../http.js';

const TIMEOUT_MS = 10_000;

async function request(fetchFn, url, opts = {}) {
  let res;
  try {
    res = await fetchFn(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Could not reach the payment provider (${e.name === 'TimeoutError' ? 'timed out' : e.message})`);
  }
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  return { ok: res.ok, status: res.status, json };
}

const hmacB64 = (secret, msg) => crypto.createHmac('sha256', secret).update(msg).digest('base64');

// ---------------------------------------------------------------- eSewa (ePay v2)
export function esewa(cfg, fetchFn) {
  const formUrl = cfg.live
    ? 'https://epay.esewa.com.np/api/epay/main/v2/form'
    : 'https://rc-epay.esewa.com.np/api/epay/main/v2/form';
  const statusUrl = cfg.live
    ? 'https://epay.esewa.com.np/api/epay/transaction/status/'
    : 'https://uat.esewa.com.np/api/epay/transaction/status/';
  const SIGNED = 'total_amount,transaction_uuid,product_code';

  return {
    id: 'esewa', label: 'eSewa', enabled: cfg.enabled, currencies: ['NPR'], online: true, holdMinutes: null,

    async initiate({ payment, urls }) {
      const total = fixed2(payment.amount);
      const fields = {
        amount: total, tax_amount: '0', product_service_charge: '0', product_delivery_charge: '0',
        total_amount: total, transaction_uuid: payment.reference, product_code: cfg.productCode,
        success_url: urls.success, failure_url: urls.failure, signed_field_names: SIGNED,
        signature: hmacB64(cfg.secret, `total_amount=${total},transaction_uuid=${payment.reference},product_code=${cfg.productCode}`),
      };
      return { instruction: { type: 'redirect', method: 'POST', url: formUrl, fields } };
    },

    /**
     * `params.data` is eSewa's base64 redirect payload. Its signature is checked, but the
     * browser redirect is never trusted on its own: eSewa's status API is the final word.
     */
    async verify(payment, params) {
      if (params?.data) {
        let d;
        try { d = JSON.parse(Buffer.from(String(params.data), 'base64').toString('utf8')); }
        catch { return { status: 'failed', reason: 'Unreadable eSewa response' }; }
        const names = String(d.signed_field_names ?? '').split(',');
        for (const required of ['total_amount', 'transaction_uuid', 'product_code', 'status']) {
          if (!names.includes(required)) return { status: 'failed', reason: 'eSewa response is missing signed fields' };
        }
        const expected = hmacB64(cfg.secret, names.map((n) => `${n}=${d[n]}`).join(','));
        if (!d.signature || !safeEqual(expected, d.signature)) return { status: 'failed', reason: 'Bad eSewa signature' };
        if (d.transaction_uuid !== payment.reference || d.product_code !== cfg.productCode ||
            parseProviderAmount(d.total_amount) !== payment.amount) {
          return { status: 'failed', reason: 'eSewa response does not match this payment' };
        }
      }
      const u = new URL(statusUrl);
      u.searchParams.set('product_code', cfg.productCode);
      u.searchParams.set('total_amount', fixed2(payment.amount));
      u.searchParams.set('transaction_uuid', payment.reference);
      const { ok, json } = await request(fetchFn, u);
      if (!ok || !json?.status) throw new Error('eSewa status check failed');
      const amount = json.total_amount ?? json.totalAmount;
      switch (json.status) {
        case 'COMPLETE':
          if (amount != null && parseProviderAmount(amount) !== payment.amount) {
            return { status: 'failed', reason: 'eSewa amount mismatch', raw: json };
          }
          return { status: 'paid', providerRef: String(json.ref_id ?? json.refId ?? ''), raw: json };
        case 'CANCELED': case 'FULL_REFUND': case 'PARTIAL_REFUND':
          return { status: 'failed', raw: json };
        case 'NOT_FOUND':
          // Not found = the customer hasn't completed it (yet). Only treat as failed if they came back via the failure URL.
          return { status: params?.failure ? 'failed' : 'pending', raw: json };
        default: // PENDING, AMBIGUOUS
          return { status: 'pending', raw: json };
      }
    },
  };
}

// ---------------------------------------------------------------- Khalti (ePayment v2)
export function khalti(cfg, fetchFn, publicUrl) {
  const base = cfg.live ? 'https://khalti.com/api/v2/' : 'https://dev.khalti.com/api/v2/';
  const headers = { Authorization: `Key ${cfg.secret}`, 'Content-Type': 'application/json' };

  return {
    id: 'khalti', label: 'Khalti', enabled: cfg.enabled, currencies: ['NPR'], online: true,
    minAmount: 1000, // Rs 10 in paisa (Khalti's documented minimum)
    holdMinutes: null,

    async initiate({ payment, order, urls }) {
      const body = {
        return_url: urls.return, website_url: publicUrl,
        amount: payment.amount, purchase_order_id: payment.reference, purchase_order_name: `Order ${order.number}`,
        customer_info: { name: order.contact_name, email: order.contact_email || undefined, phone: order.contact_phone },
      };
      const { ok, json } = await request(fetchFn, base + 'epayment/initiate/', { method: 'POST', headers, body: JSON.stringify(body) });
      if (!ok || !json?.pidx || !json?.payment_url) {
        throw new Error(`Khalti could not start the payment${json?.detail ? `: ${json.detail}` : ''}`);
      }
      return { instruction: { type: 'redirect', method: 'GET', url: json.payment_url }, providerRef: json.pidx, raw: json };
    },

    async verify(payment, params) {
      const pidx = payment.provider_ref || params?.pidx;
      if (!pidx) return { status: 'pending' };
      if (params?.pidx && payment.provider_ref && params.pidx !== payment.provider_ref) {
        return { status: 'failed', reason: 'Khalti pidx does not match this payment' };
      }
      // Khalti answers non-success states (expired, cancelled) with HTTP 400 *and* a JSON status, so don't key off `ok`.
      const { json } = await request(fetchFn, base + 'epayment/lookup/', { method: 'POST', headers, body: JSON.stringify({ pidx }) });
      if (!json?.status) throw new Error('Khalti lookup failed');
      switch (json.status) {
        case 'Completed':
          if (Number(json.total_amount) !== payment.amount) return { status: 'failed', reason: 'Khalti amount mismatch', raw: json };
          return { status: 'paid', providerRef: String(json.transaction_id ?? ''), raw: json };
        case 'Expired': case 'User canceled': case 'Failed':
          return { status: 'failed', raw: json };
        default: // Pending, Initiated, Refunded...: keep waiting / needs a human
          return { status: 'pending', raw: json };
      }
    },
  };
}

// ---------------------------------------------------------------- offline methods
const offline = { online: false, async verify() { return { status: 'pending' }; } };

export function cod(cfg) {
  return {
    ...offline, id: 'cod', label: 'Cash on delivery', enabled: cfg.enabled, currencies: ['NPR'], holdMinutes: null,
    async initiate() { return { instruction: { type: 'cod' } }; },
  };
}

export function manualQr(cfg, holdMinutes) {
  return {
    ...offline, id: 'manual_qr', label: cfg.label, enabled: cfg.enabled, currencies: ['NPR'], holdMinutes,
    async initiate({ payment, order }) {
      return {
        instruction: {
          type: 'manual', imageUrl: cfg.imageUrl, note: cfg.note,
          amount: payment.amount, currency: payment.currency, remarks: order.number,
        },
      };
    },
  };
}

/** Paid at the counter. Staff only. */
export function cash() {
  return {
    ...offline, id: 'cash', label: 'Cash (paid in store)', enabled: true, staffOnly: true,
    currencies: ['NPR', 'USD', 'INR'], holdMinutes: null,
    async initiate() { return { instruction: { type: 'cash' } }; },
  };
}

export function buildProviders(config, fetchFn = fetch) {
  return {
    esewa: esewa(config.esewa, fetchFn),
    khalti: khalti(config.khalti, fetchFn, config.publicUrl),
    cod: cod(config.cod),
    manual_qr: manualQr(config.manualQr, config.manualHoldMinutes),
    cash: cash(),
  };
}
