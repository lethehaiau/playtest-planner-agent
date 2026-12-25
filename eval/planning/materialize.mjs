import { listPlanningCases, loadPlanningCase } from '../../src/planning-scenarios.ts';

const caseId = process.argv[2];
if (!caseId || !listPlanningCases().some(({ id }) => id === caseId)) {
  if (caseId) console.error('Unknown scenario: ' + caseId);
  console.error('Usage: node eval/planning/materialize.mjs <scenario-id>');
  for (const { id } of listPlanningCases()) console.error('  ' + id);
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(loadPlanningCase(caseId), null, 2));
}
