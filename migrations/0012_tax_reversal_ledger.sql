-- 0012_tax_reversal_ledger.sql — PAIRED engine proof case 12 (ChatGPT
-- verdict 2026-11-28, content/REVIEW-VERDICT-CASES-7-12-2026-11-28.md,
-- Q12-1…Q12-5): refunds and lost disputes reverse the RECORDED tax by
-- addition, never by subtraction.
--
-- The verdict's structure: a dedicated APPEND-ONLY tax-reversal ledger
-- linked to the original payment and the originating refund/dispute.
-- payments.tax_cents (the settlement fact, 0007) is NEVER mutated or
-- decremented — reconciliation compares the GROSS charge
-- (amount_cents + tax_cents) against Stripe. Net collected tax is the
-- derived figure tax_cents − SUM(tax_reversal_entries.reversal_cents).
-- This supersedes the build spec's payments.tax_refunded_cents column
-- sketch; the verdict governs.
--
-- Immutability (following the 0009 intake_events pattern, refined):
-- the trigger forbids DELETE outright and forbids changing any
-- FINANCIAL fact on UPDATE (payment, order, event type, amounts,
-- idempotency key, creation time). The external-reconciliation columns
-- (stripe_tax_reversal_id, external_state, external_error, updated_at)
-- MAY move: verdict Q12-4 requires the entry to record the Stripe Tax
-- reversal outcome after the fact, and a failed external leg must stay
-- visibly attached to the entry it belongs to.
--
-- Idempotency is a DATABASE constraint, not an application habit
-- (verdict Q12-5): idempotency_key is UNIQUE, and every insert is
-- ON CONFLICT DO NOTHING inside the caller's transaction, so two
-- workers processing duplicate deliveries concurrently land one row.
--
-- payments.stripe_tax_transaction_id: the link to the original Stripe
-- Tax transaction, when one is known. NULL today by fact, not by
-- omission: the engine's Stripe Tax model is Checkout automatic_tax
-- (src/lib/tax.js) — Stripe creates the tax transaction inside
-- Checkout and the engine has never stored its id. The column exists
-- so the external reversal leg (Q12-4) activates the moment a payment
-- carries the link; entries without it close their external leg as
-- 'not_applicable' (refunds) or raise the ops advisory (disputes —
-- Stripe Tax does not auto-reverse a lost dispute; see the build
-- report for the full model note).

CREATE TABLE IF NOT EXISTS tax_reversal_entries (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id                uuid NOT NULL REFERENCES payments(id),
  order_id                  uuid REFERENCES orders(id),
  event_type                text NOT NULL
                            CHECK (event_type IN ('refund', 'dispute_lost')),
  stripe_charge_id          text,
  stripe_dispute_id         text,
  stripe_event_id           text,
  original_tax_cents        integer NOT NULL CHECK (original_tax_cents >= 0),
  reversal_cents            integer NOT NULL CHECK (reversal_cents > 0),
  cumulative_refunded_cents integer NOT NULL CHECK (cumulative_refunded_cents >= 0),
  currency                  text NOT NULL DEFAULT 'USD',
  tax_component_ref         text,
  reason                    text,
  idempotency_key           text NOT NULL UNIQUE,
  stripe_tax_transaction_id text,
  stripe_tax_reversal_id    text,
  external_state            text NOT NULL DEFAULT 'pending'
                            CHECK (external_state IN ('pending', 'recorded',
                                                      'exception', 'not_applicable')),
  external_error            text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tax_reversal_entries_payment_idx
  ON tax_reversal_entries (payment_id, created_at);
CREATE INDEX IF NOT EXISTS tax_reversal_entries_external_idx
  ON tax_reversal_entries (external_state, created_at)
  WHERE external_state IN ('pending', 'exception');

CREATE OR REPLACE FUNCTION tax_reversal_entries_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tax_reversal_entries are append-only: deletes are forbidden';
  END IF;
  IF NEW.payment_id IS DISTINCT FROM OLD.payment_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.event_type IS DISTINCT FROM OLD.event_type
     OR NEW.stripe_charge_id IS DISTINCT FROM OLD.stripe_charge_id
     OR NEW.stripe_dispute_id IS DISTINCT FROM OLD.stripe_dispute_id
     OR NEW.stripe_event_id IS DISTINCT FROM OLD.stripe_event_id
     OR NEW.original_tax_cents IS DISTINCT FROM OLD.original_tax_cents
     OR NEW.reversal_cents IS DISTINCT FROM OLD.reversal_cents
     OR NEW.cumulative_refunded_cents IS DISTINCT FROM OLD.cumulative_refunded_cents
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.tax_component_ref IS DISTINCT FROM OLD.tax_component_ref
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.stripe_tax_transaction_id IS DISTINCT FROM OLD.stripe_tax_transaction_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'tax_reversal_entries financial facts are immutable: record a correction as a new entry';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS tax_reversal_entries_no_mutate ON tax_reversal_entries;
CREATE TRIGGER tax_reversal_entries_no_mutate
  BEFORE UPDATE OR DELETE ON tax_reversal_entries
  FOR EACH ROW EXECUTE FUNCTION tax_reversal_entries_guard();

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS stripe_tax_transaction_id text;
