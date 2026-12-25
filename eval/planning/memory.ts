import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLocalPlanner, runPlanningAgent } from '../../src/planning-agent.ts';
import { openPlanningMemory } from '../../src/planning-memory.ts';
import { loadNextBooking, loadPlanningCase } from '../../src/planning-scenarios.ts';
import { createPlanningSession } from '../../src/planning-session.ts';
import { resolveSideChat } from '../../src/planning-side-chat.ts';
import { simulatePlan } from '../../src/planning-simulator.ts';

export async function gradeMemory(live: boolean) {
  const folder = mkdtempSync(join(tmpdir(), 'flood-planner-memory-'));
  const database = join(folder, 'memory.sqlite');
  const first = loadPlanningCase('09-replan-after-cancellation');
  const next = loadNextBooking();
  const { state, prompt } = next.turns[0];
  const booking = state.production.session;
  const study = 'RQ-HEALING-STASH';
  const freshCheck = 'QA-RC3-PAD-CHECKPOINT-FOLLOWUP';
  let memory = openPlanningMemory(database);

  try {
    assert(!runLocalPlanner(state).best?.coveredIds.includes(study));
    const earlier = createPlanningSession(first.turns, undefined, memory);
    const preview = await earlier.compare({ question: 'What if one player cancels?', local: true, forcePlan: false });
    assert(preview.comparison?.whatIf);
    assert.throws(() => earlier.approve(preview.comparison!.revision), /current ready recommendation/);
    const initial = await earlier.compare({ question: '', local: true, forcePlan: true });
    assert(initial.comparison?.result.best);
    assert(initial.comparison.result.best.coveredIds.includes(study));
    assert.deepEqual(memory.history(booking), []);
    const originalRevision = initial.comparison.revision;
    earlier.approve(originalRevision);

    const { comparison } = await earlier.compare({ question: 'One player canceled. Recompare the plans.', local: true, forcePlan: false });
    assert(comparison?.result.best && !comparison.result.best.coveredIds.includes(study));
    assert.deepEqual(memory.history(booking).map(({ revision }) => revision), [originalRevision]);
    assert.deepEqual(memory.carryover(booking), []);

    const revision = comparison.revision;
    const approvedAt = earlier.approve(revision).draft?.approvedAt;
    assert(approvedAt);
    assert.equal(earlier.approve(revision).draft?.approvedAt, approvedAt);
    assert.equal(earlier.reset().history.length, 2);
    memory.close();
    memory = openPlanningMemory(database);

    const planner = createPlanningSession(next.turns, live ? runPlanningAgent : async (current, question) => ({
      kind: 'answer', model: 'Local evidence check', trace: [], ...resolveSideChat(current, question, { kind: 'playtest-history' }),
    }), memory);
    const { history, sources } = planner.overview();
    assert.deepEqual(history.map(({ revision }) => revision), [originalRevision, revision]);
    const saved = history.at(-1)!;
    assert.equal(saved.approvedAt, approvedAt);
    assert.equal(saved.bookingId, first.turns[0].state.production.session.id);
    assert.equal(saved.result.best?.plan.buildId, 'canal-rc.2');
    assert.deepEqual(sources.carryover.map(({ requestId }) => requestId), [study]);
    assert.deepEqual(memory.carryover({ ...booking, carryoverRequestIds: [] }), []);
    assert.deepEqual(memory.carryover({ ...booking, gameId: 'another-game' }), []);

    const question = 'What did we leave open last Friday, and why?';
    const { result: answer } = await planner.compare({ question, local: false, forcePlan: false });
    assert(answer.kind === 'answer');
    assert.equal(answer.status, 'verified');
    assert.match(answer.note, /healing study.*3 eligible players remained.*required 4/);
    assert.deepEqual(answer.evidence.map(({ id }) => id), ['PLAN-' + revision]);
    const withCarryover = { ...state, production: { ...state.production, carryover: sources.carryover } };
    const recovered = resolveSideChat(withCarryover, 'What did we defer last Friday?', { kind: 'general', text: 'Unverified answer' });
    assert.equal(recovered.note, answer.note);
    console.log('PASS ' + (live ? 'live' : 'local') + ' memory · only approvals enter history and the next booking cites the latest approved deferral after reopening');

    const planningQuestion = live ? 'Inspect the prior approved healing study deferral and the current build’s QA readiness for that study. Then draft this Friday’s playtest plan and compare options.' : prompt;
    const { comparison: drafted } = await planner.compare({ question: planningQuestion, local: !live, forcePlan: true });
    assert(drafted?.result.best, drafted?.result.note);
    const best = drafted.result.best;
    assert(best.coveredIds.includes(study), drafted.result.note);
    assert.equal(best.plan.buildId, 'canal-rc.3');
    assert(best.groups.flatMap(({ participantIds }) => participantIds).every((id) => booking.participantIds.includes(id)));
    assert.equal(best.coverage.find(({ requestId }) => requestId === study)?.planned, 4);
    assert(best.qa.some(({ evidenceId, status }) => evidenceId === freshCheck && status === 'ready'));
    assert(drafted.result.evidenceIds.includes('PLAN-' + revision));
    assert.equal(drafted.approvedAt, null);
    if (live) {
      const { trace } = drafted.result;
      const firstSimulation = trace.findIndex((line) => line.startsWith('simulate_plan ·'));
      assert(firstSimulation >= 2, trace.join('\n'));
      assert(trace.slice(0, firstSimulation).some((line) => line.startsWith('inspect_playtest_evidence · playtest-history') && line.includes('PLAN-' + revision)),
        trace.join('\n'));
      assert(trace.slice(0, firstSimulation).some((line) => line.startsWith('inspect_playtest_evidence · qa-readiness') && line.includes(freshCheck)),
        trace.join('\n'));
      assert(trace.includes('finish_comparison'), trace.join('\n'));
      assert.notEqual(drafted.result.model, 'Local planner');
      console.log('PASS live tool sequence · inspect the saved deferral and fresh QA before simulating');
    }

    const noFreshQa = structuredClone(withCarryover);
    noFreshQa.qa.results = noFreshQa.qa.results.filter(({ id }) => id !== freshCheck);
    const rechecked = simulatePlan(noFreshQa, best.plan);
    assert.equal(rechecked.status, 'conditional');
    assert(!rechecked.coveredIds.includes(study));
    assert(rechecked.qa.some(({ checkId, status }) => checkId === 'CHK-CHECKPOINT' && status === 'pending'));
    const approvedNext = planner.approve(drafted.revision).draft?.approvedAt;
    assert(approvedNext);
    assert.deepEqual(memory.carryover({ ...booking, id: 'later', startsAt: '2027-01-01T17:00:00+07:00' }), []);
    console.log('PASS ' + (live ? 'live' : 'local') + ' memory · the recovered study needs new participants and QA, and a later approval resolves it');
  } finally {
    memory.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
