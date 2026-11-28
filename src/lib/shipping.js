// Shipping address persistence — proof case 7 (ChatGPT verdict
// 2026-11-28, Q7-1…Q7-5).
//
// Stripe Checkout collects a US shipping address on physical orders
// (src/lib/tax.js taxSessionParams), but until this build nothing read
// it back: the address lived and died inside Stripe's session object
// and the artist shipped to a destination the engine could not show.
//
// The law this module implements:
//   * Order-scoped only (Q7-3): the address is a fact about ONE order,
//     stored in order_shipping_addresses — never written to any buyer
//     profile or address book.
//   * Presence-driven capture (build spec §1.1, wrinkle 2): commission
//     orders carry kind='commission' regardless of deliverable type, so
//     the capture rule is the session payload itself — if the session
//     carries shipping details, store them; if it doesn't, store
//     nothing. Stripe only populates the field when an address was
//     collected.
//   * PAID ≠ READY TO FULFILL (Q7-2): an order that NEEDS an address
//     (physical listing, or a commission whose brief declared a
//     physical deliverable) whose completed session yields no usable
//     address lands in the explicit exception state
//     orders.fulfillment_data_state = 'fulfillment_data_required', with
//     a deduped exception_queue row and an audit row. The ship/start
//     gates (src/lib/fulfillment.js) refuse to move without a captured
//     address. Capture NEVER throws into settlement: a malformed
//     payload degrades to the exception state, not a rolled-back
//     payment (the handlers run inside the inbox transaction).
//   * Durable retry (Q7-2): hard failures roll the inbox event back
//     (it stays unprocessed and is retried by the drain); soft failures
//     (the exception state) are retried by retryShippingCaptures,
//     which re-reads the session from Stripe on the commerce sweep —
//     never relying on Stripe redelivering the webhook.
//   * Access (Q7-4) is enforced at the read path in
//     src/routes/orders.js (orderView): buyer full · admin full +
//     audited · artist region-only until FULFILLMENT_AUTHORIZED
//     (orders.fulfillment_authorized_at, set by an admin action).

