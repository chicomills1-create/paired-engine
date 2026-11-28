// Tax reversal integrity — proof case 12 (ChatGPT verdict 2026-11-28,
// Q12-1…Q12-5).
//
// The defect: applyChargeRefunded and the lost-dispute path moved
// refunded_cents and wrote refund ledger entries, but nothing ever
// reversed payments.tax_cents — after any refund the engine's
// collected-tax figure stayed at the full settled amount forever.
//
// The law this module implements:
//   * Reverse by ADDITION, never subtraction (Q12-1): every reversal
//     is a new append-only tax_reversal_entries row. payments.tax_cents
//     is the settlement fact and is never mutated; reconciliation's
//     gross comparison (amount_cents + tax_cents) stays true. Net
//     collected tax = tax_cents − SUM(reversal_cents).
//   * ONE shared service (Q12-3): refunds and lost disputes call the
//     same function with distinct event types/reasons. A won dispute
//     records its outcome on the payment (dispute_state) and reverses
//     NOTHING. A dispute merely opening is not a reversal event.
//   * Cumulative-target math (Q12-2): the reversal for a payment is
//     computed from the CUMULATIVE refunded-equivalent figure, so
//     partial refunds are self-correcting and a sequence that reaches
//     a full refund reverses exactly the original tax — the terminal
//     target is pinned to the tax itself, leaving no rounding residue.
//     Line composition wins when a breakdown is supplied; otherwise
//     the proportional fallback T_r = round(T_o × R / O) in integer
//     cents, O being the CHARGE TOTAL (amount_cents + tax_cents) —
//     charge.amount_refunded is denominated against price + tax.
//     Cumulative reversals are capped at the original tax.
//   * Two-layer idempotency, DB-enforced (Q12-5): the inbox dedupes
//     the Stripe event id (layer 1); the ledger's idempotency_key is
//     keyed on the underlying FINANCIAL EFFECT — (payment, refund
//     charge, cumulative refunded) or (payment, dispute) — so a
//     different event reporting the same effect lands no second row
//     (layer 2). The UNIQUE constraint + ON CONFLICT DO NOTHING inside
//     the transaction holds this under concurrent processing.
//   * Ordering hazard (build spec §2.2 step 4): tax_cents is recorded
//     by whichever session event lands; a refund can be applied while
//     tax_cents is still NULL. The reversal then DEFERS (nothing is
//     written), and convergeTaxReversal — called from settlePayment
//     when a session delivery records the tax on an already-refunded
//     or dispute-lost payment — computes the reversal at that moment.
//     The delta-from-cumulative-sum design makes every path converge
//     on the same totals exactly once.
//   * External leg (Q12-4): the engine ledger is authoritative. Where
//     a payment carries a linked Stripe Tax transaction
//     (payments.stripe_tax_transaction_id — the engine's current
//     Checkout automatic_tax model stores none; see migration 0012),
//     the entry starts 'pending' and processPendingStripeTaxReversals
//     creates the Stripe Tax reversal, storing its id; a failure moves
//     the entry to 'exception' with the error attached AND a deduped
//     exception_queue row — never a silent completion. Without a
//     linked transaction the external leg closes as 'not_applicable';
//     for lost disputes an ops advisory is raised on the exception
//     queue, because Stripe Tax does not auto-reverse a dispute the
//     way it does an issued refund (the filing adjustment is an ops
//     matter; the engine record reverses regardless).

/**
 * The cumulative tax-reversal TARGET for a payment, in cents, or null
 * when the tax is not yet recorded (defer — see header). Pure.
 *
 * lineItems (optional): [{ taxCents, eligibleCents, refundedCents }]
 * per-line attribution — when supplied, each line reverses by its own
 * cumulative rule and the targets sum (verdict Q12-2 preferred path).
 * The engine's orders are single-line and payments store tax only in
 * aggregate, so production calls today take the proportional fallback;
 * the composition path is here for the first multi-line source.
 */
export function taxReversalTarget({ taxCents, chargeTotalCents, refundedEquivalentCents, lineItems = null }) {
  if (!Number.isInteger(taxCents) || taxCents < 0) return null;
  if (taxCents === 0) return 0;
  if (Array.isArray(lineItems) && lineItems.length) {
    let target = 0;
    for (const line of lineItems) {
      const lt = Number.isInteger(line.taxCents) ? line.taxCents : 0;
      const el = Number.isInteger(line.eligibleCents) ? line.eligibleCents : 0;
      const rf = Number.isInteger(line.refundedCents) ? line.refundedCents : 0;
      if (lt <= 0 || el <= 0 || rf <= 0) continue;
      target += rf >= el ? lt : Math.round((lt * rf) / el);
    }
    return Math.min(target, taxCents);
  }
  const refunded = Number.isInteger(refundedEquivalentCents) ? refundedEquivalentCents : 0;
  if (refunded <= 0) return 0;
  if (!Number.isInteger(chargeTotalCents) || chargeTotalCents <= 0) return 0;
  if (refunded >= chargeTotalCents) return taxCents; // terminal pin: exact, no residue
  return Math.min(Math.round((taxCents * refunded) / chargeTotalCents), taxCents);
}

