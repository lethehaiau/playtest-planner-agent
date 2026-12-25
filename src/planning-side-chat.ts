import { arr, lit, obj, str, union } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import { activeRequests, assessQaCheck } from './planning-simulator.ts';
import type { Simulation } from './planning-simulator.ts';
import type { PlanningState } from './planning-types.ts';

const id = str({ minLength: 1, maxLength: 150 });
export const evidenceParameters = obj({
  lookup: union([
    obj({ kind: lit('qa-readiness'), requestId: id }),
    obj({ kind: lit('production-chat'), messageIds: arr(id, { minItems: 1, maxItems: 4 }) }),
    obj({ kind: lit('playtest-history') }),
    obj({ kind: lit('plan-approval') }),
    obj({ kind: lit('booking-facts'), field: union([lit('roster'), lit('duration')]) }),
    obj({ kind: lit('plan-duration') }),
    obj({ kind: lit('planned-exposure'), requestId: id }),
    obj({ kind: lit('missing-evidence'), topic: union([lit('player-observations'), lit('other')]) }),
  ]),
});
type EvidenceLookup = Static<typeof evidenceParameters>['lookup'];
type NumericLookup = Extract<EvidenceLookup, { kind: 'booking-facts' | 'plan-duration' | 'planned-exposure' }>;
type Lookup = EvidenceLookup | { kind: 'cited'; text: string; evidenceIds: string[] } | { kind: 'general'; text: string };
export type PlanReview = { revision: number; status: 'approved' | 'pending-review' | 'preview' };
export type PlanApprovals = { current?: PlanReview; referenced?: PlanReview; history: PlanReview[] };
type FocusedPlan = { simulation: Simulation; review: PlanReview };
type EvidenceContext = { question?: string; approvals?: PlanApprovals; plan?: FocusedPlan };

type Evidence = { id: string; label: string; detail?: string };
export type Reply = { note: string; evidence: Evidence[]; status: 'verified' | 'insufficient-evidence' | 'general' | 'cited' };

const planEvidence = ({ revision, status }: PlanReview): Evidence => ({
  id: 'PLAN-' + revision,
  label: 'Plan ' + revision,
  detail: { approved: 'Approved', 'pending-review': 'Pending lead approval', preview: 'What-if preview' }[status],
});

export function sideChatEvidence(state: PlanningState, approvals?: PlanApprovals) {
  const { session } = state.production;
  const { productionChat, requests } = activeRequests(state);
  const asOf = Date.parse(session.planningAsOf);
  const evidence: Evidence[] = [
    { id: session.id, label: 'Playtest booking', detail: session.participantIds.length + ' booked players · ' + session.durationMinutes + ' minutes' },
    ...requests.map(({ id, title }) => ({ id, label: title })),
    ...state.engineering.builds.filter(({ packagedAt }) => Date.parse(packagedAt) <= asOf)
      .map(({ id }) => ({ id, label: 'Build manifest · ' + id })),
    ...state.engineering.tickets.filter(({ id }) => requests.some(({ relevantTicketIds }) => relevantTicketIds.includes(id)))
      .map(({ id, title }) => ({ id, label: title })),
    ...state.qa.checks.map(({ id, name, requiredMethod }) => ({ id, label: name, detail: requiredMethod })),
    ...state.qa.results.filter(({ observedAt }) => Date.parse(observedAt) <= asOf)
      .map((row) => ({
        id: row.id, label: 'QA result · ' + row.result,
        detail: row.buildId + ' / ' + row.configurationId + ' · ' + row.method,
      })),
    ...(productionChat?.messages ?? []).map((message) => ({
      id: message.id, label: message.author + ' · ' + productionChat!.channel, detail: message.text,
    })),
    ...[approvals?.current, approvals?.referenced, ...(approvals?.history ?? [])]
      .flatMap((review) => review ? [planEvidence(review)] : []),
    ...(state.production.carryover ?? []).map((item) => ({
      id: 'PLAN-' + item.revision, label: 'Approved Plan ' + item.revision,
      detail: item.startsAt.slice(0, 10) + ' · ' + item.buildId + ' / ' + item.configurationId,
    })),
  ];
  return new Map(evidence.map((record) => [record.id, record]));
}

function missing(note = 'I couldn’t verify that from the loaded playtest records.', evidence: Evidence[] = []): Reply {
  return { status: 'insufficient-evidence', note, evidence };
}

