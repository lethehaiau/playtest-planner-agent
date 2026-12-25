import { activeRequests, assessQaCheck, rankSimulations } from './planning-simulator.ts';
import type { Simulation } from './planning-simulator.ts';
import type { PlanningState } from './planning-types.ts';

const unique = <T>(items: T[]) => [...new Set(items)];

export function comparePlans(state: PlanningState, results: Simulation[], model: string, trace: string[]) {
  const { session, priorPlan } = state.production;
  const ranked = rankSimulations(results);
  const ready = ranked.filter((result) => result.status === 'ready' && result.coveredIds.length > 0);
  const { requests } = activeRequests(state);
  const [left, right] = requests;
  const freshPlayers = state.production.participants.filter(({ id, tags }) => session.participantIds.includes(id) &&
    (tags.includes(left?.eligiblePlayerTag) || tags.includes(right?.eligiblePlayerTag))).length;
  const combinedMinimum = (left?.minimumPlannedExposure ?? 0) + (right?.minimumPlannedExposure ?? 0);
  const conflict = requests.length === 2 && left.firstExposureGroup && left.firstExposureGroup === right.firstExposureGroup &&
    left.priority === right.priority && combinedMinimum > freshPlayers;
  const alternatives = (conflict ? ready.filter((candidate, index, rows) => rows.findIndex(
    (other) => JSON.stringify(other.coveredIds) === JSON.stringify(candidate.coveredIds)) === index) : ranked).slice(0, 5);
  const decision = conflict ? 'needs-priority' as const : ready.length ? 'recommendation' as const : 'needs-review' as const;
  const best = decision === 'recommendation' ? ready[0] : null;

  const deferred = requests.filter(({ id }) => !best?.coveredIds.includes(id));
  const profile = state.engineering.builds.find(({ id }) => id === session.candidateBuildId)?.profiles[session.configurationId];
  const assessBooked = (checkId: string) => assessQaCheck(state, session.candidateBuildId, session.configurationId, checkId);
  const readinessGaps = deferred.flatMap((request) => {
    const flag = request.requiredFlag;
    const disabledFlag = flag && profile?.[flag as 'inventoryV2' | 'upgradeV2'] !== true ? flag : undefined;
    const checks = (request.requiredCheckIds ?? []).map(assessBooked).filter(({ status }) => status !== 'ready');
    return disabledFlag || checks.length ? [{
      requestId: request.id, label: request.shortTitle ?? request.title, disabledFlag, checks, ticketIds: request.relevantTicketIds,
    }] : [];
  });
  const bookedFailures = best?.fallbackApprovalId
    ? best.qa.map(({ checkId }) => assessBooked(checkId)).filter(({ status }) => status === 'failed') : [];
  const selection = best ? [best] : alternatives;
  const routeById = new Map(state.routes.routes.map((route) => [route.id, route]));
  const reviewedCheckpoints = requests.flatMap((request) => {
    const start = request.startCheckpointId;
    const end = request.requiredSegmentsInOrder.at(-1);
    if (!start || !request.requireContinuousPlay || !end) return [];
    return [start, ...state.routes.routes.filter((route) =>
      route.checkpointId !== start && route.segmentIds.includes(end)).map(({ checkpointId }) => checkpointId)];
  });
  const evidenceIds = unique([
    session.id, session.candidateBuildId, ...requests.map(({ id }) => id),
    ...(state.production.carryover ?? []).map(({ revision }) => 'PLAN-' + revision),
    ...selection.flatMap((candidate) => [
      ...candidate.coveredFeatures,
      ...candidate.coverage.flatMap((entry) => entry.covered && entry.debriefSourceId ? [entry.debriefSourceId] : []),
      ...candidate.groups.flatMap(({ steps }) => steps.flatMap(({ routeId }) => routeById.get(routeId)?.checkpointId ?? [])),
      ...candidate.qa.flatMap(({ evidenceId }) => evidenceId ? [evidenceId] : []),
      ...(candidate.fallbackApprovalId ? [candidate.fallbackApprovalId] : []),
    ]),
    ...readinessGaps.flatMap(({ ticketIds, checks }) => [
      ...ticketIds, ...checks.flatMap((check) => [
        ...(check.evidenceId ? [check.evidenceId] : []), ...check.excludedEvidence.map(({ id }) => id),
      ]),
    ]),
    ...bookedFailures.flatMap(({ evidenceId }) => evidenceId ? [evidenceId] : []),
    ...reviewedCheckpoints,
    ...(priorPlan ? [priorPlan.id] : []),
  ]);

  const matchesPrior = best && priorPlan && priorPlan.buildId === best.plan.buildId && priorPlan.configurationId === best.plan.configurationId &&
    priorPlan.groups.every((approved) => best.groups.some((group) =>
      group.steps.length === 1 && group.steps[0].routeId === approved.routeId &&
      group.participantIds.length === approved.participantIds.length &&
      approved.participantIds.every((id) => group.participantIds.includes(id)) &&
      approved.requestIds.every((id) => group.requestIds.includes(id))));
  const keepPrior = matchesPrior && best.groups.length === priorPlan.groups.length;
  let action = 'needs-review';
  let note = 'Review the simulator diagnostics to clear the blockers or narrow the session.';
  const short = (request: typeof left) => request.shortTitle ?? request.title;
  if (conflict) {
    action = 'needs-priority-decision';
    note = short(left) + ' and ' + short(right) + ' need ' + combinedMinimum + ' first-time exposures for ' + freshPlayers +
      ' eligible players. Which study should come first?';
  } else if (best) {
    const gap = readinessGaps[0];
    action = best.fallbackApprovalId ? 'offer-approved-fallback' : keepPrior ? 'keep-approved-plan' : priorPlan ? 'propose-revision' :
      session.canceledParticipantIds?.length ? 'revise-draft' : gap ? 'draft-plan-with-conditions' : 'draft-plan';
    note = 'This plan covers ' + best.coveredIds.length + ' of ' + requests.length + ' research questions in ' + best.upperMinutes + ' minutes.';
    if (best.fallbackApprovalId) {
      const failed = bookedFailures[0];
      note = 'Use the approved fallback for ' + requests.filter(({ id }) => best.coveredIds.includes(id)).map(short).join(', ') + '.' +
        (failed ? ' The booked build needs ' + failed.minutes + ' minutes for ' + failed.checkId + ', with ' + best.cutoffMinutes + ' minutes before cutoff.' : '');
    } else if (keepPrior) {
      note = 'Keep the approved plan ' + priorPlan.id + '.';
    } else if (priorPlan) {
      const priorRequestIds = priorPlan.groups.flatMap(({ requestIds }) => requestIds);
      const added = requests.find(({ id }) => best.coveredIds.includes(id) && !priorRequestIds.includes(id));
      if (added) {
        const count = best.coverage.find(({ requestId }) => requestId === added.id)!.planned;
        note = short(added) + ' schedules ' + count + ' players in the recommended revision. The revision needs lead approval.';
      }
    }
    if (gap && !best.fallbackApprovalId) {
      const flag = gap.disabledFlag ? 'enable ' + gap.disabledFlag : '';
      const checks = gap.checks.map((check) => 'record a ' + check.requiredMethod + ' pass for ' + check.checkId +
        ' on ' + check.buildId + ' / ' + check.configurationId);
      note += ' Before including ' + gap.label.toLowerCase() + ', ' + [flag, ...checks].filter(Boolean).join(' and ') + '.';
    } else if (deferred.length) {
      note += ' Deferred: ' + deferred.map(short).join(', ') + '.';
    }
    const carried = state.production.carryover?.find(({ requestId }) => best.coveredIds.includes(requestId));
    if (carried) {
      const request = requests.find(({ id }) => id === carried.requestId);
      note += ' This booking picks up the ' + (request?.shortTitle ?? 'deferred study').toLowerCase() +
        ' from approved Plan ' + carried.revision + '.';
    }
  }
  return {
    kind: 'comparison' as const, decision, action, best, alternatives, note, model, trace,
    approvalStatus: best ? keepPrior ? 'approved' as const : 'pending-review' as const : null,
    preservedApprovalId: matchesPrior ? priorPlan.id : undefined,
    blockedRequestIds: conflict ? [left.id, right.id] : [],
    readinessGaps, evidenceIds,
  };
}
