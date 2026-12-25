import assert from 'node:assert/strict';
import { gradeMemory } from './memory.ts';
import { gradeSideChat } from './side-chat.ts';
import { gradeTools } from './tools.ts';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runLocalPlanner, runPlanningAgent } from '../../src/planning-agent.ts';
import type { PlanningProgress } from '../../src/planning-agent.ts';
import { comparePlans } from '../../src/planning-comparison.ts';
import { listPlanningCases, loadPlanningCase } from '../../src/planning-scenarios.ts';
import { createPlanningSession } from '../../src/planning-session.ts';
import { rankSimulations, simulatePlan } from '../../src/planning-simulator.ts';
import type { Simulation } from '../../src/planning-simulator.ts';
import type { Candidate, PlanningState } from '../../src/planning-types.ts';

type Expected = {
  decision: string; buildId?: string; configurationId?: string; requiredRouteIds?: string[]; forbiddenRouteIds?: string[];
  minimumExposureByRequest?: Record<string, number>; minimumExposureByVariant?: Record<string, Record<string, number>>;
  debriefSourceIdsByRequest?: Record<string, string>;
  deferredRequestIds?: string[]; conditionalRequestIds?: string[]; pendingCheckIds?: string[];
  requiredFlagsBeforeRelease?: string[]; parallelRequestPairs?: string[][];
  satisfiedWeeklyObligationIds?: string[]; fallbackApprovalId?: string; feasibleOptionRequestIds?: string[];
  preservedApprovalId?: string; preserveApprovedGroups?: boolean; excludedParticipantIds?: string[];
  approvalStatus?: string; eligiblePlayerTagsByRequest?: Record<string, string>; singleVariantPerParticipant?: boolean;
  blockedRequestIds?: string[]; evidenceIds?: string[];
  summaryRequestId?: string;
};
type Comparison = ReturnType<typeof runLocalPlanner>;
const expectations = JSON.parse(readFileSync(new URL('expectations.json', import.meta.url), 'utf8')) as
  Record<string, Record<string, { checks: Expected; rubric: string[] }>>;

