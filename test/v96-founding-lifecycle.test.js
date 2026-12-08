// v96 — C-25 founding lifecycle sync (ChatGPT verdict
// REVIEW-VERDICT-V96-2026-12-06). The intake record owns the
// customer-facing application status; the founding_applications row
// owns the cohort decision; the two must never silently contradict.
//
// Covered here:
//  - decide (approve AND reject) syncs the intake status in the same
//    transaction (the v91 mirror, re-proven under the v96 guards);
//  - decide against an intake already CLOSED → 409 application_closed,
//    nothing written (no decision, no seat, no audit row);
//  - closing a founding intake while its cohort decision is still
//    pending → 409 founding_decision_pending, on BOTH desk write paths
//    (the close endpoint and the generic transition endpoint);
//  - a desk status move can never decide a founding application
//    (409 founding_decision_required) — decisions are the decide
//    endpoint's act alone;
//  - every close records reason + actor + timestamp on the record,
//    and the owner reads them back on GET /v1/me/applications;
//  - a close without a reason is rejected at the endpoint AND at the
//    shared transition helper every close path funnels through;
//  - the CLOSED + pending combination cannot be produced through any
//    API path exercised here (final invariant sweep).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { stubClerk } from './helpers/testapp.js';
import { installFakeStripe } from './helpers/fakestripe.js';

stubClerk();
installFakeStripe();
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test';

const { createTestDb } = await import('./helpers/testdb.js');
const { buildTestApp, call, accountIdFor, grantRole } = await import('./helpers/testapp.js');
const { transitionIntake } = await import('../src/lib/intake.js');

let pool;
let app;
let adminId;

before(async () => {
  ({ pool } = await createTestDb());
  app = await buildTestApp(pool);
  await call(app, { method: 'GET', url: '/v1/me', as: 'v96ops' });
  adminId = await accountIdFor(pool, 'v96ops');
  await grantRole(pool, adminId, 'admin');
});

after(async () => {
  await app.close();
  await pool.end();
});

async function applyFounding(as) {
  await call(app, { method: 'GET', url: '/v1/me', as });
  const res = await call(app, {
    method: 'POST',
    url: '/v1/founding/apply',
    as,
    payload: { note: 'v96 lifecycle applicant' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return {
    applicationId: res.json().application.id,
    reference: res.json().submission.reference,
  };
}

async function intakeByReference(reference) {
  const { rows } = await pool.query('SELECT * FROM intake_submissions WHERE reference = $1', [reference]);
  return rows[0];
}

async function canonicalById(id) {
  const { rows } = await pool.query('SELECT * FROM founding_applications WHERE id = $1', [id]);
  return rows[0];
}

function decide(applicationId, decision, reason = 'v96 test decision') {
  return call(app, {
    method: 'POST',
    url: '/v1/admin/founding/decide',
    as: 'v96ops',
    payload: { applicationId, decision, reason },
  });
}

function deskClose(id, payload) {
  return call(app, { method: 'POST', url: `/v1/admin/intake/${id}/close`, as: 'v96ops', payload });
}

function deskTransition(id, to, payload = {}) {
  return call(app, {
    method: 'POST',
    url: `/v1/admin/intake/${id}/transition`,
    as: 'v96ops',
    payload: { to, reason: 'v96 test transition', ...payload },
  });
}

test('decide approve syncs the intake status to APPROVED in the same act', async () => {
  const { applicationId, reference } = await applyFounding('v96approve');
  const res = await decide(applicationId, 'approved', 'Portfolio verified');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await intakeByReference(reference)).status, 'APPROVED');
  assert.equal((await canonicalById(applicationId)).status, 'approved');
});

test('decide reject syncs the intake status to DECLINED in the same act', async () => {
  const { applicationId, reference } = await applyFounding('v96reject');
  const res = await decide(applicationId, 'rejected', 'Not this cohort');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await intakeByReference(reference)).status, 'DECLINED');
  assert.equal((await canonicalById(applicationId)).status, 'rejected');
});

test('decide against an already-CLOSED intake fails 409 and writes nothing', async () => {
  const { applicationId, reference } = await applyFounding('v96poisoned');
  // Simulate the pre-v96 poisoned state directly (this is the shape of
  // the live audit record PAIRED-DWND85UWBG: intake CLOSED while the
  // cohort decision is still pending). No API path may CREATE this
  // state after v96 — the fixture writes it by hand precisely so the
  // decide-side guard can be proven against it.
  await pool.query("UPDATE intake_submissions SET status = 'CLOSED' WHERE reference = $1", [reference]);

  const res = await decide(applicationId, 'approved', 'Decide after the fact');
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().error.code, 'application_closed');

  // Nothing was written: canonical still pending, no seat claimed, no
  // decision in the audit log, intake untouched.
  assert.equal((await canonicalById(applicationId)).status, 'pending');
  const applicantId = await accountIdFor(pool, 'v96poisoned');
  const { rows: seats } = await pool.query('SELECT * FROM founding_seats WHERE account_id = $1', [applicantId]);
  assert.equal(seats.length, 0);
  const { rows: audit } = await pool.query(
    "SELECT * FROM audit_log WHERE action = 'founding.decide' AND target = $1",
    [`founding_application:${applicationId}`],
  );
  assert.equal(audit.length, 0);
  assert.equal((await intakeByReference(reference)).status, 'CLOSED');

  // Repair the hand-written fixture so the closing invariant sweep
  // measures only API-produced state.
  await pool.query("UPDATE intake_submissions SET status = 'RECEIVED' WHERE reference = $1", [reference]);
});

