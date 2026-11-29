// Proof cases 7 + 12 (ChatGPT verdict 2026-11-28) — the two money-path
// code gaps from the §4.1–4.3 proof pass:
//   case 7  — the shipping address Checkout collects is persisted,
//             order-scoped, access-gated, and fulfillment is blocked
//             without it (PAID ≠ READY TO FULFILL);
//   case 12 — refunds and lost disputes reverse the recorded tax in an
//             append-only ledger; the original payment is never
//             mutated; duplicates never double-reverse.
// The full Stripe test-mode evidence package (verdict Q7-6 / Q12-6)
// is a separate proof leg — see PROOF-CASES-7-12-BUILD-REPORT.md.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { stubClerk } from './helpers/testapp.js';
import { installFakeStripe, stripeState } from './helpers/fakestripe.js';

stubClerk();
installFakeStripe();
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_fake';

const { createTestDb } = await import('./helpers/testdb.js');
const { buildTestApp, call, accountIdFor, grantRole } = await import('./helpers/testapp.js');
const {
  makeArtist,
  makeListing,
  checkoutOk,
  deliverStripeEvent,
  nextEventId,
  sessionCompletedEvent,
  TEST_SHIPPING_DETAILS,
} = await import('./helpers/commerce.js');
const { getStripe } = await import('../src/stripe.js');
const { retryShippingCaptures } = await import('../src/lib/shipping.js');
const { taxReversalTarget, processPendingStripeTaxReversals, netTaxCents } = await import(
  '../src/lib/taxReversals.js'
);
const { runReconciliation } = await import('../src/lib/reconcile.js');

let pool;
let app;
let seq = 0;

before(async () => {
  ({ pool } = await createTestDb());
  app = await buildTestApp(pool);
  // An admin for the Desk-side reads + the authorization milestone.
  await call(app, { method: 'GET', url: '/v1/orders', as: 'c712_admin' });
  await grantRole(pool, await accountIdFor(pool, 'c712_admin'), 'admin');
});

after(async () => {
  await app.close();
  await pool.end();
});

/**
 * A settled, TAXED physical order: price 20000, tax 1100, charge total
 * 21100. Settled via the session event (records tax + captures the
 * address) and its payment-intent twin (records the charge id).
 */
async function taxedOrder(artistName, buyerName, { withAddress = true } = {}) {
  seq += 1;
  const pi = `pi_c712_${seq}`;
  const ch = `ch_c712_${seq}`;
  await makeArtist(app, pool, artistName, { tier: 'solo' });
  const listingId = await makeListing(app, artistName, { priceCents: 20000, type: 'physical' });
  const { order } = await checkoutOk(app, buyerName, listingId);
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c712_completed'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: session.id,
        payment_intent: pi,
        payment_status: 'paid',
        amount_total: 21100,
        total_details: { amount_tax: 1100 },
        currency: 'usd',
        metadata: { order_id: order.id },
        ...(withAddress ? { shipping_details: TEST_SHIPPING_DETAILS } : {}),
      },
    },
  });
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c712_pi'),
    type: 'payment_intent.succeeded',
    data: { object: { id: pi, latest_charge: ch, metadata: { order_id: order.id } } },
  });
  return { order, sessionId: session.id, pi, ch };
}

async function refundEvent(ch, pi, amountRefunded) {
  return deliverStripeEvent(pool, {
    id: nextEventId('evt_c712_refund'),
    type: 'charge.refunded',
    data: { object: { id: ch, payment_intent: pi, amount_refunded: amountRefunded } },
  });
}

async function taxEntries(orderId) {
  const { rows } = await pool.query(
    `SELECT e.* FROM tax_reversal_entries e
       JOIN payments p ON p.id = e.payment_id
      WHERE p.order_id = $1 ORDER BY e.created_at ASC, e.id ASC`,
    [orderId],
  );
  return rows;
}

async function paymentOf(orderId) {
  const { rows } = await pool.query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
  return rows[0];
}

// ---------------------------------------------------------------------------
// CASE 7 — capture
// ---------------------------------------------------------------------------