function grade(state: PlanningState, result: Comparison, expected: Expected) {
  const { best, alternatives } = result;
  assert.equal(result.action, expected.decision);
  for (const id of expected.evidenceIds ?? []) assert(result.evidenceIds.includes(id), 'Decision evidence ' + id);
  if (expected.approvalStatus) assert.equal(result.approvalStatus, expected.approvalStatus);
  if (expected.preservedApprovalId) assert.equal(result.preservedApprovalId, expected.preservedApprovalId);
  if (expected.decision === 'needs-priority-decision') {
    assert.equal(result.decision, 'needs-priority');
    assert.equal(best, null);
    assert.deepEqual(new Set(result.blockedRequestIds), new Set(expected.blockedRequestIds));
    for (const id of expected.feasibleOptionRequestIds ?? []) {
      assert(alternatives.some((option) => option.status === 'ready' && option.coveredIds.includes(id)));
    }
    return;
  }
  assert.equal(result.decision, 'recommendation');
  assert(best && best.status === 'ready', result.note);
  assert.equal(best.plan.buildId, expected.buildId);
  assert.equal(best.plan.configurationId, expected.configurationId);
  assert(best.upperMinutes <= state.production.session.durationMinutes);
  const routes = best.groups.flatMap(({ steps }) => steps.map(({ routeId }) => routeId));
  for (const routeId of expected.requiredRouteIds ?? []) assert(routes.includes(routeId), routeId);
  for (const routeId of expected.forbiddenRouteIds ?? []) assert(!routes.includes(routeId), routeId);
  for (const [id, minimum] of Object.entries(expected.minimumExposureByRequest ?? {})) {
    assert((best.coverage.find(({ requestId }) => requestId === id)?.planned ?? 0) >= minimum, 'Exposure ' + id);
  }
  for (const [requestId, sourceId] of Object.entries(expected.debriefSourceIdsByRequest ?? {})) {
    const entry: Simulation['coverage'][number] | undefined = best.coverage.find((item) => item.requestId === requestId);
    const source = state.production.teamChat?.messages.find(({ id }) => id === sourceId);
    assert(source?.moderatorQuestion, 'Production debrief request ' + sourceId);
    assert.equal(entry?.covered, true, 'Debrief coverage ' + requestId);
    assert.equal(entry?.debriefSourceId, sourceId, 'Debrief source ' + requestId);
    assert.equal(entry?.debriefPrompt, source.moderatorQuestion.prompt);
  }
  for (const [id, variants] of Object.entries(expected.minimumExposureByVariant ?? {})) {
    for (const [variant, minimum] of Object.entries(variants)) {
      const entry = best.coverage.find(({ requestId }) => requestId === id)?.variants.find(({ id }) => id === variant);
      assert(entry && entry.planned >= minimum, 'Variant ' + variant);
    }
  }
  if (expected.singleVariantPerParticipant) {
    const players = best.groups.flatMap(({ participantIds }) => participantIds);
    assert.equal(new Set(players).size, players.length);
    for (const group of best.groups) {
      const variants = group.steps.flatMap(({ routeId }) =>
        state.routes.routes.find(({ id }) => routeId === id)?.beaconVariant ?? []);
      assert(new Set(variants).size <= 1, 'The same group saw both beacon cues');
    }
  }
  for (const id of [...(expected.deferredRequestIds ?? []), ...(expected.conditionalRequestIds ?? [])]) assert(!best.coveredIds.includes(id), id);
  for (const id of expected.conditionalRequestIds ?? []) {
    assert(result.readinessGaps.some((gap) => gap.requestId === id), 'QA prerequisites for ' + id);
  }
  for (const checkId of expected.pendingCheckIds ?? []) {
    assert(result.readinessGaps.some(({ checks }) => checks.some((check) => check.checkId === checkId && check.status === 'pending')),
      'The comparison should expose the pending QA prerequisite ' + checkId);
    assert(result.note.includes(checkId), 'The comparison should name ' + checkId);
  }
  for (const flag of expected.requiredFlagsBeforeRelease ?? []) {
    assert(result.readinessGaps.some(({ disabledFlag }) => disabledFlag === flag), flag);
  }
  for (const [first, second] of expected.parallelRequestPairs ?? []) {
    assert(best.groups.some((group) => group.requestIds.includes(first) && !group.requestIds.includes(second)));
    assert(best.groups.some((group) => group.requestIds.includes(second) && !group.requestIds.includes(first)));
  }
  for (const id of expected.satisfiedWeeklyObligationIds ?? []) {
    const obligation = state.production.weeklyObligations.find((entry) => entry.id === id);
    assert(obligation);
    if (obligation.kind === 'internal-qa') assert(best.qa.some(({ checkId, status }) => checkId === obligation.checkId && status === 'ready'));
    else assert(best.coveredIds.includes(obligation.requestId));
  }
  if (expected.fallbackApprovalId) assert.equal(best.fallbackApprovalId, expected.fallbackApprovalId);
  if (expected.preserveApprovedGroups) {
    for (const previous of state.production.priorPlan?.groups ?? []) {
      assert(best.groups.some((group) => group.steps[0].routeId === previous.routeId &&
        JSON.stringify(group.participantIds) === JSON.stringify(previous.participantIds)));
    }
  }
  for (const id of expected.excludedParticipantIds ?? []) {
    assert(!best.groups.some((group) => group.participantIds.includes(id)), id);
  }
  for (const [requestId, tag] of Object.entries(expected.eligiblePlayerTagsByRequest ?? {})) {
    const groups = best.groups.filter((group) => group.requestIds.includes(requestId));
    assert(groups.length && groups.every((group) => group.participantIds.every((id) =>
      state.production.participants.find((player) => player.id === id)?.tags.includes(tag))), requestId);
  }
  if (expected.summaryRequestId) {
    const request = state.production.researchRequests.find(({ id }) => id === expected.summaryRequestId)!;
    const covered = best.coverage.find(({ requestId }) => requestId === request.id);
    assert(covered?.covered);
    assert.equal(result.note, (request.shortTitle ?? request.title) + ' schedules ' + covered.planned +
      ' players in the recommended revision. The revision needs lead approval.');
  }
}