function cleanStr(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * The shipping address a completed Checkout session carries, normalized
 * to the order_shipping_addresses shape, or null when no usable address
 * is present. Dual-shape by design: the SDK is pinned to API
 * 2024-11-20.acacia (session.shipping_details); the Basil-era shape
 * (session.collected_information.shipping_details) is read as a
 * fallback so the capture survives the webhook endpoint's API version
 * either way (build spec Q7-1). Never throws — a malformed payload
 * yields null, exactly as sessionTaxCents yields null for an
 * untrustworthy figure.
 */
export function sessionShippingDetails(session) {
  const sd = session?.shipping_details || session?.collected_information?.shipping_details;
  if (!sd || typeof sd !== 'object') return null;
  const addr = sd.address;
  if (!addr || typeof addr !== 'object') return null;
  const out = {
    recipientName: cleanStr(sd.name),
    line1: cleanStr(addr.line1),
    line2: cleanStr(addr.line2),
    city: cleanStr(addr.city),
    state: cleanStr(addr.state),
    postalCode: cleanStr(addr.postal_code),
    country: cleanStr(addr.country),
    phone: cleanStr(sd.phone_number) || cleanStr(sd.phone),
  };
  // Usable = deliverable-shaped: a street line or a postal code. An
  // empty address object is a collection artifact, not an address.
  if (!out.line1 && !out.postalCode) return null;
  return out;
}

/**
 * Whether this order's fulfillment needs a shipping destination:
 * a physical listing order always does; a commission order does when
 * its brief declared a physical deliverable (resolved through the
 * awarded pitch — commissions.js sets pitches.order_id at accept).
 * Digital / music / service orders never collect one.
 */
export async function orderNeedsShippingAddress(client, order) {
  const { rows } = await client.query('SELECT kind FROM fulfillments WHERE order_id = $1', [
    order.id,
  ]);
  const kind = rows[0]?.kind;
  if (kind === 'physical') return true;
  if (kind !== 'commission') return false;
  const { rows: b } = await client.query(
    `SELECT br.deliverable_type FROM pitches p
       JOIN briefs br ON br.id = p.brief_id
      WHERE p.order_id = $1`,
    [order.id],
  );
  return b[0]?.deliverable_type === 'physical';
}

async function markCaptureRequired(client, order, session, detail) {
  const { rows } = await client.query(
    `UPDATE orders
        SET fulfillment_data_state = 'fulfillment_data_required', updated_at = now()
      WHERE id = $1 AND shipping_captured_at IS NULL
        AND fulfillment_data_state <> 'fulfillment_data_required'
      RETURNING id`,
    [order.id],
  );
  if (!rows.length) return; // already flagged (or captured meanwhile)
  await client.query(
    `INSERT INTO audit_log (actor_account_id, action, target, reason, meta)
     VALUES (NULL, 'payment.shipping_capture_required', $1, $2, $3)`,
    [
      `order:${order.id}`,
      'checkout completed without a usable shipping address — fulfillment is blocked until capture succeeds',
      JSON.stringify({ sessionId: session?.id || null, ...detail }),
    ],
  );
  await client.query(
    `INSERT INTO exception_queue (kind, order_id, account_id, stripe_object_id, detail, dedupe_key)
     VALUES ('shipping_capture_required', $1, $2, $3, $4, $5)
     ON CONFLICT (dedupe_key) DO UPDATE
       SET detail = EXCLUDED.detail, updated_at = now()
       WHERE exception_queue.state = 'open'`,
    [
      order.id,
      order.buyer_account_id || null,
      session?.id || null,
      JSON.stringify(detail),
      `shipping_capture_required:${order.id}`,
    ],
  );
}

async function resolveCaptureException(client, order) {
  await client.query(
    `UPDATE exception_queue
        SET state = 'resolved', resolution_reason = 'shipping address captured', resolved_at = now(), updated_at = now()
      WHERE dedupe_key = $1 AND state = 'open'`,
    [`shipping_capture_required:${order.id}`],
  );
}

/**
 * Capture the session's shipping address onto the order. Runs inside
 * the caller's transaction (the inbox transaction for webhook
 * deliveries). Returns an outcome object; never throws on payload
 * shape. Outcomes:
 *   captured — a new address row landed (first-value-wins: an existing
 *              row is never overwritten, verdict Q7-1 requirement 5 +
 *              the settlement tax pattern).
 *   already  — an address was already on file; nothing changed.
 *   absent   — the session carried no address and this order needs
 *              none (digital / music / service).
 *   required — the session carried no usable address but this order
 *              needs one: exception state raised (see header).
 */
export async function captureShippingAddress(client, order, session) {
  const details = sessionShippingDetails(session);
  if (!details) {
    if (await orderNeedsShippingAddress(client, order)) {
      await markCaptureRequired(client, order, session, {
        sessionPaymentStatus: session?.payment_status || null,
      });
      return { outcome: 'required' };
    }
    return { outcome: 'absent' };
  }
  const { rows } = await client.query(
    `INSERT INTO order_shipping_addresses
       (order_id, recipient_name, address_line_1, address_line_2, city, state,
        postal_code, country, phone, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'stripe_checkout')
     ON CONFLICT (order_id) DO NOTHING
     RETURNING id`,
    [
      order.id,
      details.recipientName,
      details.line1,
      details.line2,
      details.city,
      details.state,
      details.postalCode,
      details.country,
      details.phone,
    ],
  );
  await client.query(
    `UPDATE orders
        SET shipping_captured_at = COALESCE(shipping_captured_at, now()),
            fulfillment_data_state = 'ok',
            updated_at = now()
      WHERE id = $1`,
    [order.id],
  );
  if (rows.length) {
    const { rows: f } = await client.query('SELECT id FROM fulfillments WHERE order_id = $1', [
      order.id,
    ]);
    if (f.length) {
      await client.query(
        `INSERT INTO fulfillment_events (fulfillment_id, event, actor_account_id, meta)
         VALUES ($1, 'shipping_address_captured', NULL, $2)`,
        [f[0].id, JSON.stringify({ source: 'stripe_checkout', sessionId: session?.id || null })],
      );
    }
    await resolveCaptureException(client, order);
    return { outcome: 'captured' };
  }
  await resolveCaptureException(client, order);
  return { outcome: 'already' };
}

/**
 * The fulfillment gate (verdict invariant: PAID ≠ READY TO FULFILL).
 * Throws an Error with code 'fulfillment_data_required' (409) when the
 * order needs a shipping address and none is captured. Called by the
 * ship/start transitions in src/lib/fulfillment.js. Orders that need
 * no address pass unconditionally.
 */
export async function assertFulfillmentDataReady(pool, orderId) {
  const { rows } = await pool.query(
    'SELECT shipping_captured_at, fulfillment_data_state FROM orders WHERE id = $1',
    [orderId],
  );
  const order = rows[0];
  if (!order) return;
  if (order.shipping_captured_at) return;
  const needs = await orderNeedsShippingAddress(pool, { id: orderId });
  if (!needs) return;
  const err = new Error(
    'This order has no captured shipping address — fulfillment cannot proceed until the delivery destination is on file (FULFILLMENT_DATA_REQUIRED)',
  );
  err.code = 'fulfillment_data_required';
  err.statusCode = 409;
  throw err;
}

/**
 * Durable retry for the exception state (verdict Q7-2): every order
 * flagged fulfillment_data_required with a retrievable checkout
 * session gets its session re-read from Stripe and capture re-run in
 * its own transaction. A still-address-less session leaves the flag
 * standing (the exception queue row stays open for a human). Runs on
 * the commerce sweep (worker + server loop); idempotent.
 */
export async function retryShippingCaptures(pool, stripe, { limit = 25 } = {}) {
  if (!stripe) return { attempted: 0, captured: 0, reason: 'stripe_unconfigured' };
  const { rows } = await pool.query(
    `SELECT * FROM orders
      WHERE fulfillment_data_state = 'fulfillment_data_required'
        AND shipping_captured_at IS NULL
        AND stripe_checkout_session_id IS NOT NULL
        AND status NOT IN ('canceled', 'refunded')
      ORDER BY created_at ASC
      LIMIT $1`,
    [limit],
  );
  let captured = 0;
  for (const order of rows) {
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(order.stripe_checkout_session_id);
    } catch {
      continue; // retrieval failure leaves the flag; next sweep retries
    }
    if (!sessionShippingDetails(session)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await captureShippingAddress(client, order, session);
      await client.query('COMMIT');
      if (res.outcome === 'captured' || res.outcome === 'already') captured++;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return { attempted: rows.length, captured };
}