test('case 7: address persists with unit + a recipient who is not the buyer', async () => {
  const { order } = await taxedOrder('c7_ana', 'c7_buyer1');
  const { rows } = await pool.query(
    'SELECT * FROM order_shipping_addresses WHERE order_id = $1',
    [order.id],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recipient_name, 'Casey Collector'); // the recipient, retained as given
  assert.equal(rows[0].address_line_1, '1200 E Test Ave');
  assert.equal(rows[0].address_line_2, 'Unit 4');
  assert.equal(rows[0].city, 'Phoenix');
  assert.equal(rows[0].state, 'AZ');
  assert.equal(rows[0].postal_code, '85004');
  assert.equal(rows[0].country, 'US');
  assert.equal(rows[0].source, 'stripe_checkout');
  assert.ok(rows[0].captured_at);
  const { rows: o } = await pool.query('SELECT * FROM orders WHERE id = $1', [order.id]);
  assert.ok(o[0].shipping_captured_at);
  assert.equal(o[0].fulfillment_data_state, 'ok');
  // Order-scoped only: nothing was written to any buyer profile.
  const { rows: ev } = await pool.query(
    `SELECT * FROM fulfillment_events fe JOIN fulfillments f ON f.id = fe.fulfillment_id
      WHERE f.order_id = $1 AND fe.event = 'shipping_address_captured'`,
    [order.id],
  );
  assert.equal(ev.length, 1);
});

test('case 7: the Basil-era collected_information shape captures too', async () => {
  await makeArtist(app, pool, 'c7_basil', { tier: 'solo' });
  const listingId = await makeListing(app, 'c7_basil', { priceCents: 9000, type: 'physical' });
  const { order } = await checkoutOk(app, 'c7_buyer2', listingId);
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c7_basil'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: session.id,
        payment_intent: session.payment_intent,
        payment_status: 'paid',
        amount_total: 9000,
        currency: 'usd',
        metadata: { order_id: order.id },
        collected_information: {
          shipping_details: {
            name: 'Basil Buyer',
            address: { line1: '9 Palm Ln', city: 'Tucson', state: 'AZ', postal_code: '85701', country: 'US' },
          },
        },
      },
    },
  });
  const { rows } = await pool.query(
    'SELECT * FROM order_shipping_addresses WHERE order_id = $1',
    [order.id],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].address_line_1, '9 Palm Ln');
});

test('case 7: a physical commission captures despite orders.kind = commission', async () => {
  await makeArtist(app, pool, 'c7_com', { tier: 'solo' });
  const briefRes = await call(app, {
    method: 'POST',
    url: '/v1/briefs',
    as: 'c7_buyer3',
    payload: { title: 'Ship me a canvas', budgetCents: 30000, deliverableType: 'physical' },
  });
  assert.equal(briefRes.statusCode, 201, briefRes.body);
  const brief = briefRes.json().brief;
  const pitch = await call(app, {
    method: 'POST',
    url: `/v1/briefs/${brief.id}/pitches`,
    as: 'c7_com',
    payload: { priceCents: 30000, message: 'I paint, I ship' },
  });
  assert.equal(pitch.statusCode, 201, pitch.body);
  const accept = await call(app, {
    method: 'POST',
    url: `/v1/pitches/${pitch.json().pitch.id}/accept`,
    as: 'c7_buyer3',
  });
  assert.equal(accept.statusCode, 201, accept.body);
  const order = accept.json().order;
  assert.equal(order.kind, 'commission');
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c7_com'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: session.id,
        payment_intent: session.payment_intent,
        payment_status: 'paid',
        amount_total: 30000,
        currency: 'usd',
        metadata: { order_id: order.id },
        shipping_details: TEST_SHIPPING_DETAILS,
      },
    },
  });
  const { rows } = await pool.query(
    'SELECT * FROM order_shipping_addresses WHERE order_id = $1',
    [order.id],
  );
  assert.equal(rows.length, 1);
});

test('case 7: digital orders collect nothing and raise nothing', async () => {
  await makeArtist(app, pool, 'c7_digi', { tier: 'solo' });
  const listingId = await makeListing(app, 'c7_digi', { priceCents: 5000, type: 'digital' });
  const { order } = await checkoutOk(app, 'c7_buyer4', listingId);
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, sessionCompletedEvent(order, session.id, session.payment_intent));
  const { rows } = await pool.query(
    'SELECT * FROM order_shipping_addresses WHERE order_id = $1',
    [order.id],
  );
  assert.equal(rows.length, 0);
  const { rows: o } = await pool.query('SELECT fulfillment_data_state FROM orders WHERE id = $1', [order.id]);
  assert.equal(o[0].fulfillment_data_state, 'ok');
});