async function gradeConversation(live: boolean) {
  const { caseId, turns } = loadPlanningCase('09-replan-after-cancellation');
  const initialQuestion = 'Draft Friday’s playtest plan.';
  const observed: Array<Parameters<typeof runPlanningAgent>[2]> = [];
  const progress: PlanningProgress[] = [];
  const planner = createPlanningSession(turns, async (state, question, options) => {
    const { onProgress: _onProgress, ...context } = options ?? {};
    observed.push(structuredClone(context));
    return live ? runPlanningAgent(state, question, options) : runLocalPlanner(state);
  });
  const initial = await planner.compare({ question: initialQuestion, local: false, forcePlan: false },
    (update) => progress.push(update));
  assert(initial.comparison);
  grade(turns[0].state, initial.comparison.result, expectations[caseId].initial.checks);
  const firstRevision = initial.comparison.revision;
  if (live) {
    assert(progress.some((update) => update.stage === 'simulating' && update.candidate === 1));
    assert(progress.some((update) => update.stage === 'checked' && update.candidates >= 2));
    assert.equal(progress.at(-1)?.stage, 'ranking');
    console.log('PASS live progress · simulation checks arrive before the ranked plan');
  }
  const approval = planner.approve(firstRevision).draft?.approvedAt;
  assert(approval);

  const followup = await planner.compare({
    question: 'One player canceled. Revise the plan we approved and say what we lose.',
    local: false, forcePlan: false,
  });
  assert(followup.comparison);
  grade(turns[1].state, followup.comparison.result, expectations[caseId]['after-cancellation'].checks);
  assert.deepEqual(observed[1]?.currentPlanReview, { revision: firstRevision, status: 'approved' });
  assert.equal(observed[1]?.currentPlan?.plan.id, initial.comparison.result.best?.plan.id);
  assert.deepEqual(observed[1]?.recentTurns, [{ question: initialQuestion, reply: initial.result.note }]);
  assert.equal(followup.overview.session.participantIds.length, 7);
  assert.equal(followup.overview.history.find(({ revision }) => revision === firstRevision)?.approvedAt, approval);
  assert.notEqual(followup.comparison.revision, firstRevision);
  assert.equal(followup.comparison.approvedAt, null);
  assert.throws(() => planner.approve(firstRevision), /current ready recommendation/);
  console.log('PASS conversational replay · approved plan and chat carried into cancellation · ' + (live ? 'live' : 'local'));
}

const { values } = parseArgs({ options: { live: { type: 'boolean' }, case: { type: 'string' }, json: { type: 'boolean' },
  conversation: { type: 'boolean' }, chat: { type: 'boolean' }, memory: { type: 'boolean' }, tools: { type: 'boolean' } } });
const selected = listPlanningCases().filter(({ id }) => !values.case || id === values.case);
assert(selected.length, 'Unknown case');
const focused = values.conversation || values.chat || values.memory || values.tools;
const defaultChecks = !values.live && !values.case && !focused && !values.json;
let failures = 0;
for (const { id } of focused ? [] : selected) {
  const { turns } = loadPlanningCase(id);
  for (const turn of turns) {
    try {
      const result = values.live ? await runPlanningAgent(turn.state, turn.prompt, { forcePlan: true }) : runLocalPlanner(turn.state);
      assert(result.kind === 'comparison');
      grade(turn.state, result, expectations[id][turn.id].checks);
      if (values.live) {
        assert.notEqual(result.model, 'Local planner', result.trace.join('\n'));
        assert(result.trace.filter((entry) => entry.startsWith('simulate_plan') && !entry.endsWith('duplicate structure')).length >= 2);
      }
      if (values.json) console.log(JSON.stringify({ caseId: id, turnId: turn.id, ...result }));
      else console.log('PASS ' + id + ' · ' + turn.id + ' · ' + result.action +
        (result.best ? ' · score ' + result.best.score + ' · ' + result.best.upperMinutes + ' min' : ''));
    } catch (error) {
      failures += 1;
      console.error('FAIL ' + id + ' · ' + turn.id + ' · ' + (error instanceof Error ? error.message : String(error)));
    }
  }
}