function fact(note: string, evidence: Evidence[]): Reply {
  return { status: 'verified', note, evidence };
}

function approvalReply(question: string, approvals?: PlanApprovals) {
  const number = planRevision(question);
  const previous = approvals?.history.at(-1);
  const review = number ? [approvals?.current, approvals?.referenced, ...(approvals?.history ?? [])]
    .find((entry) => entry?.revision === Number(number)) :
    /\b(?:current|latest|active|revised)\b/i.test(question) ? approvals?.current :
      /\b(?:previous|prior|earlier|original)\b/i.test(question) ? previous :
        approvals?.referenced ?? approvals?.current;
  if (!review) {
    return missing(number ? 'Plan ' + number + ' is unavailable in this session.' : 'There is no current plan approval to report.');
  }
  const evidence = planEvidence(review);
  const prior = previous?.status === 'approved' && previous.revision !== review.revision ? previous : undefined;
  if (review.status === 'preview') {
    return fact('Plan ' + review.revision + ' is a what-if preview. Approval applies to the booked session.', [evidence]);
  }
  if (review.status === 'pending-review') {
    return fact('Plan ' + review.revision + ' is pending lead approval.' +
      (prior ? ' The earlier approval applies to Plan ' + prior.revision + '.' : ''),
    prior ? [evidence, planEvidence(prior)] : [evidence]);
  }
  return fact('Plan ' + review.revision + ' has lead approval.', [evidence]);
}

function readinessReply(state: PlanningState, requestId: string, evidence: Map<string, Evidence>): Reply {
  const request = activeRequests(state).requests.find(({ id }) => id === requestId);
  if (!request) return missing('That study isn’t in the loaded playtest brief.');
  const { candidateBuildId, configurationId } = state.production.session;
  const profile = state.engineering.builds.find(({ id }) => id === candidateBuildId)?.profiles[configurationId];
  const flag = request.requiredFlag;
  const checks = (request.requiredCheckIds ?? []).map((checkId) => assessQaCheck(state, candidateBuildId, configurationId, checkId));
  if (!flag && !checks.length) {
    return missing('The brief has no study-specific QA prerequisite for ' + (request.shortTitle ?? request.title) + '.', [evidence.get(requestId)!]);
  }
  const status = new Map<string, Evidence>();
  for (const recordId of [requestId, candidateBuildId]) {
    const record = evidence.get(recordId);
    if (record) status.set(record.id, record);
  }
  const details: string[] = [];
  if (flag) details.push(flag + ' is ' + (profile?.[flag as 'inventoryV2' | 'upgradeV2'] === true ? 'enabled' : 'disabled'));
  for (const check of checks) {
    status.set(check.checkId, evidence.get(check.checkId)!);
    details.push(check.checkId + (check.status === 'ready' ? ' has a matching ' + check.requiredMethod + ' pass' :
      check.status === 'failed' ? ' failed on the booked profile' : ' still needs a ' + check.requiredMethod + ' pass'));
    if (check.evidenceId) status.set(check.evidenceId, evidence.get(check.evidenceId)!);
    for (const excluded of check.excludedEvidence) {
      const mismatch = excluded.configurationId !== configurationId ? 'different configuration' : 'different test method';
      const record = evidence.get(excluded.id)!;
      status.set(record.id, { ...record, detail: record.detail + ' · Excluded for a ' + mismatch });
    }
  }
  const excluded = checks.flatMap(({ excludedEvidence }) => excludedEvidence);
  return fact('On ' + candidateBuildId + ' / ' + configurationId + ', ' + details.join('. ') + '.' +
    (excluded.length ? ' The other results use a different configuration or test method.' : ''), [...status.values()]);
}

function asksForObservations(question: string) {
  const results = /\b(?:actual(?:ly)?|observed|findings)\b/i.test(question) &&
    /\b(?:playtests?|players?|participants?|observations?)\b/i.test(question);
  return (results || /\bdid (?:the )?(?:players|participants) (?:notice|find|learn|report|say)\b/i.test(question) ||
    /\bhow many (?:players|participants|testers)\b[^?]*\b(?:noticed|found|learned|reported|said)\b/i.test(question)) &&
    !/\b(?:qa|planned|scheduled|booked|forecast)\b/i.test(question);
}