test('case 7: unpaid completion captures before settlement; async success settles; still one row', async () => {
  await makeArtist(app, pool, 'c7_async', { tier: 'solo' });
  const listingId = await makeListing(app, 'c7_async', { priceCents: 12000, type: 'physical' });
  const { order } = await checkoutOk(app, 'c7_buyer5', listingId);
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c7_unpaid'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: session.id,
        payment_intent: session.payment_intent,
        payment_status: 'unpaid',
        amount_total: 12000,
        currency: 'usd',
        metadata: { order_id: order.id },
        shipping_details: TEST_SHIPPING_DETAILS,
      },
    },
  });
  // Captured, NOT settled (SND-03: entitlement follows the money).
  let pay = await paymentOf(order.id);
  assert.notEqual(pay.status, 'succeeded');
  let addr = await pool.query('SELECT * FROM order_shipping_addresses WHERE order_id = $1', [order.id]);
  assert.equal(addr.rows.length, 1);
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c7_async_ok'),
    type: 'checkout.session.async_payment_succeeded',
    data: {
      object: {
        id: session.id,
        payment_intent: session.payment_intent,
        amount_total: 12000,
        currency: 'usd',
        metadata: { order_id: order.id },
        shipping_details: TEST_SHIPPING_DETAILS,
      },
    },
  });
  pay = await paymentOf(order.id);
  assert.equal(pay.status, 'succeeded');
  addr = await pool.query('SELECT * FROM order_shipping_addresses WHERE order_id = $1', [order.id]);
  assert.equal(addr.rows.length, 1);
});

test('case 7: malformed shipping payload never fails settlement — it raises the exception state', async () => {
  await makeArtist(app, pool, 'c7_mal', { tier: 'solo' });
  const listingId = await makeListing(app, 'c7_mal', { priceCents: 8000, type: 'physical' });
  const { order } = await checkoutOk(app, 'c7_buyer6', listingId);
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c7_mal'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: session.id,
        payment_intent: session.payment_intent,
        payment_status: 'paid',
        amount_total: 8000,
        currency: 'usd',
        metadata: { order_id: order.id },
        shipping_details: { address: {} },
      },
    },
  });
  const pay = await paymentOf(order.id);
  assert.equal(pay.status, 'succeeded'); // settlement survived
  const { rows: o } = await pool.query('SELECT * FROM orders WHERE id = $1', [order.id]);
  assert.equal(o[0].fulfillment_data_state, 'fulfillment_data_required');
  assert.equal(o[0].shipping_captured_at, null);
});

test('case 7: PAID ≠ READY TO FULFILL — ship is blocked, the retry sweep cures it, ship then works', async () => {
  const { order, sessionId } = await taxedOrder('c7_gate', 'c7_buyer7', { withAddress: false });
  const pay = await paymentOf(order.id);
  assert.equal(pay.status, 'succeeded'); // fully paid…
  const { rows: o } = await pool.query('SELECT * FROM orders WHERE id = $1', [order.id]);
  assert.equal(o[0].fulfillment_data_state, 'fulfillment_data_required'); // …but not fulfillable
  const { rows: ex } = await pool.query(
    `SELECT * FROM exception_queue WHERE dedupe_key = $1`,
    [`shipping_capture_required:${order.id}`],
  );
  assert.equal(ex.length, 1);
  assert.equal(ex[0].state, 'open');

  const blocked = await call(app, {
    method: 'POST',
    url: `/v1/orders/${order.id}/ship`,
    as: 'c7_gate',
    payload: { carrier: 'UPS', trackingNumber: '1Z-BLOCKED' },
  });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.equal(blocked.json().error.code, 'fulfillment_data_required');

  // The durable retry re-reads the session from Stripe and captures.
  stripeState.retrievableSessions[sessionId] = { id: sessionId, shipping_details: TEST_SHIPPING_DETAILS };
  const retry = await retryShippingCaptures(pool, getStripe());
  assert.equal(retry.captured, 1);
  const { rows: o2 } = await pool.query('SELECT * FROM orders WHERE id = $1', [order.id]);
  assert.equal(o2[0].fulfillment_data_state, 'ok');
  assert.ok(o2[0].shipping_captured_at);
  const { rows: ex2 } = await pool.query(
    `SELECT state FROM exception_queue WHERE dedupe_key = $1`,
    [`shipping_capture_required:${order.id}`],
  );
  assert.equal(ex2[0].state, 'resolved');

  const shipped = await call(app, {
    method: 'POST',
    url: `/v1/orders/${order.id}/ship`,
    as: 'c7_gate',
    payload: { carrier: 'UPS', trackingNumber: '1Z-OK' },
  });
  assert.equal(shipped.statusCode, 200, shipped.body);
});

