import { arr, lit, obj, str, union } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';

const id = str({ minLength: 1 });
export const candidateSchema = obj({
  id,
  buildId: id,
  configurationId: id,
  groups: arr(obj({
    participantIds: arr(id, { minItems: 1 }),
    steps: arr(obj({ routeId: id, entry: union([lit('load'), lit('continue')]) }), { minItems: 1 }),
    requestIds: arr(id, { minItems: 1 }),
  }), { minItems: 1 }),
});
export type Candidate = Static<typeof candidateSchema>;

type Id = { id: string };
type Path = { requiredSegmentsInOrder: string[] };
type Request = Id & Path & {
  title: string;
  shortTitle?: string;
  priority: 'must' | 'high' | 'optional';
  eligiblePlayerTag: string;
  minimumPlannedExposure: number;
  firstExposureGroup?: string;
  firstExposureSegmentId?: string;
  startCheckpointId?: string;
  requireContinuousPlay?: boolean;
  requiredFlag?: string;
  readinessTerms?: string[];
  requiredCheckIds?: string[];
  variants?: Array<Id & { minimumPlannedExposure: number }>;
  relevantTicketIds: string[];
  aspectId: string;
  coreArcIds: string[];
  observe: string;
  neutralDebriefPrompt: string;
  debriefSourceId?: string;
};
type Profile = { inventoryV2: boolean; upgradeV2: boolean; beaconVariants: string[] };
type Result = Id & {
  buildId: string; configurationId: string; checkId: string; method: string;
  result: 'pass' | 'fail'; observedAt: string; estimatedFixMinutes?: number; note?: string;
};
export type StudyCarryover = {
  requestId: string; title: string; reason: string;
  revision: number; bookingId: string; startsAt: string; buildId: string; configurationId: string;
};

export type PlanningState = {
  engineering: {
    source: string;
    configurations: Array<Id & { name: string }>;
    epics: Array<Id & { title: string }>;
    builds: Array<Id & { packagedAt: string; includedTicketIds: string[]; profiles: Record<string, Profile> }>;
    tickets: Array<Id & { epicId: string; title: string; status: string; affectedSegmentIds: string[]; note?: string }>;
  };
  qa: {
    checks: Array<Id & { name: string; minutes: number; requiredMethod: string; instructions: string; passCriterion: string }>;
    results: Result[];
    fallbackApprovals: Array<Id & {
      buildId: string; configurationId: string; approvedAt: string; validForSessionId: string;
      approvedRouteIds: string[]; requestIds: string[]; evidenceIds: string[];
    }>;
  };
  production: {
    participants: Array<Id & { tags: string[] }>;
    researchRequests: Request[];
    carryover?: StudyCarryover[];
    teamChat?: {
      channel: string;
      messages: Array<Id & {
        author: string; role: string; sentAt: string; text: string;
        moderatorQuestion?: { requestId: string; prompt: string };
      }>;
    };
    weeklyObligations: Array<Id & ({ kind: 'internal-qa'; checkId: string } | { kind: 'player-observation'; requestId: string })>;
    priorPlan?: Id & {
      approvalStatus: 'approved'; buildId: string; configurationId: string;
      groups: Array<{ routeId: string; participantIds: string[]; requestIds: string[] }>;
    };
    session: Id & {
      gameId: string;
      configurationId: string; candidateBuildId: string; allowedBuildIds: string[];
      planningAsOf: string; verificationCutoffAt: string; startsAt: string;
      durationMinutes: number; setupMinutes: number; debriefMinutes: number; bufferMinutes: number;
      participantIds: string[]; researchRequestIds: string[]; activeWeeklyObligationIds: string[];
      canceledParticipantIds?: string[];
      carryoverRequestIds?: string[];
      sharedOpeningRouteId?: string;
      sharedOpeningRequestIds?: string[];
      parallelFollowup?: { windowMinutes: number; seatLimitPerGroup: number; requestIds: string[]; preferredRequestIdIfShortOnPlayers: string };
    };
  };
  routes: {
    segments: Array<Id & { name: string; start: string; end: string; playMinutes: { typical: number; upper: number }; requiredCheckIds: string[] }>;
    checkpoints: Array<Id & { location: string; loadMinutes: number; requiredCheckIds?: string[] }>;
    routes: Array<Id & { checkpointId: string; segmentIds: string[]; mayContinueFromLocation?: string; beaconVariant?: string }>;
    coreArcs: Array<Id & Path & { minimumPlannedExposure: number }>;
  };
};
