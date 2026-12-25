import { describeTrack, rankSimulations, simulatePlan } from './planning-simulator.ts';
import type { Candidate, PlanningState } from './planning-types.ts';

type Track = Candidate['groups'][number];
type Steps = Track['steps'];
const load = (routeId: string): Steps => [{ routeId, entry: 'load' }];

function routeSequences(state: PlanningState): Steps[] {
  const { sharedOpeningRouteId } = state.production.session;
  const routes = state.routes.routes;
  if (!sharedOpeningRouteId) return routes.map(({ id }) => load(id));
  const lastSegment = routes.find(({ id }) => id === sharedOpeningRouteId)?.segmentIds.at(-1);
  const location = state.routes.segments.find(({ id }) => id === lastSegment)?.end;
  return [
    load(sharedOpeningRouteId),
    ...routes.filter(({ id }) => id !== sharedOpeningRouteId).map((route): Steps => [
      ...load(sharedOpeningRouteId),
      { routeId: route.id, entry: location && route.mayContinueFromLocation === location ? 'continue' : 'load' },
    ]),
  ];
}

export function availablePlanningTracks(state: PlanningState) {
  return routeSequences(state).flatMap((steps) => {
    const { issues, requests } = describeTrack(state, steps);
    return issues.length || !requests.length ? [] : [{ steps, requests }];
  });
}

export function buildLocalPortfolio(state: PlanningState) {
  const { session, participants } = state.production;
  const preference = session.parallelFollowup?.preferredRequestIdIfShortOnPlayers;
  const results: ReturnType<typeof simulatePlan>[] = [];
  const availableTracks = availablePlanningTracks(state);
  let sequence = 0;
  for (const buildId of session.allowedBuildIds) {
    const fallback = buildId === session.candidateBuildId ? undefined : state.qa.fallbackApprovals.find(
      (entry) => entry.buildId === buildId && entry.configurationId === session.configurationId);
    const tracks = availableTracks.flatMap(({ steps, requests }) => {
      const allowed = requests.filter(({ id }) => !fallback || fallback.requestIds.includes(id));
      // Keep the full set and individual questions so a conditional feature can be deferred.
      return [allowed, ...allowed.map((request) => [request])].filter((requests) => requests.length).map((requests) => ({
        steps, requests, eligible: session.participantIds.filter((id) =>
          requests.every((request) => participants.find((player) => player.id === id)?.tags.includes(request.eligiblePlayerTag))),
      }));
    });
    function trackGroup(track: typeof tracks[number], exclude: string[]): Track {
      const bound = track.steps.length > 1 ? session.parallelFollowup?.seatLimitPerGroup : undefined;
      return { steps: track.steps, participantIds: track.eligible.filter((id) => !exclude.includes(id)).slice(0, bound),
        requestIds: track.requests.map(({ id }) => id) };
    }
    function add(groups: Track[]) {
      if (groups.some(({ participantIds }) => !participantIds.length)) return;
      results.push(simulatePlan(state, { id: 'local-' + (++sequence), buildId, configurationId: session.configurationId, groups }));
    }
    for (const first of tracks) {
      const one = trackGroup(first, []);
      add([one]);
      for (const second of tracks) {
        if (first === second) continue;
        const secondMin = Math.max(...second.requests.map(({ minimumPlannedExposure, variants }) =>
          variants?.[0].minimumPlannedExposure ?? minimumPlannedExposure));
        const firstMin = Math.max(...first.requests.map(({ minimumPlannedExposure, variants }) =>
          variants?.[0].minimumPlannedExposure ?? minimumPlannedExposure));
        const firstBound = Math.max(firstMin, one.participantIds.length - secondMin);
        const limited = one.participantIds.length === session.participantIds.length &&
          (!preference || !session.parallelFollowup) ? { ...one, participantIds: one.participantIds.slice(0, firstBound) } : one;
        const two = trackGroup(second, limited.participantIds);
        if (!two.participantIds.length) continue;
        const remaining = session.participantIds.filter((id) => ![...limited.participantIds, ...two.participantIds].includes(id));
        const opening = session.sharedOpeningRouteId && tracks.find((track) =>
          track.steps.length === 1 && track.steps[0].routeId === session.sharedOpeningRouteId && remaining.every((id) => track.eligible.includes(id)));
        add(remaining.length && opening ? [limited, two, { ...trackGroup(opening, []), participantIds: remaining }] : [limited, two]);
      }
    }
  }
  const deduped = new Map<string, typeof results[number]>();
  for (const result of rankSimulations(results)) {
    const key = JSON.stringify([result.plan.buildId, result.status, result.coveredIds,
      result.coverage.map(({ planned, potential }) => [planned, potential]), result.issues]);
    if (!deduped.has(key)) deduped.set(key, result);
  }
  return [...deduped.values()];
}