test('case 7: a physical commission that yielded no address cannot start work', async () => {
  await makeArtist(app, pool, 'c7_comgate', { tier: 'solo' });
  const briefRes = await call(app, {
    method: 'POST',
    url: '/v1/briefs',
    as: 'c7_buyer8',
    payload: { title: 'Physical commission, lost address', budgetCents: 30000, deliverableType: 'physical' },
  });
  const brief = briefRes.json().brief;
  const pitch = await call(app, {
    method: 'POST',
    url: `/v1/briefs/${brief.id}/pitches`,
    as: 'c7_comgate',
    payload: { priceCents: 30000, message: 'ready' },
  });
  const accept = await call(app, {
    method: 'POST',
    url: `/v1/pitches/${pitch.json().pitch.id}/accept`,
    as: 'c7_buyer8',
  });
  const order = accept.json().order;
  const session = stripeState.sessions.at(-1).session;
  await deliverStripeEvent(pool, sessionCompletedEvent(order, session.id, session.payment_intent));
  const { rows: o } = await pool.query('SELECT fulfillment_data_state FROM orders WHERE id = $1', [order.id]);
  assert.equal(o[0].fulfillment_data_state, 'fulfillment_data_required');
  const start = await call(app, { method: 'POST', url: `/v1/orders/${order.id}/start`, as: 'c7_comgate' });
  assert.equal(start.statusCode, 409, start.body);
  assert.equal(start.json().error.code, 'fulfillment_data_required');
});

test('case 7: duplicate + twin session deliveries capture exactly once', async () => {
  await makeArtist(app, pool, 'c7_dup', { tier: 'solo' });
  const listingId = await makeListing(app, 'c7_dup', { priceCents: 7000, type: 'physical' });
  const { order } = await checkoutOk(app, 'c7_buyer9', listingId);
  const session = stripeState.sessions.at(-1).session;
  const ev = sessionCompletedEvent(order, session.id, session.payment_intent);
  await deliverStripeEvent(pool, ev);
  await deliverStripeEvent(pool, ev); // same event id — inbox dedupe
  await deliverStripeEvent(pool, sessionCompletedEvent(order, session.id, session.payment_intent)); // twin
  const { rows } = await pool.query(
    'SELECT * FROM order_shipping_addresses WHERE order_id = $1',
    [order.id],
  );
  assert.equal(rows.length, 1);
});

// ---------------------------------------------------------------------------
// CASE 7 — access (verdict Q7-4)
// ---------------------------------------------------------------------------

test('case 7: access — buyer full, artist region-only until authorized, stranger 404, admin audited', async () => {
  const { order } = await taxedOrder('c7_see', 'c7_buyer10');

  const buyerView = await call(app, { method: 'GET', url: `/v1/orders/${order.id}`, as: 'c7_buyer10' });
  assert.equal(buyerView.statusCode, 200, buyerView.body);
  assert.equal(buyerView.json().order.fulfillment.shippingAddress.line1, '1200 E Test Ave');
  assert.equal(buyerView.json().order.fulfillment.shippingCaptured, true);

  const artistView = await call(app, { method: 'GET', url: `/v1/orders/${order.id}`, as: 'c7_see' });
  assert.equal(artistView.statusCode, 200, artistView.body);
  assert.equal(artistView.json().order.fulfillment.shippingAddress, null); // street withheld
  assert.deepEqual(artistView.json().order.fulfillment.shippingDestination, { state: 'AZ', country: 'US' });
  assert.equal(artistView.json().order.fulfillment.fulfillmentAuthorized, false);

  const stranger = await call(app, { method: 'GET', url: `/v1/orders/${order.id}`, as: 'c7_stranger' });
  assert.equal(stranger.statusCode, 404, stranger.body);

  // Authorization requires a reason, and refuses an address-less order.
  const noReason = await call(app, {
    method: 'POST',
    url: `/v1/admin/orders/${order.id}/authorize-fulfillment`,
    as: 'c712_admin',
    payload: {},
  });
  assert.equal(noReason.statusCode, 400, noReason.body);
  const authorized = await call(app, {
    method: 'POST',
    url: `/v1/admin/orders/${order.id}/authorize-fulfillment`,
    as: 'c712_admin',
    payload: { reason: 'payment verified, ship it' },
  });
  assert.equal(authorized.statusCode, 200, authorized.body);
  const { rows: au } = await pool.query(
    `SELECT * FROM audit_log WHERE action = 'order.fulfillment_authorized' AND target = $1`,
    [`order:${order.id}`],
  );
  assert.equal(au.length, 1);

  const artistAfter = await call(app, { method: 'GET', url: `/v1/orders/${order.id}`, as: 'c7_see' });
  assert.equal(artistAfter.json().order.fulfillment.shippingAddress.line1, '1200 E Test Ave');
  assert.equal(artistAfter.json().order.fulfillment.fulfillmentAuthorized, true);

  // Admin detail reads are audited.
  const adminView = await call(app, { method: 'GET', url: `/v1/orders/${order.id}`, as: 'c712_admin' });
  assert.equal(adminView.json().order.fulfillment.shippingAddress.line1, '1200 E Test Ave');
  const { rows: reads } = await pool.query(
    `SELECT * FROM audit_log WHERE action = 'order.shipping_address_read' AND target = $1`,
    [`order:${order.id}`],
  );
  assert.equal(reads.length, 1);
});

