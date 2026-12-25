import type { Candidate, PlanningState } from './planning-types.ts';

type Group = Candidate['groups'][number];
type Request = PlanningState['production']['researchRequests'][number];
type Run = { checkpointId: string; segmentIds: string[]; variants: string[] };

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));
const unique = <T>(values: T[]) => [...new Set(values)];
const points = { must: 3, high: 2, optional: 1 };
const round = (value: number) => Math.round(value * 10) / 10;
const has = <T>(haystack: T[], needles: T[]) => needles.every((value) => haystack.includes(value));

function inOrder(path: string[], required: string[]) {
  let next = 0;
  for (const segment of path) {
    if (segment === required[next]) next += 1;
  }
  return next === required.length;
}

export function activeRequests(state: PlanningState) {
  const { session, researchRequests, weeklyObligations, teamChat } = state.production;
  const due = weeklyObligations.filter(({ id }) => session.activeWeeklyObligationIds.includes(id));
  const weeklyIds = due.flatMap((item) => item.kind === 'player-observation' ? [item.requestId] : []);
  const productionChat = teamChat && {
    channel: teamChat.channel,
    messages: teamChat.messages.filter(({ sentAt }) => Date.parse(sentAt) <= Date.parse(session.planningAsOf))
      .sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt)),
  };
  const specified = new Set([...session.researchRequestIds, ...weeklyIds]);
  const carryover = (state.production.carryover ?? []).filter(({ requestId }) => session.carryoverRequestIds?.includes(requestId));
  const carriedIds = new Set(carryover.map(({ requestId }) => requestId));
  const requests = researchRequests.filter(({ id }) => specified.has(id) || carriedIds.has(id))
    .map((request) => {
      const active = specified.has(request.id) ? request : { ...request, priority: 'optional' as const };
      const message = productionChat?.messages.findLast(({ moderatorQuestion }) => moderatorQuestion?.requestId === request.id);
      return message?.moderatorQuestion
        ? { ...active, neutralDebriefPrompt: message.moderatorQuestion.prompt, debriefSourceId: message.id }
        : active;
    });
  return {
    requests,
    productionChat,
    requiredIds: new Set([...weeklyIds, ...researchRequests.filter(({ id, priority }) =>
      priority === 'must' && session.researchRequestIds.includes(id)).map(({ id }) => id)]),
    weeklyChecks: due.flatMap((item) => item.kind === 'internal-qa' ? [item.checkId] : []),
  };
}

function inspectGroup(state: PlanningState, group: Group) {
  const { session } = state.production;
  const routes = byId(state.routes.routes);
  const segments = byId(state.routes.segments);
  const checkpoints = byId(state.routes.checkpoints);
  const issues: string[] = [];
  const requiredChecks = new Set<string>();
  const runs: Run[] = [];
  let typical = 0;
  let upper = 0;
  let openingMinutes = 0;
  let location: string | undefined;
  for (const [index, step] of group.steps.entries()) {
    const route = routes.get(step.routeId);
    if (!route) {
      issues.push('Unknown route ' + step.routeId);
      continue;
    }
    const checkpoint = checkpoints.get(route.checkpointId)!;
    if (step.entry === 'load') {
      runs.push({ checkpointId: checkpoint.id, segmentIds: [], variants: [] });
      typical += checkpoint.loadMinutes;
      upper += checkpoint.loadMinutes;
      for (const checkId of checkpoint.requiredCheckIds ?? []) requiredChecks.add(checkId);
    } else if (!location || route.mayContinueFromLocation !== location) {
      issues.push('Cannot continue into ' + route.id + ' from ' + (location ?? 'the start'));
      continue;
    }
    location = checkpoint.location;
    const run = runs.at(-1)!;
    if (route.beaconVariant) run.variants.push(route.beaconVariant);
    for (const segmentId of route.segmentIds) {
      const segment = segments.get(segmentId)!;
      if (segment.start !== location) issues.push('Route is disconnected at ' + segmentId);
      location = segment.end;
      run.segmentIds.push(segmentId);
      typical += segment.playMinutes.typical;
      upper += segment.playMinutes.upper;
      for (const checkId of segment.requiredCheckIds) requiredChecks.add(checkId);
    }
    if (index === 0) openingMinutes = upper;
  }
  if (session.sharedOpeningRouteId && group.steps[0]?.routeId !== session.sharedOpeningRouteId) {
    issues.push('Group skips the required shared opening');
  }
  const followup = session.parallelFollowup;
  if (followup && (group.steps.length > 1 || group.requestIds.some((id) => followup.requestIds.includes(id)))) {
    if (group.participantIds.length > followup.seatLimitPerGroup || upper - openingMinutes > followup.windowMinutes) {
      issues.push('Follow-up exceeds its seat or time limit');
    }
  }
  return { runs, requiredChecks, issues, typical, upper, saveChanges: Math.max(0, runs.length - 1) };
}

