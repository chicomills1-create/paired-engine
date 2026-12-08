-- 0013 (v96, C-25): the intake record carries its own closure record.
--
-- ChatGPT verdict of record: REVIEW-VERDICT-V96-2026-12-06 — "CLOSED
-- requires a recorded reason and actor; the account application detail
-- should expose the closure reason where appropriate."
--
-- Migration 0009 gave intake_submissions a close_reason column, and the
-- acting party has always been recoverable from the append-only
-- intake_events trail — but the record itself carried no closed_by /
-- closed_at, so a customer-facing read (GET /v1/me/applications) could
-- not state who closed an application, or when, without joining the
-- event trail. This migration adds the two missing columns, mirroring
-- the canonical briefs closure record of migration 0010.
--
-- closed_by is the acting ACCOUNT (the ops admin for a Desk close, the
-- owner for a brief cancel) — unlike briefs.closed_by, which is a
-- 'desk'/'buyer' label, the intake layer already records actors as
-- account ids on intake_events.actor_account_id, and this column
-- follows that convention.
--
-- Additive and nullable: rows closed before this migration keep NULL
-- closed_by / closed_at (their actor and time remain on the event
-- trail); every close written after it records all three fields in the
-- same transaction as the status change (src/lib/intake.js,
-- transitionIntake).
ALTER TABLE intake_submissions ADD COLUMN IF NOT EXISTS closed_by UUID
  REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE intake_submissions ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