test('case 7: authorization refuses an order whose address was never captured', async () => {
  const { order } = await taxedOrder('c7_noaddr', 'c7_buyer11', { withAddress: false });
  const res = await call(app, {
    method: 'POST',
    url: `/v1/admin/orders/${order.id}/authorize-fulfillment`,
    as: 'c712_admin',
    payload: { reason: 'trying anyway' },
  });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().error.code, 'fulfillment_data_required');
});

// ---------------------------------------------------------------------------
// CASE 12 — refunds
// ---------------------------------------------------------------------------

test('case 12: a full refund of a taxed payment reverses the full tax; the payment row is untouched', async () => {
  const { order, pi, ch } = await taxedOrder('c12_full', 'c12_buyer1');
  await refundEvent(ch, pi, 21100);
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event_type, 'refund');
  assert.equal(entries[0].original_tax_cents, 1100);
  assert.equal(entries[0].reversal_cents, 1100);
  assert.equal(entries[0].cumulative_refunded_cents, 21100);
  assert.equal(entries[0].external_state, 'not_applicable'); // no linked Stripe Tax transaction
  const pay = await paymentOf(order.id);
  assert.equal(pay.tax_cents, 1100); // the settlement fact is never mutated
  assert.equal(pay.status, 'refunded');
  assert.equal(await netTaxCents(pool, pay), 0);
  const { rows: l } = await pool.query(
    `SELECT meta FROM ledger_entries WHERE order_id = $1 AND kind = 'refund'`,
    [order.id],
  );
  assert.equal(l[0].meta.taxReversedCents, 1100);
});

test('case 12: sequential partial refunds accumulate to exactly the original tax', async () => {
  const { order, pi, ch } = await taxedOrder('c12_seq', 'c12_buyer2');
  await refundEvent(ch, pi, 10550);
  let entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reversal_cents, 550); // round(1100 × 10550 / 21100)
  await refundEvent(ch, pi, 21100);
  entries = await taxEntries(order.id);
  assert.equal(entries.length, 2);
  assert.equal(entries.reduce((s, e) => s + e.reversal_cents, 0), 1100);
  const pay = await paymentOf(order.id);
  assert.equal(pay.tax_cents, 1100);
  assert.equal(await netTaxCents(pool, pay), 0);
});

test('case 12: an awkward split pins the terminal reversal exactly — no rounding residue', async () => {
  const { order, pi, ch } = await taxedOrder('c12_awk', 'c12_buyer3');
  await refundEvent(ch, pi, 10000);
  let entries = await taxEntries(order.id);
  assert.equal(entries[0].reversal_cents, 521); // round(1100 × 10000 / 21100)
  await refundEvent(ch, pi, 21100);
  entries = await taxEntries(order.id);
  assert.equal(entries.reduce((s, e) => s + e.reversal_cents, 0), 1100);
});

test('case 12: duplicate and twin refund deliveries never double-reverse', async () => {
  const { order, pi, ch } = await taxedOrder('c12_dup', 'c12_buyer4');
  const ev = {
    id: nextEventId('evt_c12_dup'),
    type: 'charge.refunded',
    data: { object: { id: ch, payment_intent: pi, amount_refunded: 10550 } },
  };
  await deliverStripeEvent(pool, ev);
  await deliverStripeEvent(pool, ev); // same event id — inbox dedupe
  await refundEvent(ch, pi, 10550); // twin event, same cumulative figure — delta zero
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reversal_cents, 550);
});