function matchObservation(request: Request, runs: Run[]) {
  const eligibleRuns = request.startCheckpointId ? runs.filter((run) => run.checkpointId === request.startCheckpointId) : runs;
  const continuous = request.requireContinuousPlay || request.startCheckpointId || request.variants;
  const paths = continuous ? eligibleRuns.map((run) => run.segmentIds) : [eligibleRuns.flatMap((run) => run.segmentIds)];
  return paths.find((path) => inOrder(path, request.requiredSegmentsInOrder));
}

export function assessQaCheck(state: PlanningState, buildId: string, configurationId: string, checkId: string) {
  const check = state.qa.checks.find(({ id }) => id === checkId)!;
  const build = state.engineering.builds.find(({ id }) => id === buildId);
  const asOf = Date.parse(state.production.session.planningAsOf);
  const sameBuild = state.qa.results.filter((result) => result.checkId === checkId && result.buildId === buildId &&
    Date.parse(result.observedAt) <= asOf && Date.parse(result.observedAt) >= Date.parse(build?.packagedAt ?? ''));
  const matches = sameBuild.filter((result) => result.configurationId === configurationId && result.method === check.requiredMethod);
  const latest = matches.sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt) ||
    Number(a.result === 'pass') - Number(b.result === 'pass'))[0];
  const status = latest?.result === 'pass' ? 'ready' as const : latest?.result === 'fail' ? 'failed' as const : 'pending' as const;
  return {
    checkId, buildId, configurationId, name: check.name, status, evidenceId: latest?.id,
    requiredMethod: check.requiredMethod,
    excludedEvidence: sameBuild.filter((result) => !matches.includes(result)).map((result) => ({
      id: result.id, method: result.method, configurationId: result.configurationId,
    })),
    minutes: status === 'ready' ? 0 : check.minutes + (latest?.estimatedFixMinutes ?? 0),
    instructions: check.instructions, passCriterion: check.passCriterion,
  };
}

function competingExposure(request: Request, competing: Request[], route: string[]) {
  if (!request.firstExposureGroup || !request.firstExposureSegmentId) return;
  const position = route.indexOf(request.firstExposureSegmentId);
  if (position < 0) return;
  return competing.find((other) => other.id !== request.id && other.firstExposureGroup === request.firstExposureGroup &&
    other.firstExposureSegmentId && route.slice(0, position).includes(other.firstExposureSegmentId));
}

