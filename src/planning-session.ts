import { runLocalPlanner, runPlanningAgent } from './planning-agent.ts';
import type { PlanningProgress } from './planning-agent.ts';
import { activeRequests, simulatePlan } from './planning-simulator.ts';
import type { PlanningMemory } from './planning-memory.ts';
import type { PlanReview } from './planning-side-chat.ts';
import type { PlanningState } from './planning-types.ts';

type StoredComparison = {
  revision: number;
  result: ReturnType<typeof runLocalPlanner>;
  approvedAt: string | null;
  whatIf: boolean;
  bookingId: string;
  startsAt: string;
};
type Command = {
  question: string;
  local: boolean;
  forcePlan: boolean;
  quote?: string;
  revision?: number;
  optionId?: string;
};

export function createPlanningSession(turns: Array<{ state: PlanningState; prompt: string }>, askAgent = runPlanningAgent, memory?: PlanningMemory) {
  let turnIndex = 0;
  let running = false;
  let nextRevision = 0;
  let draft: StoredComparison | undefined;
  let preview: StoredComparison | undefined;
  const booking = turns[0].state.production.session;
  let history: StoredComparison[] = memory?.history(booking) ?? [];
  let conversation: Array<{ question: string; reply: string }> = [];

  function stateForTurn(index: number) {
    const { state } = turns[index];
    if (!memory || !state.production.session.carryoverRequestIds?.length) return state;
    const carryover = memory.carryover(state.production.session);
    return { ...state, production: { ...state.production, carryover } };
  }

  function overview() {
    const state = stateForTurn(turnIndex);
    const session = state.production.session;
    const { requests, productionChat } = activeRequests(state);
    return {
      session,
      configuration: state.engineering.configurations.find(({ id }) => id === session.configurationId)?.name ?? session.configurationId,
      requests,
      sources: { engineering: state.engineering, qa: state.qa, participants: state.production.participants, productionChat,
        carryover: state.production.carryover ?? [] },
      sourceRevision: turnIndex,
      routes: state.routes.routes.map((route) => ({
        id: route.id, names: route.segmentIds.map((id) => state.routes.segments.find((segment) => segment.id === id)?.name ?? id),
      })),
      rosterChanged: turnIndex > 0, draft, preview, history,
    };
  }

  function idle() {
    if (running) throw new Error('Wait for the current comparison.');
  }

  function rosterIntent(question: string) {
    const text = question.toLowerCase().replace(/[’‘]/g, "'").trim();
    const hypothetical = /^(?:what (?:if|would happen if)|if|suppose|imagine) +/.exec(text);
    const statement = text.slice(hypothetical?.[0].length ?? 0).replace(/^(?:quick update|update|actually|heads up)[,:]\s*/, '');
    const cancellation = /^(?:(?:one (?:of (?:the |our )?)?|an? |the eighth )(?:players?|participants?|testers?)|p-n08)\s+(?:(?:has |just )*(?:cancell?ed|dropped out|withdrew))\b/;
    const reducedRoster = /^(?:we (?:only have|now have|have only)|we (?:are|'re) down to|we're down to|there are(?: only)?) (?:7|seven)(?: (?:confirmed )?(?:players|participants|testers))?\b/;
    if (hypothetical && (cancellation.test(statement.replace(/\bcancels\b/g, 'canceled')) || reducedRoster.test(statement))) return 'preview';
    const firstClause = statement.split(/[.!?]/, 1)[0];
    if (statement[firstClause.length] === '?') return null;
    return cancellation.test(statement) || reducedRoster.test(statement) ? 'confirmed' : null;
  }

  function findPlan(revision?: number) {
    return [draft, preview, ...history].find((item) => item?.revision === revision);
  }

  function review(plan?: StoredComparison, optionId = plan?.result.best?.plan.id): PlanReview | undefined {
    if (!plan || !optionId) return;
    const status = plan.whatIf ? 'preview' :
      plan.approvedAt && plan.result.best?.plan.id === optionId ? 'approved' : 'pending-review';
    return { revision: plan.revision, status };
  }

  function currentApproved(revision: number) {
    if (!draft || draft.revision !== revision || draft.result.best?.status !== 'ready') {
      throw new Error('Open the current ready recommendation.');
    }
    return draft;
  }

  function reset() {
    idle();
    turnIndex = 0;
    draft = preview = undefined;
    history = memory?.history(booking) ?? [];
    conversation = [];
    return overview();
  }

  async function compare(command: Command, onProgress?: (progress: PlanningProgress) => void) {
    idle();
    const roster = turns.length > 1 ? rosterIntent(command.question) : null;
    const reference = findPlan(command.revision);
    const focusedPlan = reference ?? draft ?? history.findLast((plan) => plan.bookingId === booking.id);
    const option = reference?.result.alternatives.find(({ plan }) => plan.id === command.optionId);
    const currentPlan = option ?? focusedPlan?.result.best;
    const currentPlanReview = currentPlan ? review(focusedPlan, currentPlan.plan.id) : undefined;
    const rosterChanged = roster === 'confirmed' && turnIndex === 0;
    if (rosterChanged) {
      turnIndex = 1;
      if (draft) history.push(draft);
      draft = preview = undefined;
    }
    const whatIf = roster === 'preview';
    const index = whatIf || rosterChanged ? 1 : turnIndex;
    const state = stateForTurn(index);
    const { prompt } = turns[index];
    const question = command.question.trim() || prompt;

    running = true;
    try {
      if (command.local) onProgress?.({ stage: 'local' });
      const result = command.local ? runLocalPlanner(state) : await askAgent(state, question, {
        forcePlan: command.forcePlan || Boolean(roster),
        recentTurns: conversation,
        currentPlan, currentPlanReview,
        planApprovals: { current: review(draft), referenced: review(reference, option?.plan.id),
          history: history.flatMap((plan) => review(plan) ?? []) },
        quotedExcerpt: command.quote,
        bookingMode: whatIf ? 'preview' : 'current',
        onProgress,
      });
      conversation.push({ question, reply: result.note });
      conversation = conversation.slice(-5);
      let comparison: StoredComparison | undefined;
      if (result.kind === 'comparison') {
        comparison = { revision: memory?.allocateRevision() ?? ++nextRevision, result, approvedAt: null, whatIf,
          bookingId: booking.id, startsAt: booking.startsAt };
        if (whatIf) preview = comparison;
        else {
          if (draft) history.push(draft);
          draft = comparison;
        }
      }
      return { result, comparison, overview: overview() };
    } finally {
      running = false;
    }
  }

  function approve(revision: number) {
    idle();
    const plan = currentApproved(revision);
    if (!plan.approvedAt) {
      const state = stateForTurn(turnIndex);
      if (simulatePlan(state, plan.result.best!.plan).status !== 'ready') throw new Error('The booking inputs changed. Recompare plans before approving.');
      const timestamp = new Date().toISOString();
      plan.approvedAt = memory ? memory.saveApproval(state, revision, plan.result, timestamp) : timestamp;
    }
    return overview();
  }

  function approvedHandoff(revision: number) {
    idle();
    const approved = currentApproved(revision);
    if (!approved.approvedAt || !approved.result.best) throw new Error('Approve this plan before copying the handoff.');
    return approved.result.best;
  }

  return { overview, reset, compare, approve, approvedHandoff, assertIdle: idle };
}