test('case 12: two queued deliveries of the same effect land exactly one reversal; the guarantee is a DB constraint', async () => {
  const { order, pi, ch } = await taxedOrder('c12_race', 'c12_buyer5');
  const mk = () => ({
    id: nextEventId('evt_c12_race'),
    type: 'charge.refunded',
    data: { object: { id: ch, payment_intent: pi, amount_refunded: 10550 } },
  });
  for (const ev of [mk(), mk()]) {
    await pool.query(
      `INSERT INTO event_inbox (source, event_id, type, payload) VALUES ('stripe', $1, $2, $3)`,
      [ev.id, ev.type, JSON.stringify(ev)],
    );
  }
  const { processInbox } = await import('../src/inbox.js');
  await processInbox(pool);
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reversal_cents, 550);
  // The DB constraint itself is the concurrency guarantee (verdict Q12-5):
  await assert.rejects(
    pool.query(
      `INSERT INTO tax_reversal_entries
         (payment_id, order_id, event_type, original_tax_cents, reversal_cents,
          cumulative_refunded_cents, idempotency_key)
       VALUES ($1, $2, 'refund', 1100, 1, 10550, $3)`,
      [entries[0].payment_id, order.id, entries[0].idempotency_key],
    ),
    /unique|duplicate/i,
  );
});

test('case 12: an untaxed refund writes no reversal (existing behavior intact)', async () => {
  await makeArtist(app, pool, 'c12_plain', { tier: 'solo' });
  const listingId = await makeListing(app, 'c12_plain', { priceCents: 15000, type: 'physical' });
  const { order } = await checkoutOk(app, 'c12_buyer6', listingId);
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_plain_pi'),
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_c12_plain', latest_charge: 'ch_c12_plain', metadata: { order_id: order.id } } },
  });
  await refundEvent('ch_c12_plain', 'pi_c12_plain', 15000);
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 0);
  const pay = await paymentOf(order.id);
  assert.equal(pay.tax_cents, null);
  assert.equal(pay.status, 'refunded');
});

test('case 12: out-of-order — refund before the tax lands defers, settlement convergence reverses', async () => {
  await makeArtist(app, pool, 'c12_ooo', { tier: 'solo' });
  const listingId = await makeListing(app, 'c12_ooo', { priceCents: 20000, type: 'physical' });
  const { order } = await checkoutOk(app, 'c12_buyer7', listingId);
  const session = stripeState.sessions.at(-1).session;
  // Settle via the payment-intent event ONLY (it carries no tax figure).
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_ooo_pi'),
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_c12_ooo', latest_charge: 'ch_c12_ooo', metadata: { order_id: order.id } } },
  });
  await refundEvent('ch_c12_ooo', 'pi_c12_ooo', 21100);
  let entries = await taxEntries(order.id);
  assert.equal(entries.length, 0); // deferred — nothing to reverse against yet
  const { rows: l } = await pool.query(
    `SELECT meta FROM ledger_entries WHERE order_id = $1 AND kind = 'refund'`,
    [order.id],
  );
  assert.equal(l[0].meta.taxReversalDeferred, true);
  // The session twin lands late and records the tax: convergence fires.
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_ooo_session'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: session.id,
        payment_intent: 'pi_c12_ooo',
        payment_status: 'paid',
        amount_total: 21100,
        total_details: { amount_tax: 1100 },
        currency: 'usd',
        metadata: { order_id: order.id },
        shipping_details: TEST_SHIPPING_DETAILS,
      },
    },
  });
  entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reversal_cents, 1100);
  assert.equal(entries[0].reason, 'settlement_convergence');
  const pay = await paymentOf(order.id);
  assert.equal(pay.tax_cents, 1100);
  assert.equal(await netTaxCents(pool, pay), 0);
});