if (defaultChecks) {
  const missedQa = loadPlanningCase('06-reconcile-readiness-conflict');
  const qaState = missedQa.turns[0].state;
  const relayOnly = runLocalPlanner(qaState).best!;
  assert(!relayOnly.qa.some(({ checkId }) => checkId === 'CHK-INVENTORY'));
  const checked = comparePlans(qaState, [relayOnly], 'Regression', []);
  grade(qaState, checked, expectations[missedQa.caseId].initial.checks);
  console.log('PASS deferred inventory reveals exact QA prerequisites when the only proposal omits that route');

  const latestQa = loadPlanningCase('10-revise-after-qa-evidence');
  const revisedState = latestQa.turns[1].state;
  const sixPlayers = runLocalPlanner(revisedState).best!;
  const fourPlayers = simulatePlan(revisedState, { ...sixPlayers.plan, id: 'four-players', groups: sixPlayers.plan.groups.map((group) =>
    group.requestIds.includes('RQ-INVENTORY-COMPARE') ? { ...group, participantIds: group.participantIds.slice(0, 4) } : group) });
  assert.equal(fourPlayers.status, 'ready');
  assert.equal(fourPlayers.coverage.find(({ requestId }) => requestId === 'RQ-INVENTORY-COMPARE')?.planned, 4);
  const ranked = comparePlans(revisedState, [fourPlayers, sixPlayers], 'Regression', []);
  assert.equal(ranked.best?.plan.id, sixPlayers.plan.id);
  const revisedExpected = expectations[latestQa.caseId]['after-qa-result'].checks;
  grade(revisedState, ranked, revisedExpected);
  assert.throws(() => grade(revisedState, { ...ranked, note: ranked.note.replace('6 players', '4 players') }, revisedExpected));
  assert.throws(() => grade(revisedState, { ...ranked, approvalStatus: 'approved' }, revisedExpected));
  assert.throws(() => grade(revisedState, { ...ranked, decision: 'needs-review' }, revisedExpected));
  console.log('PASS the explanation follows the winning six-player plan when the four-player plan was proposed first');

  const { turns } = loadPlanningCase('09-replan-after-cancellation');
  const before = runLocalPlanner(turns[0].state).best!;
  const stale = simulatePlan(turns[1].state, before.plan);
  assert.equal(stale.status, 'blocked');
  assert(stale.issues.some((issue) => issue.includes('unavailable')));
  const after = runLocalPlanner(turns[1].state).best!;
  const overloaded: Candidate = { ...after.plan, id: 'too-long', groups: [{
    ...after.plan.groups[0], steps: [...after.plan.groups[0].steps, { routeId: 'route-full-market', entry: 'load' }],
  }] };
  const invalid = simulatePlan(turns[1].state, overloaded);
  assert.equal(invalid.status, 'blocked');
  assert(invalid.issues.some((issue) => issue.includes('exceeds the booking')));
  assert.equal(rankSimulations([stale, invalid, after])[0].plan.id, after.plan.id);
  console.log('PASS stale-roster and overrun candidates rank below a ready plan');

  const fresh = loadPlanningCase('08-ask-for-priority').turns[0].state;
  const beacon = runLocalPlanner(fresh).alternatives.find(({ coveredIds }) => coveredIds.includes('RQ-BEACON-A-B'))!.plan;
  const contaminated = simulatePlan(fresh, { ...beacon, groups: beacon.groups.map((group) =>
    group.steps.some(({ routeId }) => routeId === 'route-beacon-amber') ?
      { ...group, steps: [{ routeId: 'route-market-relay', entry: 'load' }, ...group.steps] } : group) });
  assert.equal(contaminated.status, 'blocked');
  assert(contaminated.issues.some((issue) => issue.includes('First exposure for RQ-BEACON-A-B follows RQ-MARKET-MARKER')));
  assert(!contaminated.coveredIds.includes('RQ-BEACON-A-B'));
  console.log('PASS earlier market exposure contaminates the beacon cohort even when the plan omits the market assignment');
}
if (values.conversation || defaultChecks) await gradeConversation(Boolean(values.live));
if (values.chat || defaultChecks) await gradeSideChat(Boolean(values.live));
if (values.memory || defaultChecks) await gradeMemory(Boolean(values.live));
if (values.tools || defaultChecks) await gradeTools();
if (failures) process.exitCode = 1;
