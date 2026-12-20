import crypto from 'node:crypto';
import { HttpError, str, tx, safeEqual } from './http.js';
import { toMinor } from './money.js';
import { restockOrder } from './orders.js';

export const SHIPMENT_STATUSES = ['booked', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'failed', 'returned', 'cancelled'];
const ACTIVE = ['booked', 'picked_up', 'in_transit', 'out_for_delivery'];
const TERMINAL = ['delivered', 'returned', 'cancelled'];
const NOW = () => new Date().toISOString();

// Courier-specific wording -> our statuses, so any courier's webhook can be mapped.
const ALIASES = {
  pending: 'booked', created: 'booked', booked: 'booked', pickup_requested: 'booked', assigned: 'booked',
  picked_up: 'picked_up', pickup_complete: 'picked_up', pickup_done: 'picked_up', collected: 'picked_up',
  in_transit: 'in_transit', in_transit_to_hub: 'in_transit', at_hub: 'in_transit', dispatched: 'in_transit', shipped: 'in_transit',
  out_for_delivery: 'out_for_delivery', with_rider: 'out_for_delivery', delivery_in_progress: 'out_for_delivery',
  delivered: 'delivered', delivery_complete: 'delivered',
  failed: 'failed', delivery_failed: 'failed', undelivered: 'failed', delivery_attempt_failed: 'failed',
  returned: 'returned', return_complete: 'returned', returned_to_sender: 'returned', rto: 'returned',
  cancelled: 'cancelled', canceled: 'cancelled',
};
export function normalizeStatus(s) {
  const key = String(s ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALIASES[key] ?? (SHIPMENT_STATUSES.includes(key) ? key : null);
}

export function createShipmentService(ctx) {
  const { db, payments } = ctx;
  const getShipment = (id) => db.prepare('SELECT * FROM shipments WHERE id = ?').get(id);
  const getOrder = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

  function create(orderId, body) {
    return tx(db, () => {
      const o = getOrder(orderId);
      if (!o) throw new HttpError(404, 'Order not found');
      if (o.fulfilment !== 'delivery') throw new HttpError(409, 'This is a pickup order');
      if (!['confirmed', 'packed', 'shipped'].includes(o.status)) throw new HttpError(409, `A ${o.status} order can't be shipped`);
      if (!['paid', 'cod'].includes(o.payment_status)) throw new HttpError(409, 'Payment has not been received yet');
      const live = db.prepare(`SELECT 1 FROM shipments WHERE order_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(orderId, ...ACTIVE);
      if (live) throw new HttpError(409, 'This order already has an active shipment');
      const courier = str(body.courier, 60);
      if (!courier) throw new HttpError(400, 'Courier name is required');
      // Cash the courier must collect: the whole total for COD, nothing if already paid.
      const cod = o.payment_status === 'cod' ? o.total : 0;
      const info = db.prepare(
        'INSERT INTO shipments (order_id, courier, tracking_number, status, cod_amount, cost, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(orderId, courier, str(body.tracking_number, 80), 'booked', cod, body.cost ? toMinor(body.cost) : 0, str(body.note, 300));
      const id = Number(info.lastInsertRowid);
      db.prepare('INSERT INTO shipment_events (shipment_id, status, note) VALUES (?, ?, ?)').run(id, 'booked', 'Shipment created');
      db.prepare("UPDATE orders SET status = 'packed', updated_at = ? WHERE id = ? AND status IN ('confirmed')").run(NOW(), orderId);
      return getShipment(id);
    });
  }

  /**
   * Move a shipment to a new status and keep the order in step.
   * `force` (staff) may override a finished shipment; courier webhooks may not,
   * because updates can arrive late or out of order.
   */
  function updateStatus(shipmentId, status, { note = '', force = false, restock = false } = {}) {
    if (!SHIPMENT_STATUSES.includes(status)) throw new HttpError(400, 'Unknown shipment status');
    const result = tx(db, () => {
      const s = getShipment(shipmentId);
      if (!s) throw new HttpError(404, 'Shipment not found');
      if (s.status === status) return { shipment: s, changed: false };
      if (TERMINAL.includes(s.status) && !force) return { shipment: s, changed: false, ignored: true };
      db.prepare('UPDATE shipments SET status = ?, updated_at = ? WHERE id = ?').run(status, NOW(), shipmentId);
      db.prepare('INSERT INTO shipment_events (shipment_id, status, note) VALUES (?, ?, ?)').run(shipmentId, status, str(note, 300));
      const o = getOrder(s.order_id);
      const setOrder = (st) => db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(st, NOW(), o.id);
      if (['picked_up', 'in_transit', 'out_for_delivery'].includes(status)) setOrder('shipped');
      else if (status === 'delivered') setOrder('delivered');
      else if (status === 'returned') {
        setOrder('returned');
        // Returned parcels go back on the shelf only when staff say they are resellable.
        if (restock) restockOrder(db, o, `Returned ${o.number}`);
      } else if (status === 'cancelled') setOrder('confirmed');
      return { shipment: getShipment(shipmentId), changed: true, order: o };
    });
    // COD cash is collected on delivery.
    if (result.changed && status === 'delivered' && result.order.payment_status === 'cod') {
      payments.settleCod(result.order.id, `COD-${shipmentId}`);
    }
    return result;
  }

  function remitCod(shipmentId) {
    const s = getShipment(shipmentId);
    if (!s) throw new HttpError(404, 'Shipment not found');
    if (s.status !== 'delivered' || !s.cod_amount) throw new HttpError(409, 'No COD cash to collect for this shipment');
    db.prepare('UPDATE shipments SET cod_remitted_at = COALESCE(cod_remitted_at, ?), updated_at = ? WHERE id = ?').run(NOW(), NOW(), shipmentId);
    return getShipment(shipmentId);
  }

  /** Verify and apply a courier status webhook (HMAC-SHA256 hex of the raw body in X-Signature). */
  function handleWebhook(rawBody, signature, body) {
    const secret = ctx.config.courierWebhookSecret;
    if (!secret) throw new HttpError(404, 'Courier webhooks are not enabled');
    const expected = crypto.createHmac('sha256', secret).update(rawBody ?? '').digest('hex');
    if (!signature || !safeEqual(expected, String(signature).toLowerCase())) throw new HttpError(401, 'Bad signature');
    const tracking = str(body?.tracking_number, 80);
    if (!tracking) throw new HttpError(400, 'tracking_number is required');
    const status = normalizeStatus(body?.status);
    const courier = str(body?.courier, 60).toLowerCase();
    const matches = db.prepare('SELECT * FROM shipments WHERE tracking_number = ? ORDER BY id DESC').all(tracking)
      .filter((s) => !courier || s.courier.toLowerCase() === courier);
    if (!matches.length) throw new HttpError(404, 'No shipment with that tracking number');
    const s = matches[0];
    if (!status) {
      db.prepare('INSERT INTO shipment_events (shipment_id, status, note) VALUES (?, ?, ?)').run(s.id, s.status, `Courier update: ${str(body?.status, 80)}`);
      return { shipment: s, ignored: true };
    }
    return updateStatus(s.id, status, { note: str(body?.note, 300) || 'Courier update' });
  }

  return { create, updateStatus, remitCod, handleWebhook };
}