test('closing a founding intake with a pending decision is rejected on both desk paths', async () => {
  const { applicationId, reference } = await applyFounding('v96closepending');
  const intake = await intakeByReference(reference);

  const viaClose = await deskClose(intake.id, { reason: 'Bookkeeping tidy-up' });
  assert.equal(viaClose.statusCode, 409, viaClose.body);
  assert.equal(viaClose.json().error.code, 'founding_decision_pending');

  const viaTransition = await deskTransition(intake.id, 'CLOSED');
  assert.equal(viaTransition.statusCode, 409, viaTransition.body);
  assert.equal(viaTransition.json().error.code, 'founding_decision_pending');

  // Both rejections left the records exactly as they were.
  assert.equal((await intakeByReference(reference)).status, 'RECEIVED');
  assert.equal((await canonicalById(applicationId)).status, 'pending');
});

test('a desk status move cannot decide a founding application', async () => {
  const { applicationId, reference } = await applyFounding('v96deskdecide');
  const intake = await intakeByReference(reference);

  for (const to of ['APPROVED', 'DECLINED']) {
    const res = await deskTransition(intake.id, to);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().error.code, 'founding_decision_required');
  }
  assert.equal((await intakeByReference(reference)).status, 'RECEIVED');

  // And the real decision path still works afterwards.
  const ok = await decide(applicationId, 'approved', 'Decided at the proper door');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await intakeByReference(reference)).status, 'APPROVED');
});

test('close after a decision records reason, actor and timestamp — visible to the owner', async () => {
  const { applicationId, reference } = await applyFounding('v96closerecord');
  const decided = await decide(applicationId, 'rejected', 'Not this cohort');
  assert.equal(decided.statusCode, 200, decided.body);
  const intake = await intakeByReference(reference);

  const closed = await deskClose(intake.id, { reason: 'Application withdrawn from the cohort file' });
  assert.equal(closed.statusCode, 200, closed.body);
  assert.equal(closed.json().submission.status, 'CLOSED');
  assert.equal(closed.json().submission.closeReason, 'Application withdrawn from the cohort file');
  assert.equal(closed.json().submission.closedBy, adminId);
  assert.ok(closed.json().submission.closedAt, 'desk view carries closedAt');

  const row = await intakeByReference(reference);
  assert.equal(row.status, 'CLOSED');
  assert.equal(row.close_reason, 'Application withdrawn from the cohort file');
  assert.equal(row.closed_by, adminId);
  assert.ok(row.closed_at, 'closed_at recorded on the record');

  // The owner's own view (GET /v1/me/applications) exposes the closure
  // record — the verdict's "expose the closure reason where
  // appropriate" — and the canonical decision still stands beside it.
  const mine = await call(app, { method: 'GET', url: '/v1/me/applications', as: 'v96closerecord' });
  const view = mine.json().applications.find((a) => a.type === 'founding');
  assert.equal(view.status, 'CLOSED');
  assert.equal(view.closeReason, 'Application withdrawn from the cohort file');
  assert.equal(view.closedBy, adminId);
  assert.ok(view.closedAt, 'owner view carries closedAt');
  assert.equal(view.canonicalStatus, 'rejected');
});

test('an approved founding application can be closed after its decision', async () => {
  const { applicationId, reference } = await applyFounding('v96approveclose');
  assert.equal((await decide(applicationId, 'approved', 'Seat granted')).statusCode, 200);
  const intake = await intakeByReference(reference);
  const closed = await deskClose(intake.id, { reason: 'Founder withdrew after approval' });
  assert.equal(closed.statusCode, 200, closed.body);
  const row = await intakeByReference(reference);
  assert.equal(row.status, 'CLOSED');
  assert.equal(row.closed_by, adminId);
  // The decision itself is history and stands.
  assert.equal((await canonicalById(applicationId)).status, 'approved');
});

test('close without a reason is rejected — endpoint and shared helper alike', async () => {
  const { reference } = await applyFounding('v96noreason');
  const intake = await intakeByReference(reference);

  // Endpoint: the Desk close is reason-gated.
  const noReason = await deskClose(intake.id, {});
  assert.equal(noReason.statusCode, 400, noReason.body);
  assert.equal(noReason.json().error.code, 'reason_required');

  // Helper: every close path funnels through transitionIntake, and it
  // refuses a CLOSED move that carries no closure reason.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assert.rejects(
      transitionIntake(client, {
        id: intake.id,
        to: 'CLOSED',
        actorType: 'ops',
        actorAccountId: adminId,
        note: 'closing without a recorded reason',
      }),
      (err) => err.code === 'closure_reason_required' && err.statusCode === 400,
    );
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  assert.equal((await intakeByReference(reference)).status, 'RECEIVED');
});

test('a plain application close still works and carries the closure record', async () => {
  const submitted = await call(app, {
    method: 'POST',
    url: '/v1/applications/artists',
    as: 'v96plainartist',
    payload: {
      name: 'Plain Artist',
      category: 'Painting',
      idempotencyKey: 'v96-plain-artist-1',
    },
  });
  assert.equal(submitted.statusCode, 201, submitted.body);
  const intake = await intakeByReference(submitted.json().submission.reference);
  const closed = await deskClose(intake.id, { reason: 'Duplicate of a later submission' });
  assert.equal(closed.statusCode, 200, closed.body);
  const row = await intakeByReference(submitted.json().submission.reference);
  assert.equal(row.status, 'CLOSED');
  assert.equal(row.close_reason, 'Duplicate of a later submission');
  assert.equal(row.closed_by, adminId);
  assert.ok(row.closed_at);
});

test('invariant: no founding record sits at intake CLOSED with a pending decision', async () => {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n
       FROM intake_submissions s
       JOIN founding_applications f ON f.id = s.canonical_id
      WHERE s.type = 'founding' AND s.status = 'CLOSED' AND f.status = 'pending'`,
  );
  assert.equal(rows[0].n, 0);
});
