-- 0011_shipping_addresses.sql — PAIRED engine proof case 7 (ChatGPT
-- verdict 2026-11-28, content/REVIEW-VERDICT-CASES-7-12-2026-11-28.md,
-- Q7-1…Q7-5): the shipping address Stripe Checkout collects on physical
-- orders is persisted, order-scoped, and fulfillment is gated on it.
--
-- Storage home (verdict Q7-1): a SEPARATE order-scoped record, not
-- columns on orders and not columns on fulfillments — one authoritative
-- destination per order (UNIQUE order_id), FK to the canonical order,
-- never duplicated into any customer profile / address book (Q7-3).
-- This supersedes the build spec's fulfillments-columns sketch; the
-- verdict governs.
--
-- Order-level companions:
--   shipping_captured_at      — the indicator the verdict requires: the
--                               order record itself says whether its
--                               shipping details have been captured.
--   fulfillment_data_state    — the explicit exception state (verdict
--                               Q7-2): 'fulfillment_data_required' when a
--                               completed checkout that should carry an
--                               address yielded none usable. PAID ≠
--                               READY TO FULFILL: the ship/start gates
--                               read this + shipping_captured_at.
--   fulfillment_authorized_at — the FULFILLMENT_AUTHORIZED milestone
--                               (verdict Q7-4): until an admin sets it,
--                               the artist seat sees destination region
--                               only, never street / unit / phone.
--
-- Forward-only (verdict Q7-5): no backfill. Orders settled before this
-- migration keep NULLs; membership checkouts are never touched (they
-- are not engine orders at all). Money law holds: no amounts here.

CREATE TABLE IF NOT EXISTS order_shipping_addresses (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id       uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  recipient_name text,
  address_line_1 text,
  address_line_2 text,
  city           text,
  state          text,
  postal_code    text,
  country        text,
  phone          text,
  source         text NOT NULL DEFAULT 'stripe_checkout',
  captured_at    timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS shipping_captured_at timestamptz;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS fulfillment_data_state text NOT NULL DEFAULT 'ok'
  CHECK (fulfillment_data_state IN ('ok', 'fulfillment_data_required'));

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS fulfillment_authorized_at timestamptz;