export function simulatePlan(state: PlanningState, plan: Candidate) {
  const { session } = state.production;
  if (session.sharedOpeningRequestIds?.length) {
    const sharedRequestIds = session.sharedOpeningRequestIds;
    plan = { ...plan, groups: plan.groups.map((group) => ({
      ...group, requestIds: unique([...sharedRequestIds, ...group.requestIds]),
    })) };
  }
  const { requests, requiredIds, weeklyChecks } = activeRequests(state);
  const requestById = byId(requests);
  const players = byId(state.production.participants);
  const tickets = byId(state.engineering.tickets);
  const build = state.engineering.builds.find(({ id }) => id === plan.buildId);
  const profile = build?.profiles[plan.configurationId];
  const asOf = Date.parse(session.planningAsOf);
  const cutoffMinutes = Math.max(0, Math.floor((Date.parse(session.verificationCutoffAt) - asOf) / 60_000));
  const fallback = plan.buildId !== session.candidateBuildId;
  const approval = state.qa.fallbackApprovals.find((item) => item.buildId === plan.buildId &&
    item.configurationId === plan.configurationId && item.validForSessionId === session.id && Date.parse(item.approvedAt) <= asOf);
  const issues: string[] = [];
  if (!profile || !session.allowedBuildIds.includes(plan.buildId) ||
      plan.configurationId !== session.configurationId || (build && Date.parse(build.packagedAt) > asOf)) {
    issues.push('Build or configuration is outside this booking');
  }
  if (fallback && !approval) issues.push('Fallback needs a scoped approval');
  const checkedQa = new Map<string, ReturnType<typeof assessQaCheck>>();
  function verify(checkId: string) {
    const previous = checkedQa.get(checkId);
    if (previous) return previous.status === 'ready';
    const check = assessQaCheck(state, plan.buildId, plan.configurationId, checkId);
    checkedQa.set(checkId, check);
    return check.status === 'ready';
  }
  for (const checkId of weeklyChecks) verify(checkId);
  const reserved = new Set<string>();
  const observations: Array<{ requestId: string; members: string[]; ready: boolean; variant?: string; ticketIds: string[] }> = [];
  const arcPlayers = new Map<string, Set<string>>();
  const groupSummaries = plan.groups.map((group, index) => {
    const groupResult = inspectGroup(state, group);
    const groupIssues = groupResult.issues;
    for (const playerId of group.participantIds) {
      if (reserved.has(playerId) || !session.participantIds.includes(playerId)) groupIssues.push('Duplicate or unavailable participant ' + playerId);
      reserved.add(playerId);
    }
    if (approval && !has(approval.approvedRouteIds, group.steps.map(({ routeId }) => routeId))) {
      groupIssues.push('Route outside the fallback approval');
    }
    const routeChecks = [...groupResult.requiredChecks].map(verify);
    const variants = unique(groupResult.runs.flatMap((run) => run.variants));
    if (variants.length > 1 || variants.some((variant) => !profile?.beaconVariants.includes(variant))) {
      groupIssues.push('Beacon variants must be available and isolated per participant');
    }
    const firstExposures = new Set<string>();
    const playedSegments = groupResult.runs.flatMap(({ segmentIds }) => segmentIds);
    const local: typeof observations = [];
    for (const requestId of unique(group.requestIds)) {
      const request = requestById.get(requestId);
      if (!request || (approval && !approval.requestIds.includes(requestId))) {
        groupIssues.push('Request outside this session or approval: ' + requestId);
        continue;
      }
      const path = matchObservation(request, groupResult.runs);
      if (!path || (request.variants && !variants.length)) {
        groupIssues.push('Route does not support ' + requestId);
        continue;
      }
      const eligible = group.participantIds.filter((id) => players.get(id)?.tags.includes(request.eligiblePlayerTag));
      if (eligible.length !== group.participantIds.length) groupIssues.push('Ineligible participant for ' + requestId);
      const domain = request.firstExposureGroup;
      if (domain && firstExposures.has(domain)) groupIssues.push('Competing first exposures in ' + domain);
      if (domain) firstExposures.add(domain);
      const earlier = competingExposure(request, state.production.researchRequests, playedSegments);
      if (earlier) groupIssues.push('First exposure for ' + request.id + ' follows ' + earlier.id);
      const flagReady = !request.requiredFlag || profile?.[request.requiredFlag as 'inventoryV2' | 'upgradeV2'] === true;
      if (!flagReady) groupIssues.push('Feature flag must be enabled: ' + request.requiredFlag);
      const requestChecks = (request.requiredCheckIds ?? []).map(verify);
      local.push({ requestId, members: eligible, ready: routeChecks.every(Boolean) && requestChecks.every(Boolean) && flagReady,
        variant: request.variants ? variants[0] : undefined,
        ticketIds: request.relevantTicketIds.filter((id) => build?.includedTicketIds.includes(id) &&
          tickets.get(id)?.affectedSegmentIds.some((segment) => path.includes(segment))) });
    }
    if (!groupIssues.length) {
      observations.push(...local);
      for (const arc of state.routes.coreArcs) {
        if (routeChecks.every(Boolean) && groupResult.runs.some((run) => inOrder(run.segmentIds, arc.requiredSegmentsInOrder))) {
          arcPlayers.set(arc.id, new Set([...(arcPlayers.get(arc.id) ?? []), ...group.participantIds]));
        }
      }
    }
    issues.push(...unique(groupIssues).map((message) => 'Group ' + (index + 1) + ': ' + message));
    return { participantIds: group.participantIds, steps: group.steps, requestIds: group.requestIds,
      typicalMinutes: groupResult.typical, upperMinutes: groupResult.upper, saveChanges: groupResult.saveChanges };
  });
  const overhead = session.setupMinutes + session.debriefMinutes + session.bufferMinutes;
  const typicalMinutes = overhead + Math.max(0, ...groupSummaries.map((group) => group.typicalMinutes));
  const upperMinutes = overhead + Math.max(0, ...groupSummaries.map((group) => group.upperMinutes));
  if (upperMinutes > session.durationMinutes) issues.push('Plan exceeds the booking at the upper estimate');

  const coverage = requests.map((request) => {
    const relevant = observations.filter(({ requestId }) => requestId === request.id);
    const ready = relevant.filter((observation) => observation.ready);
    const members = (rows: typeof observations) => unique(rows.flatMap(({ members }) => members));
    const planned = members(ready).length;
    const minimum = request.minimumPlannedExposure;
    const variants = (request.variants ?? []).map((variant) => ({ id: variant.id, minimum: variant.minimumPlannedExposure,
      planned: members(ready.filter((row) => row.variant === variant.id)).length,
      potential: members(relevant.filter((row) => row.variant === variant.id)).length }));
    const margin = Math.min(planned - minimum, ...variants.map((variant) => variant.planned - variant.minimum));
    const covered = margin >= 0;
    const potential = members(relevant).length;
    const sufficientAfterQa = potential >= minimum && variants.every((variant) => variant.potential >= variant.minimum);
    if (requiredIds.has(request.id) && !sufficientAfterQa) issues.push('Required research minimum unmet: ' + request.id);
    return { requestId: request.id, title: request.title, planned, potential, minimum, variants, covered,
      noShowMargin: covered ? margin : null, observe: request.observe, debriefPrompt: request.neutralDebriefPrompt,
      debriefSourceId: request.debriefSourceId,
      ticketIds: covered ? unique(ready.flatMap(({ ticketIds }) => ticketIds)) : [] };
  });
  const pendingQa = [...checkedQa.values()].filter(({ status }) => status !== 'ready');
  const qaMinutes = pendingQa.reduce((sum, check) => sum + check.minutes, 0);
  if (pendingQa.some(({ status }) => status === 'failed')) issues.push('A required QA check has a failing result');
  if (qaMinutes > cutoffMinutes) issues.push('Required QA work exceeds the cutoff');
  if (fallback && pendingQa.length) issues.push('Fallback scope is no longer verified');
  const coveredIds = coverage.filter(({ covered }) => covered).map(({ requestId }) => requestId);
  const activeArcIds = unique(requests.flatMap((request) => request.coreArcIds));
  const coreArcs = state.routes.coreArcs.filter(({ id }) => activeArcIds.includes(id)).map((arc) => ({
    id: arc.id, planned: arcPlayers.get(arc.id)?.size ?? 0, minimum: arc.minimumPlannedExposure,
  }));
  const coveredAspects = unique(requests.filter(({ id }) => coveredIds.includes(id)).map(({ aspectId }) => aspectId));
  const coveredFeatures = unique(coverage.flatMap(({ ticketIds }) => ticketIds));
  const weightTotal = requests.reduce((sum, request) => sum + points[request.priority], 0);
  const weighted = (value: (entry: typeof coverage[number]) => number) => coverage.reduce((sum, entry) =>
    sum + points[requestById.get(entry.requestId)!.priority] * value(entry), 0) / Math.max(1, weightTotal);
  const ratio = (hits: number, total: number) => total ? hits / total : 1;
  const transitions = groupSummaries.reduce((sum, group) => sum + group.saveChanges * group.participantIds.length, 0);
  const availableFollowup = session.parallelFollowup;
  if (availableFollowup) {
    for (const group of groupSummaries) {
      if (group.requestIds.filter((id) => availableFollowup.requestIds.includes(id)).length > 1) {
        issues.push('A participant can take only one parallel follow-up');
      }
    }
    for (const requestId of availableFollowup.requestIds) {
      const seats = groupSummaries.filter((group) => group.requestIds.includes(requestId))
        .reduce((sum, group) => sum + group.participantIds.length, 0);
      if (seats > availableFollowup.seatLimitPerGroup) issues.push('Parallel seats exceeded for ' + requestId);
    }
  }
  if (!plan.groups.length || reserved.size === 0) issues.push('Plan has no player assignments');
  if (session.sharedOpeningRequestIds?.length && !session.participantIds.every((id) => reserved.has(id))) {
    issues.push('All booked players must join the shared research opening');
  }
  const scores = {
    questions: round(45 * weighted((entry) => Number(entry.covered))),
    exposure: round(15 * weighted((entry) => entry.noShowMargin === null ? 0 : Math.min(1, (entry.noShowMargin + 1) / 3))),
    coreArcs: round(15 * ratio(coreArcs.filter(({ planned, minimum }) => planned >= minimum).length, coreArcs.length)),
    features: round(10 * ratio(coveredFeatures.length, unique(requests.flatMap(({ relevantTicketIds }) => relevantTicketIds)).length)),
    aspects: round(5 * ratio(coveredAspects.length, unique(requests.map(({ aspectId }) => aspectId)).length)),
    continuity: round(10 * (1 - Math.min(1, transitions / Math.max(1, reserved.size)))),
  };
  const status = issues.length ? 'blocked' as const : pendingQa.length ? 'conditional' as const : 'ready' as const;
  return { plan, status, score: round(Object.values(scores).reduce((sum, score) => sum + score, 0)), scores,
    typicalMinutes, upperMinutes, slackMinutes: session.durationMinutes - upperMinutes, coverage,
    coveredIds, coveredAspects, coveredFeatures, coreArcs, groups: groupSummaries, issues: unique(issues),
    qa: [...checkedQa.values()], qaMinutes, cutoffMinutes, fallbackApprovalId: approval?.id,
    preferredCovered: coveredIds.includes(session.parallelFollowup?.preferredRequestIdIfShortOnPlayers ?? '') };
}

export type Simulation = ReturnType<typeof simulatePlan>;

export function rankSimulations(results: Simulation[]) {
  const byStatus = { ready: 0, conditional: 1, blocked: 2 };
  return [...results].sort((left, right) => byStatus[left.status] - byStatus[right.status] ||
    Number(right.preferredCovered) - Number(left.preferredCovered) || right.score - left.score ||
    right.slackMinutes - left.slackMinutes || left.plan.id.localeCompare(right.plan.id));
}

export function describeTrack(state: PlanningState, steps: Group['steps']) {
  const { runs, issues } = inspectGroup(state, { participantIds: [], steps, requestIds: [] });
  return {
    issues,
    requests: activeRequests(state).requests.filter((request) => matchObservation(request, runs) &&
      (!request.variants || runs.some(({ variants }) => variants.length))),
  };
}
