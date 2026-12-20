import crypto from 'node:crypto';
import { HttpError, tx } from '../http.js';

const NOW = () => new Date().toISOString();
const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString();

export function createPaymentService(ctx) {
  const { db, config, providers, tracker } = ctx;

  const getPayment = (id) => db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
  const getOrder = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

  /** Methods a customer (or staff) may choose for this currency/amount. */
  function availableMethods({ currency, total, staff = false }) {
    return Object.values(providers)
      .filter((p) => p.enabled && p.currencies.includes(currency) && (staff || !p.staffOnly) && (!p.minAmount || total >= p.minAmount))
      .map((p) => ({ id: p.id, label: p.label, online: !!p.online }));
  }

  /**
   * Mark a payment paid and confirm its order. Safe to call repeatedly.
   * A late payment for an order that was already cancelled is recorded and flagged for refund.
   */
  function settle(paymentId, { providerRef = null, raw = null } = {}) {
    const result = tx(db, () => {
      const p = getPayment(paymentId);
      if (!p) throw new HttpError(404, 'Payment not found');
      if (p.status === 'paid') return { already: true, payment: p, order: getOrder(p.order_id) };
      const o = getOrder(p.order_id);
      db.prepare('UPDATE payments SET status = ?, provider_ref = COALESCE(?, provider_ref), raw = COALESCE(?, raw), updated_at = ? WHERE id = ?')
        .run('paid', providerRef, raw ? JSON.stringify(raw) : null, NOW(), p.id);
      if (o.status === 'cancelled') {
        db.prepare("UPDATE orders SET payment_status = 'paid', flag = 'refund_needed', updated_at = ? WHERE id = ?").run(NOW(), o.id);
      } else {
        db.prepare(
          "UPDATE orders SET payment_status = 'paid', status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END, expires_at = NULL, updated_at = ? WHERE id = ?",
        ).run(NOW(), o.id);
      }
      return { already: false, payment: getPayment(p.id), order: getOrder(o.id) };
    });
    if (!result.already && result.order.flag === 'refund_needed') {
      tracker?.issue({
        kind: 'payment', severity: 'error',
        message: `Payment received for cancelled order ${result.order.number}: refund needed`,
      });
    }
    return result;
  }

  /** Begin paying for an order with the chosen method. */
  async function start(orderId, methodId, { staff = false } = {}) {
    const order = getOrder(orderId);
    if (!order) throw new HttpError(404, 'Order not found');
    const provider = providers[methodId];
    if (!provider || !provider.enabled) throw new HttpError(400, 'That payment method is not available');
    if (provider.staffOnly && !staff) throw new HttpError(403, 'That payment method is for staff only');
    if (!provider.currencies.includes(order.currency)) throw new HttpError(400, `${provider.label} is not available for ${order.currency}`);
    if (provider.minAmount && order.total < provider.minAmount) throw new HttpError(400, `${provider.label} needs a larger order total`);
    if (order.status !== 'pending' || order.payment_status !== 'unpaid') {
      throw new HttpError(409, order.status === 'cancelled' ? 'This order was cancelled' : 'This order no longer needs payment');
    }

    const reference = `${order.number}-${crypto.randomBytes(3).toString('hex')}`; // letters, digits, hyphens (eSewa-safe)
    const paymentId = tx(db, () => {
      // Only one open attempt at a time; a late success on an older attempt is still honoured by settle().
      db.prepare("UPDATE payments SET status = 'cancelled', updated_at = ? WHERE order_id = ? AND status IN ('initiated','pending')").run(NOW(), orderId);
      const info = db.prepare('INSERT INTO payments (order_id, provider, amount, currency, reference) VALUES (?, ?, ?, ?, ?)')
        .run(orderId, provider.id, order.total, order.currency, reference);
      return Number(info.lastInsertRowid);
    });
    const payment = getPayment(paymentId);
    const base = `${config.publicUrl}/api/payments`;
    const urls = {
      success: `${base}/${provider.id}/return/${reference}`,
      failure: `${base}/${provider.id}/failure/${reference}`,
      return: `${base}/${provider.id}/return/${reference}`,
    };

    let out;
    try {
      out = await provider.initiate({ payment, order, urls });
    } catch (e) {
      db.prepare("UPDATE payments SET status = 'failed', raw = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ error: e.message }), NOW(), paymentId);
      tracker?.issue({ kind: 'payment', message: `${provider.id} could not start a payment: ${e.message}`, detail: order.number });
      throw new HttpError(502, `${provider.label} is not responding right now. Please try again or choose another method.`);
    }

    db.prepare('UPDATE payments SET provider_ref = ?, raw = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(out.providerRef ?? null, out.raw ? JSON.stringify(out.raw) : null, 'pending', NOW(), paymentId);

    if (provider.id === 'cod') {
      db.prepare("UPDATE orders SET status = 'confirmed', payment_status = 'cod', expires_at = NULL, updated_at = ? WHERE id = ?").run(NOW(), orderId);
    } else if (provider.id === 'cash') {
      settle(paymentId, { providerRef: 'CASH' });
    } else {
      const hold = provider.holdMinutes ?? config.pendingOrderMinutes;
      db.prepare('UPDATE orders SET expires_at = ?, updated_at = ? WHERE id = ?').run(inMinutes(hold), NOW(), orderId);
    }
    return { payment: getPayment(paymentId), instruction: out.instruction };
  }

  /** Apply a provider verdict to our records. */
  function apply(payment, result) {
    if (result.status === 'paid') return settle(payment.id, { providerRef: result.providerRef, raw: result.raw });
    if (result.status === 'failed') {
      if (['initiated', 'pending'].includes(payment.status)) {
        db.prepare('UPDATE payments SET status = ?, raw = ?, updated_at = ? WHERE id = ?')
          .run('failed', JSON.stringify(result.raw ?? { reason: result.reason ?? 'failed' }), NOW(), payment.id);
      }
      if (result.reason) tracker?.issue({ kind: 'payment', severity: 'warning', message: `${payment.provider}: ${result.reason}`, detail: payment.reference });
    } else if (result.raw) {
      db.prepare('UPDATE payments SET raw = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(result.raw), NOW(), payment.id);
    }
    return null;
  }

  /** Customer came back from the provider. Verify with the provider, never trust the URL. */
  async function handleReturn(providerId, reference, params) {
    const payment = db.prepare('SELECT * FROM payments WHERE reference = ?').get(reference);
    if (!payment || payment.provider !== providerId) return null;
    const order = getOrder(payment.order_id);
    if (payment.status !== 'paid') {
      let result;
      try {
        result = await providers[providerId].verify(payment, params);
      } catch (e) {
        // Provider unreachable: stay pending; the background sweep will re-check before expiring the order.
        tracker?.issue({ kind: 'payment', severity: 'warning', message: `${providerId} verification failed: ${e.message}`, detail: reference });
        result = { status: 'pending' };
      }
      apply(payment, result);
    }
    return { number: order.number, token: order.public_token };
  }

  /** Re-check every open online payment of an order. Returns true if the order ends up paid. */
  async function reconcileOrder(orderId) {
    const open = db.prepare("SELECT * FROM payments WHERE order_id = ? AND status IN ('initiated','pending')").all(orderId);
    for (const p of open) {
      const provider = providers[p.provider];
      if (!provider?.online) continue;
      apply(p, await provider.verify(p, null)); // throws if the provider is unreachable
    }
    return getOrder(orderId).payment_status === 'paid';
  }

  /** Staff confirm that a QR / bank transfer arrived. */
  function confirmManual(paymentId, { reference = '' } = {}) {
    const p = getPayment(paymentId);
    if (!p) throw new HttpError(404, 'Payment not found');
    if (p.provider !== 'manual_qr') throw new HttpError(400, 'Only QR/bank payments are confirmed manually');
    if (!['initiated', 'pending', 'cancelled'].includes(p.status) && p.status !== 'paid') {
      throw new HttpError(409, `This payment is ${p.status}`);
    }
    return settle(paymentId, { providerRef: reference || null });
  }

  /** COD cash collected by the courier is recorded as paid when the parcel is delivered. */
  function settleCod(orderId, ref) {
    const p = db.prepare("SELECT * FROM payments WHERE order_id = ? AND provider = 'cod' ORDER BY id DESC").get(orderId);
    if (p && p.status !== 'paid') settle(p.id, { providerRef: ref });
  }

  /** Staff record that a refund was issued in the provider's portal / by hand. */
  function markRefunded(orderId, note = '') {
    return tx(db, () => {
      const o = getOrder(orderId);
      if (!o) throw new HttpError(404, 'Order not found');
      if (o.payment_status !== 'paid') throw new HttpError(409, 'Nothing to refund: this order is not marked paid');
      db.prepare("UPDATE payments SET status = 'refunded', raw = COALESCE(raw,'') , updated_at = ? WHERE order_id = ? AND status = 'paid'").run(NOW(), orderId);
      db.prepare("UPDATE orders SET payment_status = 'refunded', flag = NULL, updated_at = ? WHERE id = ?").run(NOW(), orderId);
      return { note };
    });
  }

  return { availableMethods, start, settle, handleReturn, reconcileOrder, confirmManual, settleCod, markRefunded };
}
