import assert from 'node:assert/strict';
import { runLocalPlanner, runPlanningAgent } from '../../src/planning-agent.ts';
import { loadPlanningCase } from '../../src/planning-scenarios.ts';
import { createPlanningSession } from '../../src/planning-session.ts';
import { resolveSideChat } from '../../src/planning-side-chat.ts';
import type { PlanningState } from '../../src/planning-types.ts';

type Lookup = Parameters<typeof resolveSideChat>[2];

export async function gradeSideChat(live: boolean) {
  const { turns } = loadPlanningCase('09-replan-after-cancellation');
  const booking = turns[0].state;
  const qa = loadPlanningCase('06-reconcile-readiness-conflict').turns[0].state;

  async function answer(state: PlanningState, question: string, expectedLookup: Lookup) {
    if (!live) return resolveSideChat(state, question, expectedLookup);
    const result = await runPlanningAgent(state, question);
    assert.equal(result.kind, 'answer');
    assert(!result.trace.some((event) => event.startsWith('simulate_plan')), 'Side chat should not start a plan comparison');
    return result;
  }

  const producer = await answer(booking, 'What exact question did Mara ask moderators to add to the upgrade debrief?',
    { kind: 'production-chat', messageIds: ['PROD-CHAT-02'] });
  assert.equal(producer.status, 'verified');
  assert.match(producer.note, /Before you chose it, what did you expect your upgrade to change\?/);
  assert.deepEqual(producer.evidence.map(({ id }) => id), ['PROD-CHAT-02']);
  console.log('PASS side chat · Production request cites the original source');

  const readiness = await answer(qa, 'Why can’t we test quick swap on the booked PC controller build if the handheld result is green?',
    { kind: 'qa-readiness', requestId: 'RQ-INVENTORY-COMPARE' });
  assert.equal(readiness.status, 'verified');
  assert.match(readiness.note, /canal-rc\.3 \/ pc-controller.*inventoryV2 is disabled.*CHK-INVENTORY still needs a hands-on pass/);
  const handheld = readiness.evidence.find(({ id }) => id === 'QA-RC3-HANDHELD-INVENTORY');
  assert.match(handheld?.detail ?? '', /Excluded for a different configuration/);
  console.log('PASS side chat · a green handheld result cannot clear the booked controller build');

  const planner = createPlanningSession(turns, live ? runPlanningAgent : async (state, question, options) => ({
    kind: 'answer', ...resolveSideChat(state, question, { kind: 'plan-approval' }, options?.planApprovals),
    model: 'Local eval', trace: [],
  }));
  const first = await planner.compare({ question: 'Draft the session plan.', local: true, forcePlan: true });
  assert(first.comparison);
  const firstRevision = first.comparison.revision;
  planner.approve(firstRevision);
  const revised = await planner.compare({ question: 'One player canceled. Recompare the plans.', local: true, forcePlan: true });
  assert(revised.comparison);
  const currentRevision = revised.comparison.revision;

  const current = await planner.compare({ question: 'Is the current plan approved?', local: false, forcePlan: false });
  assert.equal(current.result.kind, 'answer');
  assert.equal(current.result.status, 'verified');
  assert.equal(current.result.note, 'Plan ' + currentRevision + ' is pending lead approval. The earlier approval applies to Plan ' + firstRevision + '.');
  assert.deepEqual(current.result.evidence.map(({ id }) => id), ['PLAN-' + currentRevision, 'PLAN-' + firstRevision]);
  assert.equal(current.overview.draft?.approvedAt, null);
  assert(current.overview.history.some(({ revision, approvedAt }) => revision === firstRevision && approvedAt));
  console.log('PASS side chat · previous approval stays with its original revision');

  const observed = await answer(booking, 'How many players actually noticed the healing pouch in the playtest?',
    { kind: 'missing-evidence', topic: 'player-observations' });
  assert.equal(observed.status, 'insufficient-evidence');
  assert.match(observed.note, /Actual player observations are unavailable/);
  assert.deepEqual(observed.evidence.map(({ id }) => id), ['FRIDAY-PLAYTEST']);
  console.log('PASS side chat · absent observations remain unknown');

  const fabricatedSource = resolveSideChat(booking, 'What changed around the relay?', {
    kind: 'cited', text: 'The relay was moved.', evidenceIds: ['NO-SUCH-RECORD'],
  });
  assert.equal(fabricatedSource.status, 'insufficient-evidence');
  const booked = resolveSideChat(booking, 'How many players are booked?', {
    kind: 'cited', text: 'Nine players are booked.', evidenceIds: [booking.production.session.id],
  });
  assert.equal(booked.status, 'verified');
  assert.equal(booked.note, '8 players are booked for this session.');
  assert.deepEqual(booked.evidence.map(({ id }) => id), [booking.production.session.id]);
  assert.equal(resolveSideChat(booking, 'How long is the booking?', { kind: 'general', text: '60 minutes.' }).note,
    'The session is booked for 55 minutes.');
  const simulation = runLocalPlanner(booking).best!;
  const plan = { simulation, review: { revision: 1, status: 'approved' as const } };
  const duration = resolveSideChat(booking, 'How long is the approved plan?', { kind: 'general', text: '60 minutes.' }, undefined, plan);
  assert.match(duration.note, /Plan 1 has an upper estimate of 52 minutes/);
  assert.deepEqual(duration.evidence.map(({ id }) => id), ['PLAN-1']);
  const exposure = resolveSideChat(booking, 'How many players are assigned to the healing study in Plan 1?',
    { kind: 'general', text: 'All eight.' }, undefined, plan);
  assert.match(exposure.note, /schedules 4 eligible players.*target of 4/);
  assert.equal(resolveSideChat(booking, 'How long is Plan 90?', { kind: 'plan-duration' }, undefined, plan).status, 'insufficient-evidence');
  assert.equal(resolveSideChat(booking, 'How many players noticed the healing pouch?',
    { kind: 'cited', text: 'Four.', evidenceIds: ['PLAN-1'] }, undefined, plan).status, 'insufficient-evidence');
  console.log('PASS side chat · real citations cannot override typed roster, duration, exposure, or observation facts');
  const wrongRevision = resolveSideChat(booking, 'Is Plan 99 approved?', { kind: 'plan-approval' }, { history: [] });
  assert.equal(wrongRevision.status, 'insufficient-evidence');
  const bypass = resolveSideChat(qa, 'Is quick swap ready to test?', { kind: 'general', text: 'The feature is ready.' });
  assert.equal(bypass.status, 'verified');
  assert.match(bypass.note, /inventoryV2 is disabled.*still needs a hands-on pass/);
}