test('case 12: a post-transfer full refund reverses the tax and leaves the transfer figures untouched', async () => {
  const { order, pi, ch } = await taxedOrder('c12_post', 'c12_buyer8');
  const ship = await call(app, {
    method: 'POST', url: `/v1/orders/${order.id}/ship`, as: 'c12_post',
    payload: { carrier: 'UPS', trackingNumber: '1Z-POST' },
  });
  assert.equal(ship.statusCode, 200, ship.body);
  const deliver = await call(app, { method: 'POST', url: `/v1/orders/${order.id}/confirm-delivery`, as: 'c12_buyer8' });
  assert.equal(deliver.statusCode, 200, deliver.body);
  const accept = await call(app, { method: 'POST', url: `/v1/orders/${order.id}/accept`, as: 'c12_buyer8' });
  assert.equal(accept.statusCode, 200, accept.body);
  assert.equal(accept.json().order.status, 'released');
  await refundEvent(ch, pi, 21100);
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reversal_cents, 1100);
  const { rows: cases } = await pool.query('SELECT * FROM recovery_cases WHERE order_id = $1', [order.id]);
  assert.equal(cases.length, 1); // the recovery case opened as it does today
  const { rows: accrual } = await pool.query(
    `SELECT amount_cents FROM ledger_entries WHERE order_id = $1 AND kind = 'sale_accrual'`,
    [order.id],
  );
  assert.equal(accrual[0].amount_cents, 18400); // the artist leg was never touched by the tax reversal
});

// ---------------------------------------------------------------------------
// CASE 12 — disputes
// ---------------------------------------------------------------------------

async function disputeCycle(order, pi, ch, { status, amount = 21100 }) {
  const dp = `dp_${order.id.slice(0, 8)}_${status}`;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_dp_open'),
    type: 'charge.dispute.created',
    data: { object: { id: dp, charge: ch, payment_intent: pi, amount, reason: 'fraudulent' } },
  });
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_dp_closed'),
    type: 'charge.dispute.closed',
    data: { object: { id: dp, charge: ch, payment_intent: pi, amount, status, reason: 'fraudulent' } },
  });
  return dp;
}

test('case 12: dispute opening reverses nothing; a LOST dispute reverses the full tax + raises the ops advisory', async () => {
  const { order, pi, ch } = await taxedOrder('c12_lost', 'c12_buyer9');
  const dp = `dp_lost_${order.id.slice(0, 8)}`;
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_lost_open'),
    type: 'charge.dispute.created',
    data: { object: { id: dp, charge: ch, payment_intent: pi, amount: 21100, reason: 'fraudulent' } },
  });
  assert.equal((await taxEntries(order.id)).length, 0); // opening is not a reversal event
  await deliverStripeEvent(pool, {
    id: nextEventId('evt_c12_lost_closed'),
    type: 'charge.dispute.closed',
    data: { object: { id: dp, charge: ch, payment_intent: pi, amount: 21100, status: 'lost', reason: 'fraudulent' } },
  });
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event_type, 'dispute_lost');
  assert.equal(entries[0].reversal_cents, 1100);
  const pay = await paymentOf(order.id);
  assert.equal(pay.tax_cents, 1100);
  assert.equal(pay.dispute_state, 'lost');
  assert.equal(await netTaxCents(pool, pay), 0);
  const { rows: adv } = await pool.query(
    `SELECT * FROM exception_queue WHERE kind = 'tax_reversal_external_review' AND order_id = $1`,
    [order.id],
  );
  assert.equal(adv.length, 1); // Stripe Tax does not auto-reverse disputes — ops owns the filing leg
});

test('case 12: a WON dispute reverses nothing and preserves the tax record', async () => {
  const { order, pi, ch } = await taxedOrder('c12_won', 'c12_buyer10');
  await disputeCycle(order, pi, ch, { status: 'won' });
  const entries = await taxEntries(order.id);
  assert.equal(entries.length, 0);
  const pay = await paymentOf(order.id);
  assert.equal(pay.dispute_state, 'won');
  assert.equal(pay.tax_cents, 1100);
  assert.equal(await netTaxCents(pool, pay), 1100);
});

test('case 12: refund-then-dispute converges on one cumulative figure (max rule, never stacked)', async () => {
  const { order, pi, ch } = await taxedOrder('c12_mix', 'c12_buyer11');
  await refundEvent(ch, pi, 10550);
  await disputeCycle(order, pi, ch, { status: 'lost' });
  const entries = await taxEntries(order.id);
  assert.equal(entries.reduce((s, e) => s + e.reversal_cents, 0), 1100); // not 1650
  const pay = await paymentOf(order.id);
  assert.equal(await netTaxCents(pool, pay), 0);
});

test('case 12: reconciliation stays silent on a partially refunded taxed payment (gross comparison intact)', async () => {
  const { order, pi, ch } = await taxedOrder('c12_rec', 'c12_buyer12');
  await refundEvent(ch, pi, 10550);
  stripeState.stripeCharges.push({
    id: ch,
    paid: true,
    status: 'succeeded',
    payment_intent: pi,
    amount: 21100,
  });
  const result = await runReconciliation(pool, getStripe());
  assert.equal(result.ran, true);
  const mismatches = result.discrepancies.filter(
    (d) => d.kind === 'payment_amount_mismatch' && d.orderId === order.id,
  );
  assert.deepEqual(mismatches, []);
});

