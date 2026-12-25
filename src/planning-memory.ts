import { DatabaseSync } from 'node:sqlite';
import type { comparePlans } from './planning-comparison.ts';
import type { PlanningState, StudyCarryover } from './planning-types.ts';

type Comparison = ReturnType<typeof comparePlans>;
type Booking = PlanningState['production']['session'];
export type ApprovedPlan = {
  revision: number;
  result: Comparison;
  approvedAt: string;
  whatIf: false;
  bookingId: string;
  startsAt: string;
};

function dispositions(state: PlanningState, plan: ApprovedPlan) {
  const best = plan.result.best!;
  const { session, participants, researchRequests } = state.production;
  const followup = session.parallelFollowup;
  return best.coverage.map((entry) => {
    const gap = plan.result.readinessGaps.find(({ requestId }) => requestId === entry.requestId);
    let reason = entry.planned + ' players were scheduled toward a target of ' + entry.minimum + '.';
    if (gap) {
      const requirements = [
        ...(gap.disabledFlag ? ['enable ' + gap.disabledFlag] : []),
        ...gap.checks.map(({ checkId, requiredMethod }) => 'get a ' + requiredMethod + ' pass for ' + checkId),
      ];
      reason = 'QA prerequisites were open on the booked profile: ' + requirements.join(' and ') + '.';
    } else if (!entry.covered && followup?.requestIds.includes(entry.requestId)) {
      const study = researchRequests.find(({ id }) => id === entry.requestId);
      const assignedElsewhere = new Set(best.groups.filter((group) =>
        group.requestIds.some((id) => id !== entry.requestId && followup.requestIds.includes(id))).flatMap(({ participantIds }) => participantIds));
      const available = Math.min(followup.seatLimitPerGroup, participants.filter(({ id, tags }) =>
        session.participantIds.includes(id) && !assignedElsewhere.has(id) && study && tags.includes(study.eligiblePlayerTag)).length);
      if (available < entry.minimum) reason = available + ' eligible players remained for this follow-up, and it required ' + entry.minimum + '.';
    }
    return { requestId: entry.requestId, title: entry.title, covered: entry.covered, reason };
  });
}

type Record = { plan: ApprovedPlan; studies: ReturnType<typeof dispositions> };

export function openPlanningMemory(filename: string) {
  const db = new DatabaseSync(filename);
  db.exec(
    'PRAGMA busy_timeout = 5000;' +
    'CREATE TABLE IF NOT EXISTS plan_revisions (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);' +
    'INSERT OR IGNORE INTO plan_revisions (id, revision) VALUES (1, 0);' +
    'CREATE TABLE IF NOT EXISTS approved_plans (' +
    ' revision INTEGER PRIMARY KEY, game_id TEXT NOT NULL, booking_id TEXT NOT NULL, starts_ms INTEGER NOT NULL, record TEXT NOT NULL' +
    ');' +
    'CREATE INDEX IF NOT EXISTS approved_plans_game_booking ON approved_plans (game_id, starts_ms, revision);',
  );
  const allocate = db.prepare('UPDATE plan_revisions SET revision = revision + 1 WHERE id = 1 RETURNING revision');
  const insert = db.prepare('INSERT INTO approved_plans VALUES (?, ?, ?, ?, ?) ON CONFLICT (revision) DO NOTHING');
  const byRevision = db.prepare('SELECT record FROM approved_plans WHERE revision = ?');
  const byGame = db.prepare('SELECT record FROM approved_plans WHERE game_id = ? AND starts_ms <= ? ORDER BY starts_ms DESC, revision DESC');

  function records(booking: Booking) {
    return byGame.all(booking.gameId, Date.parse(booking.startsAt)).map(({ record }) => JSON.parse(String(record)) as Record);
  }

  function saveApproval(state: PlanningState, revision: number, result: Comparison, approvedAt: string) {
    const { session } = state.production;
    const best = result.best;
    if (!best || best.status !== 'ready') throw new Error('Only a ready recommendation can be saved as an approval.');
    const plan: ApprovedPlan = {
      revision, approvedAt, whatIf: false, bookingId: session.id, startsAt: session.startsAt,
      result: { ...result, alternatives: [best], trace: [] },
    };
    const record: Record = { plan, studies: dispositions(state, plan) };
    const write = insert.run(revision, session.gameId, session.id, Date.parse(session.startsAt), JSON.stringify(record));
    if (write.changes) return approvedAt;
    const existing = JSON.parse(String(byRevision.get(revision)?.record)) as Record;
    if (existing.plan.bookingId !== session.id || JSON.stringify(existing.plan.result.best?.plan) !== JSON.stringify(best.plan)) {
      throw new Error('The saved approval belongs to a different plan.');
    }
    return existing.plan.approvedAt;
  }

  function carryover(booking: Booking): StudyCarryover[] {
    const seenBookings = new Set<string>();
    const seenStudies = new Set<string>();
    const carryovers: StudyCarryover[] = [];
    for (const { plan, studies } of records(booking)) {
      if (Date.parse(plan.startsAt) >= Date.parse(booking.startsAt) || seenBookings.has(plan.bookingId)) continue;
      seenBookings.add(plan.bookingId);
      for (const study of studies) {
        if (seenStudies.has(study.requestId)) continue;
        seenStudies.add(study.requestId);
        if (study.covered || !booking.carryoverRequestIds?.includes(study.requestId)) continue;
        const { buildId, configurationId } = plan.result.best!.plan;
        carryovers.push({ requestId: study.requestId, title: study.title, reason: study.reason,
          revision: plan.revision, bookingId: plan.bookingId, startsAt: plan.startsAt, buildId, configurationId });
      }
    }
    return carryovers;
  }

  return {
    allocateRevision: () => Number(allocate.get()?.revision),
    saveApproval,
    carryover,
    history: (booking: Booking) => records(booking).map(({ plan }) => plan).reverse(),
    close: () => db.close(),
  };
}

export type PlanningMemory = ReturnType<typeof openPlanningMemory>;