function readinessSubject(state: PlanningState, question: string) {
  if (!/\b(?:qa|readiness|ready|verified|flag|test(?:ed|ing)?|check|green|clear|pass(?:ed)?)\b/i.test(question)) return;
  const words = question.toLowerCase().replaceAll('-', ' ');
  return activeRequests(state).requests.find((request) =>
    (request.requiredCheckIds?.length || request.requiredFlag) &&
    [request.id, request.shortTitle, ...(request.readinessTerms ?? [])].some((term) =>
      term && words.includes(term.toLowerCase().replaceAll('-', ' '))));
}

function planRevision(question: string) {
  return question.match(/\b(?:plan|revision)\s*#?\s*(\d+)\b/i)?.[1];
}

function mentionedStudy(state: PlanningState, question: string) {
  const words = question.toLowerCase();
  return activeRequests(state).requests.find(({ id, shortTitle }) =>
    [id, shortTitle, shortTitle?.replace(/ study$/i, '')].some((name) => name && words.includes(name.toLowerCase())));
}

function numericLookup(state: PlanningState, question: string, lookup: Lookup): NumericLookup | undefined {
  const count = /\b(?:how many|count|number of|do we have)\b.*\b(?:players?|participants?|testers?)\b/i.test(question) ||
    /^\s*(?:are|were)\b.*\b(?:players?|participants?|testers?)\b.*\b(?:booked|confirmed|registered)\b/i.test(question);
  const time = /\b(?:how long|how many minutes|duration|time estimate)\b/i.test(question);
  const study = mentionedStudy(state, question);
  const exposure = count && (study || /\b(?:exposure|assigned|in the plan)\b/i.test(question)) ||
    Boolean(study && /\b(?:what is|what['’]s|how much)\s+(?:the\s+)?planned exposure\b/i.test(question));
  const planTime = time && /\b(?:plan|revision|draft)\b/i.test(question);

  if (planTime || lookup.kind === 'plan-duration' && !exposure) return { kind: 'plan-duration' };
  if (exposure || lookup.kind === 'planned-exposure') {
    return { kind: 'planned-exposure', requestId: study?.id ?? (lookup.kind === 'planned-exposure' ? lookup.requestId : '') };
  }

  if (count && /\b(?:booked|booking|roster|confirmed|registered)\b/i.test(question) ||
      lookup.kind === 'booking-facts' && lookup.field === 'roster') {
    return { kind: 'booking-facts', field: 'roster' };
  }
  if (time && /\b(?:booking|session|playtest)\b/i.test(question) || lookup.kind === 'booking-facts' && lookup.field === 'duration') {
    return { kind: 'booking-facts', field: 'duration' };
  }
}

function numericReply(state: PlanningState, question: string, lookup: NumericLookup, booking: Evidence, plan?: FocusedPlan): Reply {
  const { session } = state.production;
  if (lookup.kind === 'booking-facts') {
    return lookup.field === 'roster'
      ? fact(session.participantIds.length + ' players are booked for this session.', [booking])
      : fact('The session is booked for ' + session.durationMinutes + ' minutes.', [booking]);
  }
  const revision = planRevision(question);
  if (!plan || revision && Number(revision) !== plan.review.revision) {
    return missing(revision ? 'Open Plan ' + revision + ' to check its planned figures.' : 'Open or draft a plan to check its planned figures.', [booking]);
  }
  const { simulation, review } = plan;
  const source = planEvidence(review);
  if (lookup.kind === 'plan-duration') {
    return fact('Plan ' + review.revision + ' has an upper estimate of ' + simulation.upperMinutes +
      ' minutes, including setup, debrief, and buffer.', [source]);
  }
  const entry = simulation.coverage.find(({ requestId }) => requestId === lookup.requestId);
  if (!entry) return missing('Which research question should I check in Plan ' + review.revision + '?', [source]);
  return fact('Plan ' + review.revision + ' schedules ' + entry.planned + ' eligible players with ready routes toward a target of ' +
    entry.minimum + ' for “' + entry.title + '”', [source]);
}

function historyReply(state: PlanningState, evidence: Map<string, Evidence>): Reply {
  const { session, carryover = [] } = state.production;
  const items = carryover.filter(({ requestId }) => session.carryoverRequestIds?.includes(requestId));
  if (!items.length) return missing('There are no saved deferred studies eligible to carry over into this booking.',
    [evidence.get(state.production.session.id)!]);
  const note = items.map((item) => {
    const label = state.production.researchRequests.find(({ id }) => id === item.requestId)?.shortTitle ?? item.title;
    return 'Approved Plan ' + item.revision + ' deferred the ' + label.toLowerCase() + '. ' + item.reason;
  }).join('\n\n');
  return fact(note, [...new Set(items.map(({ revision }) => 'PLAN-' + revision))].map((id) => evidence.get(id)!));
}

function productionReply(state: PlanningState, ids: string[], evidence: Map<string, Evidence>): Reply {
  const messages = activeRequests(state).productionChat?.messages ?? [];
  const matched = [...new Set(ids)].flatMap((id) => messages.filter((message) => message.id === id));
  if (!matched.length || matched.length !== new Set(ids).size) return missing('That Production message isn’t available in this booking.');
  return fact(matched.map((message) => message.moderatorQuestion
    ? message.author + ' asked moderators to ask “' + message.moderatorQuestion.prompt + '”'
    : message.author + ' wrote “' + message.text + '”').join('\n\n'),
  matched.map((message) => evidence.get(message.id)!));
}

function observationsUnavailable(booking: Evidence): Reply {
  return missing('The loaded records describe planned coverage. Actual player observations are unavailable.', [booking]);
}

export function inspectPlaytestEvidence(state: PlanningState, lookup: EvidenceLookup,
  { question = '', approvals, plan }: EvidenceContext = {}): Reply {
  const evidence = sideChatEvidence(state, approvals);
  const booking = evidence.get(state.production.session.id)!;
  switch (lookup.kind) {
    case 'qa-readiness': return readinessReply(state, lookup.requestId, evidence);
    case 'production-chat': return productionReply(state, lookup.messageIds, evidence);
    case 'playtest-history': return historyReply(state, evidence);
    case 'plan-approval': return approvalReply(question, approvals);
    case 'booking-facts':
    case 'plan-duration':
    case 'planned-exposure': return numericReply(state, question, lookup, booking, plan);
    case 'missing-evidence': return lookup.topic === 'player-observations' ? observationsUnavailable(booking) : missing();
  }
}

export function resolveSideChat(state: PlanningState, question: string, lookup: Lookup, approvals?: PlanApprovals,
  plan?: FocusedPlan, evidence = sideChatEvidence(state, approvals)): Reply {
  const booking = evidence.get(state.production.session.id)!;
  const observational = asksForObservations(question);
  if (observational || (lookup.kind === 'missing-evidence' && lookup.topic === 'player-observations')) {
    return observationsUnavailable(booking);
  }
  if (lookup.kind === 'playtest-history' ||
      /\b(?:last friday|last week|earlier playtest|previous playtest)\b/i.test(question) &&
      /\b(?:defer(?:red)?|carry over|carried over|left open|leave open|carryover)\b/i.test(question)) {
    return historyReply(state, evidence);
  }
  const numeric = numericLookup(state, question, lookup);
  if (numeric) {
    const reply = numericReply(state, question, numeric, booking, plan);
    if (numeric.kind === 'booking-facts' && numeric.field === 'roster' &&
        /\b(?:how long|how many minutes|duration)\b[^?]*\b(?:booking|session|playtest)\b/i.test(question)) {
      const duration = numericReply(state, question, { kind: 'booking-facts', field: 'duration' }, booking);
      return fact(reply.note + '\n\n' + duration.note, [booking]);
    }
    return reply;
  }
  if (lookup.kind === 'plan-approval' || /\b(?:approved|approval status)\b/i.test(question) && /\b(?:plan|revision|draft)\b/i.test(question)) {
    return approvalReply(question, approvals);
  }
  const qaRequest = readinessSubject(state, question);
  if (qaRequest || lookup.kind === 'qa-readiness') {
    return readinessReply(state, qaRequest?.id ?? (lookup.kind === 'qa-readiness' ? lookup.requestId : ''), evidence);
  }
  const chat = activeRequests(state).productionChat;
  const productionQuestion = /\b(?:ask(?:ed)?|request(?:ed|s)?|wrote|said|posted|message)\b/i.test(question) &&
    (/\b(?:producer|production|team chat)\b/i.test(question) ||
      chat?.messages.some(({ author }) => question.toLowerCase().includes(author.toLowerCase())));
  if (lookup.kind === 'production-chat' || productionQuestion) {
    const suggested = lookup.kind === 'production-chat' ? lookup.messageIds :
      lookup.kind === 'cited' ? lookup.evidenceIds.filter((id) => chat?.messages.some((message) => message.id === id)) : [];
    const moderators = chat?.messages.filter(({ moderatorQuestion }) => moderatorQuestion) ?? [];
    if (/\b(?:question|prompt)\b/i.test(question) && /\b(?:debrief|moderators?)\b/i.test(question)) {
      const request = mentionedStudy(state, question);
      if (request) return productionReply(state, request.debriefSourceId ? [request.debriefSourceId] : [], evidence);
      const relevant = moderators.filter(({ id }) => suggested.includes(id));
      return productionReply(state, (relevant.length ? relevant : moderators).map(({ id }) => id), evidence);
    }
    return productionReply(state, suggested, evidence);
  }
  if (lookup.kind === 'cited') {
    const records = [...new Set(lookup.evidenceIds)].map((id) => evidence.get(id));
    if (records.some((record) => !record)) return missing();
    return { status: 'cited', note: lookup.text.trim(), evidence: records.filter((record) => record !== undefined) };
  }
  if (lookup.kind === 'general') return { status: 'general', note: lookup.text.trim(), evidence: [] };
  return missing();
}

export function finalizeSideChat(state: PlanningState, text: string, facts: ReadonlyMap<string, Reply>,
  { question = '', approvals, plan }: EvidenceContext): Reply | { feedback: string } {
  const evidence = sideChatEvidence(state, approvals);
  for (const result of facts.values()) {
    for (const record of result.evidence) evidence.set(record.id, record);
  }

  const referencePattern = /\[\[([^\[\]\r\n]+)\]\]/g;
  const references = [...text.matchAll(referencePattern)].map((match) => match[1].trim());
  if (references.some((reference) => !facts.has(reference) && !evidence.has(reference))) {
    return { feedback: 'Use only source IDs from availableEvidence or references returned by the evidence tool.' };
  }
  const evidenceIds = [...new Set(references.flatMap((reference) =>
    facts.get(reference)?.evidence.map(({ id }) => id) ?? [reference]))];
  const note = text.replace(/([ \t]*)\[\[([^\[\]\r\n]+)\]\]/g, (_match, spacing: string, reference: string) => {
    const result = facts.get(reference.trim());
    return result ? spacing + result.note : '';
  }).trim();
  if (!note) return { feedback: 'Give a user-facing answer or ask a brief clarifying question.' };

  const reply = resolveSideChat(state, question, evidenceIds.length
    ? { kind: 'cited', text: note, evidenceIds } : { kind: 'general', text: note }, approvals, plan, evidence);
  const selectedFacts = references.flatMap((reference) => facts.get(reference) ?? []);
  const resolvedByApp = reply.status === 'verified' || reply.status === 'insufficient-evidence';
  if (selectedFacts.length && !text.replace(referencePattern, '').trim() &&
      (!resolvedByApp || selectedFacts.some((result) => result.note === reply.note))) {
    const records = new Map(selectedFacts.flatMap((result) => result.evidence).map((record) => [record.id, record]));
    if (selectedFacts.every(({ status }) => status === 'verified')) return fact(note, [...records.values()]);
    if (selectedFacts.every(({ status }) => status === 'insufficient-evidence')) return missing(note, [...records.values()]);
    return { status: 'cited', note, evidence: [...records.values()] };
  }
  if (resolvedByApp) return reply;

  if (evidenceIds.includes(state.production.session.id)) {
    const numberWords = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ');
    const rosterClaim = new RegExp('(?:^|[.!?\\n]\\s*)(?:[-*]\\s*)?(?:there are\\s+|we have\\s+)?(\\d+|' + numberWords.join('|') +
      ')\\s+(?:booked\\s+(?:players|participants|testers)|(?:players|participants|testers)\\s+(?:are\\s+)?booked)\\b', 'gi');
    const counts = text.matchAll(rosterClaim);
    for (const [, value] of counts) {
      const count = /^\d+$/.test(value) ? Number(value) : numberWords.indexOf(value.toLowerCase());
      if (count !== state.production.session.participantIds.length) {
        return { feedback: 'Use the booking-facts roster fact reference for the booked player count.' };
      }
    }
  }
  if (!references.length && facts.size && !note.endsWith('?')) {
    return { feedback: 'Use the evidence tool’s fact reference for an exact answer, or cite source IDs for your explanation.' };
  }
  return reply;
}
