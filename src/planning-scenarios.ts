import { readFileSync } from 'node:fs';
import type { PlanningState } from './planning-types.ts';

type Case = { id: string; name: string; setup: object; turns: Array<{
  id: string; prompt: string; patch?: object; appendQaResults?: PlanningState['qa']['results'];
}> };
function read<T>(file: string): T {
  return JSON.parse(readFileSync(new URL('../eval/planning/' + file, import.meta.url), 'utf8')) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeState<T extends object>(base: T, patch: object): T {
  const record = base as Record<string, unknown>;
  return Object.fromEntries([
    ...Object.entries(record),
    ...Object.entries(patch).map(([key, value]) => [
      key, isRecord(record[key]) && isRecord(value) ? mergeState(record[key], value) : value,
    ]),
  ]) as T;
}

export function listPlanningCases() {
  return read<Case[]>('cases.json').map(({ id, name }) => ({ id, name }));
}

export function loadPlanningCase(caseId: string) {
  const scenario = read<Case[]>('cases.json').find(({ id }) => id === caseId);
  if (!scenario) throw new Error('Unknown scenario: ' + caseId);
  return materialize(scenario);
}

export function loadNextBooking() {
  return materialize(read<Case>('next-booking.json'));
}

function materialize(scenario: Case) {
  const baseline = {
    engineering: read<PlanningState['engineering']>('engineering.json'),
    qa: read<PlanningState['qa']>('qa.json'),
    production: read<PlanningState['production']>('production.json'),
    routes: read<PlanningState['routes']>('routes.json'),
  };
  let state = mergeState(baseline, scenario.setup);
  const turns = scenario.turns.map(({ id, prompt, patch = {}, appendQaResults = [] }) => {
    state = mergeState(state, patch);
    if (appendQaResults.length) state = mergeState(state, { qa: { results: [...state.qa.results, ...appendQaResults] } });
    return { id, prompt, state };
  });
  return { caseId: scenario.id, turns };
}