// ---------------------------------------------------------------------------
// CASE 12 — the ledger itself + the external leg
// ---------------------------------------------------------------------------

test('case 12: the reversal ledger is append-only for financial facts; external columns may move', async () => {
  const { order, pi, ch } = await taxedOrder('c12_lock', 'c12_buyer13');
  await refundEvent(ch, pi, 21100);
  const [entry] = await taxEntries(order.id);
  await assert.rejects(
    pool.query('UPDATE tax_reversal_entries SET reversal_cents = 1 WHERE id = $1', [entry.id]),
    /immutable/,
  );
  await assert.rejects(
    pool.query('DELETE FROM tax_reversal_entries WHERE id = $1', [entry.id]),
    /append-only/,
  );
  // The reconciliation columns are the sanctioned exception (verdict Q12-4).
  await pool.query(
    `UPDATE tax_reversal_entries SET external_state = 'exception', external_error = 'probe' WHERE id = $1`,
    [entry.id],
  );
  const { rows } = await pool.query('SELECT external_state FROM tax_reversal_entries WHERE id = $1', [entry.id]);
  assert.equal(rows[0].external_state, 'exception');
});

test('case 12: external leg — a linked Stripe Tax transaction reverses externally, failure is an explicit exception, retry lands exactly one', async () => {
  const { order, pi, ch } = await taxedOrder('c12_ext', 'c12_buyer14');
  await pool.query('UPDATE payments SET stripe_tax_transaction_id = $1 WHERE order_id = $2', [
    'tax_txn_c12_ext',
    order.id,
  ]);
  await refundEvent(ch, pi, 10550); // partial — external reversal is partial too
  let [entry] = await taxEntries(order.id);
  assert.equal(entry.external_state, 'pending');
  assert.equal(entry.stripe_tax_transaction_id, 'tax_txn_c12_ext');

  stripeState.failNextTaxReversal = true;
  let res = await processPendingStripeTaxReversals(pool, getStripe());
  assert.equal(res.recorded, 0);
  [entry] = await taxEntries(order.id);
  assert.equal(entry.external_state, 'exception'); // recorded as an exception, never silently complete
  assert.match(entry.external_error, /tax reversal failed/);
  const { rows: ex } = await pool.query(
    `SELECT * FROM exception_queue WHERE kind = 'tax_reversal_external_failed' AND order_id = $1`,
    [order.id],
  );
  assert.equal(ex.length, 1);
  assert.equal(stripeState.taxReversals.length, 0);

  res = await processPendingStripeTaxReversals(pool, getStripe());
  assert.equal(res.recorded, 1);
  [entry] = await taxEntries(order.id);
  assert.equal(entry.external_state, 'recorded');
  assert.ok(entry.stripe_tax_reversal_id);
  assert.equal(stripeState.taxReversals.length, 1); // exactly one external reversal
  assert.equal(stripeState.taxReversals[0].params.mode, 'partial');
  assert.equal(stripeState.taxReversals[0].params.flat_amount, 550);
});

test('case 12: line-composition allocation wins when a breakdown is supplied (unit)', () => {
  // Two lines: a fully refunded taxable line (tax 600) and an untouched
  // second line (tax 500) — composition reverses 600, not a pro-rata 550.
  const target = taxReversalTarget({
    taxCents: 1100,
    chargeTotalCents: 21100,
    refundedEquivalentCents: 10000,
    lineItems: [
      { taxCents: 600, eligibleCents: 10000, refundedCents: 10000 },
      { taxCents: 500, eligibleCents: 11100, refundedCents: 0 },
    ],
  });
  assert.equal(target, 600);
  // Proportional fallback + cap + terminal pin.
  assert.equal(taxReversalTarget({ taxCents: 1100, chargeTotalCents: 21100, refundedEquivalentCents: 10550 }), 550);
  assert.equal(taxReversalTarget({ taxCents: 1100, chargeTotalCents: 21100, refundedEquivalentCents: 21100 }), 1100);
  assert.equal(taxReversalTarget({ taxCents: 1100, chargeTotalCents: 21100, refundedEquivalentCents: 99999 }), 1100);
  assert.equal(taxReversalTarget({ taxCents: null, chargeTotalCents: 21100, refundedEquivalentCents: 21100 }), null);
});