/** Sum of reversals already recorded for a payment. */
export async function reversedTaxTotal(client, paymentId) {
  const { rows } = await client.query(
    'SELECT COALESCE(SUM(reversal_cents), 0)::int AS total FROM tax_reversal_entries WHERE payment_id = $1',
    [paymentId],
  );
  return rows[0].total;
}

/** Net collected tax for a payment row: the derived figure (Q12-1). */
export async function netTaxCents(client, payment) {
  if (!payment || !Number.isInteger(payment.tax_cents)) return null;
  return payment.tax_cents - (await reversedTaxTotal(client, payment.id));
}

/**
 * The shared reversal service (Q12-3). Computes the delta between the
 * cumulative target and what is already reversed, and appends exactly
 * one ledger entry for it. Runs inside the caller's transaction.
 *
 * refundedEquivalentCents is the cumulative charge-total figure the
 * money-back event represents: charge.amount_refunded for refunds;
 * max(refunded_cents, dispute.amount) for a lost dispute (build spec
 * §2.2 — the two paths converge on one cumulative figure, never stack).
 *
 * Returns { reversedCents (the delta appended), targetCents, deferred }
 * — deferred=true when tax_cents is not yet recorded; the settlement
 * convergence hook settles the account when the tax lands.
 */
export async function reverseTaxForPayment(
  client,
  {
    payment,
    eventType,
    chargeId = null,
    disputeId = null,
    eventId = null,
    refundedEquivalentCents,
    reason = null,
    lineItems = null,
  },
) {
  if (!payment) return { reversedCents: 0, targetCents: null, deferred: false };
  if (!Number.isInteger(payment.tax_cents)) {
    return { reversedCents: 0, targetCents: null, deferred: true };
  }
  const chargeTotalCents = payment.amount_cents + payment.tax_cents;
  const target = taxReversalTarget({
    taxCents: payment.tax_cents,
    chargeTotalCents,
    refundedEquivalentCents,
    lineItems,
  });
  const already = await reversedTaxTotal(client, payment.id);
  const delta = target - already;
  if (delta <= 0) return { reversedCents: 0, targetCents: target, deferred: false };

  const idempotencyKey =
    eventType === 'dispute_lost'
      ? `taxrev:${payment.id}:dispute:${disputeId}`
      : `taxrev:${payment.id}:refund:${chargeId}:${refundedEquivalentCents}`;
  const linkedTaxTransaction = payment.stripe_tax_transaction_id || null;
  const { rows } = await client.query(
    `INSERT INTO tax_reversal_entries
       (payment_id, order_id, event_type, stripe_charge_id, stripe_dispute_id,
        stripe_event_id, original_tax_cents, reversal_cents,
        cumulative_refunded_cents, currency, reason, idempotency_key,
        stripe_tax_transaction_id, external_state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      payment.id,
      payment.order_id,
      eventType,
      chargeId,
      disputeId,
      eventId,
      payment.tax_cents,
      delta,
      refundedEquivalentCents,
      payment.currency || 'USD',
      reason,
      idempotencyKey,
      linkedTaxTransaction,
      linkedTaxTransaction ? 'pending' : 'not_applicable',
    ],
  );
  if (!rows.length) {
    // The same financial effect was already recorded under this key
    // (layer-2 duplicate): no second entry, no second effect.
    return { reversedCents: 0, targetCents: target, deferred: false, duplicate: true };
  }
  if (eventType === 'dispute_lost' && !linkedTaxTransaction) {
    // Stripe Tax does not auto-reverse a lost dispute (build spec
    // Q12-2 split, verdict Q12-4): the engine record has reversed;
    // the Stripe-Tax-reporting adjustment is handed to ops as a
    // deduped advisory — visible, never silent.
    await client.query(
      `INSERT INTO exception_queue (kind, order_id, account_id, stripe_object_id, detail, dedupe_key)
       VALUES ('tax_reversal_external_review', $1, NULL, $2, $3, $4)
       ON CONFLICT (dedupe_key) DO UPDATE
         SET detail = EXCLUDED.detail, updated_at = now()
         WHERE exception_queue.state = 'open'`,
      [
        payment.order_id,
        disputeId,
        JSON.stringify({
          paymentId: payment.id,
          reversalEntryId: rows[0].id,
          reversalCents: delta,
          note: 'lost-dispute tax reversal recorded in the engine ledger; Stripe Tax reporting does not auto-reverse disputes — filing adjustment is an ops action',
        }),
        `tax_reversal_external_review:${rows[0].id}`,
      ],
    );
  }
  return { reversedCents: delta, targetCents: target, deferred: false, entryId: rows[0].id };
}

/**
 * Settlement convergence (ordering hazard): called from settlePayment
 * when a session delivery records tax_cents on a payment that ALREADY
 * carries money-back state (refunded_cents > 0, or a lost dispute).
 * Recomputes the reversal from the recorded state, using the
 * originating cause so the entry carries the right event type and the
 * same idempotency identity the original path would have used.
 */
export async function convergeTaxReversal(client, payment) {
  if (!payment || !Number.isInteger(payment.tax_cents)) return { reversedCents: 0 };
  const lost = payment.dispute_state === 'lost';
  if (!lost && !(payment.refunded_cents > 0)) return { reversedCents: 0 };
  const chargeTotalCents = payment.amount_cents + payment.tax_cents;
  const refundedEquivalentCents = lost
    ? chargeTotalCents // a lost dispute pulled the disputed charge in full
    : payment.refunded_cents;
  return reverseTaxForPayment(client, {
    payment,
    eventType: lost ? 'dispute_lost' : 'refund',
    chargeId: payment.stripe_charge_id || null,
    disputeId: payment.stripe_dispute_id || null,
    eventId: null,
    refundedEquivalentCents,
    reason: 'settlement_convergence',
  });
}

/**
 * The external leg (Q12-4): for every reversal entry whose payment
 * carries a linked Stripe Tax transaction and whose external reversal
 * has not landed, create the Stripe Tax reversal and store its id.
 * A failure leaves the internal entry standing, moves it to
 * 'exception' with the error attached, and raises a deduped exception
 * row — completion is never faked. Runs on the reconciliation cadence;
 * retries 'exception' entries (a retry that succeeds lands exactly one
 * external reversal: the entry's idempotency key is the reference).
 */
export async function processPendingStripeTaxReversals(pool, stripe, { limit = 25 } = {}) {
  if (!stripe) return { processed: 0, recorded: 0, reason: 'stripe_unconfigured' };
  const { rows } = await pool.query(
    `SELECT * FROM tax_reversal_entries
      WHERE external_state IN ('pending', 'exception')
        AND stripe_tax_transaction_id IS NOT NULL
      ORDER BY created_at ASC
      LIMIT $1`,
    [limit],
  );
  let recorded = 0;
  for (const entry of rows) {
    try {
      const reversal = await stripe.tax.transactions.createReversal(entry.stripe_tax_transaction_id, {
        mode: entry.reversal_cents >= entry.original_tax_cents ? 'full' : 'partial',
        ...(entry.reversal_cents < entry.original_tax_cents
          ? { flat_amount: entry.reversal_cents }
          : {}),
        reference: entry.idempotency_key,
      });
      await pool.query(
        `UPDATE tax_reversal_entries
            SET external_state = 'recorded', stripe_tax_reversal_id = $2,
                external_error = NULL, updated_at = now()
          WHERE id = $1`,
        [entry.id, reversal?.id || null],
      );
      recorded++;
    } catch (err) {
      const message = String(err.message || err).slice(0, 500);
      await pool.query(
        `UPDATE tax_reversal_entries
            SET external_state = 'exception', external_error = $2, updated_at = now()
          WHERE id = $1`,
        [entry.id, message],
      );
      await pool.query(
        `INSERT INTO exception_queue (kind, order_id, account_id, stripe_object_id, detail, dedupe_key)
         VALUES ('tax_reversal_external_failed', $1, NULL, $2, $3, $4)
         ON CONFLICT (dedupe_key) DO UPDATE
           SET detail = EXCLUDED.detail, updated_at = now()
           WHERE exception_queue.state = 'open'`,
        [
          entry.order_id,
          entry.stripe_tax_transaction_id,
          JSON.stringify({ reversalEntryId: entry.id, error: message }),
          `tax_reversal_external_failed:${entry.id}`,
        ],
      );
    }
  }
  return { processed: rows.length, recorded };
}
