import assert from 'node:assert/strict';
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { Api, Model, ToolCall } from '@earendil-works/pi-ai';
import { runLocalPlanner, runPlanningLoop } from '../../src/planning-agent.ts';
import { availablePlanningTracks } from '../../src/planning-candidates.ts';
import { loadPlanningCase } from '../../src/planning-scenarios.ts';
import { inspectPlaytestEvidence } from '../../src/planning-side-chat.ts';

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model: Model<Api> = {
  id: 'scripted', name: 'Scripted tool calls', api: 'openai-completions', provider: 'openrouter', baseUrl: '',
  input: ['text'], reasoning: false, contextWindow: 32_000, maxTokens: 4000, cost,
};

type Call = Pick<ToolCall, 'name' | 'arguments'>;
type Turn = Call[] | string;

export async function gradeTools() {
  const { state } = loadPlanningCase('09-replan-after-cancellation').turns[0];
  const healingTrack = availablePlanningTracks(state).find(({ requests }) => requests.some(({ id }) => id === 'RQ-HEALING-STASH'));
  assert.deepEqual(healingTrack?.steps, [
    { routeId: 'route-market-relay', entry: 'load' }, { routeId: 'route-inventory', entry: 'load' },
  ]);
  const { best, alternatives } = runLocalPlanner(state);
  assert(best && alternatives.length >= 2);
  const simulate = (index: number): Call => ({ name: 'simulate_plan', arguments: alternatives[index].plan });
  const finish = { name: 'finish_comparison', arguments: {} };
  const roster = { name: 'inspect_playtest_evidence', arguments: { lookup: { kind: 'booking-facts', field: 'roster' } } };
  const production = { name: 'inspect_playtest_evidence', arguments: { lookup: { kind: 'production-chat', messageIds: ['PROD-CHAT-02'] } } };

  async function script(question: string, forcePlan: boolean, next: (turn: number) => Turn, selectedModel = model) {
    let calls = 0;
    const toolChoices: unknown[] = [];
    const parallelChoices: unknown[] = [];
    const offeredTools: string[][] = [];
    const prompts: string[] = [];
    const readResults: string[] = [];
    const result = await runPlanningLoop(state, question, { forcePlan }, {
      model: selectedModel,
      streamFn: async (selected, context, options) => {
        const stream = createAssistantMessageEventStream();
        const request = await options?.onPayload?.({}, selected) as { tool_choice?: unknown; parallel_tool_calls?: boolean } | undefined;
        toolChoices.push(request?.tool_choice);
        parallelChoices.push(request?.parallel_tool_calls);
        prompts.push(getCurrentSystemPrompt(context.messages));
        offeredTools.push(getCurrentTools(context.messages).map(({ name }) => name));
        for (const message of context.messages) {
          if (message.role === 'toolResult' && message.toolName === 'inspect_playtest_evidence') {
            readResults.push(...message.content.flatMap((part) => part.type === 'text' ? [part.text] : []));
          }
        }
        const response = next(calls++);
        const stopReason = typeof response === 'string' ? 'stop' : 'toolUse';
        stream.push({ type: 'done', reason: stopReason, message: {
          role: 'assistant', api: selected.api, provider: selected.provider, model: selected.id, timestamp: Date.now(),
          content: typeof response === 'string' ? [{ type: 'text', text: response }] :
            response.map((call, index) => ({ type: 'toolCall', id: 'test-' + calls + '-' + index, ...call })),
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, stopReason,
        } });
        return stream;
      },
    });
    return { result, calls, toolChoices, parallelChoices, offeredTools, prompts, readResults };
  }

  const planTurns: Turn[] = [[finish], [finish, simulate(0)], [simulate(0)], [simulate(1)], 'Here is the plan.', [finish]];
  const mixed = await script('Draft the playtest plan.', false, (turn) => planTurns[turn]);
  assert.equal(mixed.calls, 6);
  assert.equal(mixed.result.kind, 'comparison');
  assert(mixed.result.trace.includes('finish_comparison · declined before two distinct candidates'));
  assert.equal(mixed.result.trace.filter((step) => step.includes('must run alone')).length, 2);
  assert.equal(mixed.result.trace.filter((step) => step.startsWith('simulate_plan ·')).length, 2);
  assert(mixed.result.trace.some((step) => step.startsWith('Assistant reply declined')));
  assert(mixed.toolChoices.every((choice) => choice === 'required'));
  assert.deepEqual(mixed.offeredTools[0], ['inspect_playtest_evidence', 'simulate_plan', 'finish_comparison']);

  const malformed = await script('Draft the playtest plan.', true, () => [
    { name: 'simulate_plan', arguments: {} }, { name: 'simulate_plan', arguments: {} },
  ]);
  assert.equal(malformed.calls, 6);
  assert.equal(malformed.result.model, 'Local planner');
  assert.match(malformed.result.note, /tool call limit.*compared the plans locally/);
  assert.equal(malformed.result.trace.filter((step) => step === 'Tool call rejected · simulate_plan').length, 12);

  const repeated = await script('Compare plans.', true, () => [simulate(0)]);
  assert.equal(repeated.calls, 5);
  assert.equal(repeated.result.model, 'Local planner');
  assert.match(repeated.result.note, /simulation limit/);
  assert.equal(repeated.result.trace.filter((step) => step.endsWith('duplicate structure')).length, 4);
  assert(repeated.result.kind === 'comparison' && repeated.result.best?.status === 'ready');

  const readingTurns: Turn[] = [[production], [production], [production], [production], [simulate(0)], [simulate(1)], [finish]];
  const reads = await script('Draft the playtest plan.', true, (turn) => readingTurns[turn]);
  assert.equal(reads.result.kind, 'comparison');
  assert.equal(reads.result.model, model.id);
  assert.equal(reads.result.trace.filter((step) => step.startsWith('inspect_playtest_evidence')).length, 3);
  assert(reads.result.trace.includes('Tool call rejected · inspect_playtest_evidence'));
  assert.deepEqual(reads.toolChoices.slice(3, 6), Array.from({ length: 3 }, () => ({ type: 'function', function: { name: 'simulate_plan' } })));

  const anthropic = { ...model, api: 'anthropic-messages' };
  const alternate = await script('Draft the playtest plan.', true, (turn) => readingTurns[turn], anthropic);
  assert.equal(alternate.result.kind, 'comparison');
  assert.deepEqual(alternate.toolChoices[0], { type: 'any' });
  assert.deepEqual(alternate.toolChoices.slice(3, 6), Array.from({ length: 3 }, () => ({ type: 'tool', name: 'simulate_plan' })));

  const noAnswer = await script('What evidence is available?', false, () => [finish]);
  assert.equal(noAnswer.calls, 10);
  assert(noAnswer.result.kind === 'answer' && noAnswer.result.status === 'insufficient-evidence');
  assert.match(noAnswer.result.note, /model turn limit/);
  console.log('PASS runtime controls · reject mixed terminal calls and cap malformed, duplicate, and early finish loops');

  const greeting = await script('Hi!', false, () => 'Hi! How can I help with the playtest?');
  assert.equal(greeting.calls, 1);
  assert.deepEqual(greeting.toolChoices, ['auto']);
  assert(greeting.result.kind === 'answer' && greeting.result.status === 'general');
  assert.deepEqual(greeting.result.evidence, []);
  const deepseekGreeting = await script('Hi!', false, () => 'Hi!', { ...model, id: 'deepseek/scripted' });
  assert.deepEqual(deepseekGreeting.parallelChoices, [false]);

  const bookingId = state.production.session.id;
  const inspection = await script('How many players are booked?', false, (turn) => turn === 0 ? [roster] :
    'Nine players are booked. [[' + bookingId + ']]');
  assert.deepEqual(inspection.toolChoices, ['auto', 'auto']);
  assert(inspection.result.kind === 'answer' && inspection.result.status === 'verified');
  assert.equal(inspection.result.note, '8 players are booked for this session.');
  assert.deepEqual(inspection.result.evidence.map(({ id }) => id), [bookingId]);
  assert.deepEqual(inspection.offeredTools[0], ['inspect_playtest_evidence']);
  assert.match(inspection.readResults[0], /8 players are booked.*\[\[fact:1\]\]/);
  assert.match(inspection.result.trace[1], /Assistant reply.*verified/);

  const misrouted = await script('How many players are booked?', false, (turn) =>
    turn === 0 ? [simulate(0)] : 'Nine players are booked. [[' + bookingId + ']]');
  assert.deepEqual(misrouted.toolChoices, ['auto', 'auto']);
  assert(misrouted.result.kind === 'answer' && misrouted.result.status === 'verified');
  assert.equal(misrouted.result.note, '8 players are booked for this session.');
  assert(misrouted.result.trace.includes('Tool call rejected · simulate_plan'));

  const headcount = await script('Headcount?', false, (turn) => turn === 0 ? [roster] : '[[fact:1]]');
  assert(headcount.result.kind === 'answer' && headcount.result.status === 'verified');
  assert.equal(headcount.result.note, '8 players are booked for this session.');

  const timing = await script('How many players are booked and how long is the booking?', false, (turn) => turn === 0 ? [roster, {
    name: 'inspect_playtest_evidence', arguments: { lookup: { kind: 'booking-facts', field: 'duration' } },
  }] : '[[fact:1]]\n\n[[fact:2]]');
  assert(timing.result.kind === 'answer' && timing.result.status === 'verified');
  assert.equal(timing.result.note, '8 players are booked for this session.\n\nThe session is booked for 55 minutes.');
  assert.deepEqual(timing.result.evidence.map(({ id }) => id), [bookingId]);

  const directTiming = await script('How many players are booked and how long is the booking?', false, () =>
    '8 players are booked for 55 minutes. [[' + bookingId + ']]');
  assert.equal(directTiming.result.note, timing.result.note);

  const correctedBriefing = await script('Can you brief me on the session?', false, (turn) => [
    'Nine players are booked. [[' + bookingId + ']]', [roster], '[[fact:1]]',
  ][turn] as Turn);
  assert.equal(correctedBriefing.calls, 3);
  assert.match(correctedBriefing.prompts[1], /booking-facts roster fact reference/);
  assert.equal(correctedBriefing.result.note, '8 players are booked for this session.');

  const incorrectMessage = await script('What exact question did Mara ask moderators to add to the upgrade debrief?', false, (turn) =>
    turn === 0 ? [{ name: 'inspect_playtest_evidence', arguments: { lookup: { kind: 'production-chat', messageIds: ['PROD-CHAT-01'] } } }] : '[[fact:1]]');
  assert(incorrectMessage.result.kind === 'answer' && incorrectMessage.result.status === 'verified');
  assert.match(incorrectMessage.result.note, /Before you chose it, what did you expect your upgrade to change\?/);
  assert.deepEqual(incorrectMessage.result.evidence.map(({ id }) => id), ['PROD-CHAT-02']);

  const synthesis = await script('How should we prepare for the debrief?', false, (turn) => turn === 0 ? [roster, production] :
    '[[fact:1]] Use Mara’s prompt in the debrief. [[PROD-CHAT-02]]');
  assert(synthesis.result.kind === 'answer' && synthesis.result.status === 'cited');
  assert.equal(synthesis.result.note, '8 players are booked for this session. Use Mara’s prompt in the debrief.');
  assert.deepEqual(synthesis.result.evidence.map(({ id }) => id), [bookingId, 'PROD-CHAT-02']);

  const corrected = await script('What should I keep in mind for this session?', false, (turn) => turn === 0
    ? 'Keep the session within the booked slot. [[NOT-A-RECORD]]' : 'Keep the session within the booked slot. [[' + bookingId + ']]');
  assert.equal(corrected.calls, 2);
  assert.match(corrected.prompts[1], /Use only source IDs from availableEvidence/);
  assert(corrected.result.kind === 'answer' && corrected.result.status === 'cited');
  assert.deepEqual(corrected.result.evidence.map(({ id }) => id), [bookingId]);
  console.log('PASS native replies · greeting, authoritative facts, multiple sources, roster claim repair, and source relevance');

  const afterAsOf = structuredClone(state);
  afterAsOf.production.session.planningAsOf = '2026-12-18T16:11:00+07:00';
  const future = inspectPlaytestEvidence(afterAsOf, { kind: 'production-chat', messageIds: ['PROD-CHAT-02'] });
  assert.equal(future.status, 'insufficient-evidence');
  assert.deepEqual(future.evidence, []);
  console.log('PASS read tool · scoped inspection excludes future Production records');
}
