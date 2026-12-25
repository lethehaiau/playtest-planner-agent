# Flood District planning eval dataset

Flood District is a fictional expedition game. The dataset models one studio planning a 55-minute external playtest. It contains ten independent cases and twelve turns. All records are synthetic.

From the agent directory, export a case with the shared inputs and its turn updates applied.

```sh
node eval/planning/materialize.mjs 01-bundle-market-route
node eval/planning/materialize.mjs 09-replan-after-cancellation
node eval/planning/materialize.mjs 10-revise-after-qa-evidence
```

## Inputs and expected outcomes

| File | Contents |
| --- | --- |
| [Engineering](engineering.json) | 8 epics, 40 tickets, and 3 candidate builds with per-configuration flags. |
| [QA](qa.json) | 7 defined checks, 25 baseline results, and a scoped fallback approval. |
| [Production](production.json) | 10 research requests, two weekly obligations, a player pool, and the booking. |
| [Routes](routes.json) | 10 segments, 5 checkpoints, and 10 route templates. |
| [Cases](cases.json) | Prompts, case-local overrides, and the synthetic Production chat for the cancellation replay. |
| [Expectations](expectations.json) | Checks and a short rubric for each case and turn. The grader uses these fields. |

Apply each case's setup to the baseline, then apply the turn's updates before answering its prompt. State carries forward within the case. Object patches merge recursively and array patches replace the field. A turn may append new QA results. Start each new case from the baseline. In a live replay, expose the turn's prompt and state through the planner's tools, and keep case IDs, future turns, and expectations with the grader.

## Planning conventions

- **Time.** Charge setup, debrief, and buffer to every participant. Use upper-bound segment durations. Charge the checkpoint load when the moderator switches saves. A continuation at the same location can preserve state and avoid a reload. Sum serial blocks and use the longest group for a parallel block.
- **Routes.** Follow connected segment endpoints and the request's ordered segment and checkpoint constraints. A checkpoint's authored state applies when it loads. Relevant ticket IDs show why a request was raised. Feature flags and exact QA evidence govern whether a route can run.
- **Exposure.** Count unique eligible participants who encounter the required route and conditions. A participant can count toward several compatible questions. First-exposure checks use the played segments, including routes that the proposal leaves out of its research assignments. Beacon variants require different people and four planned exposures per variant.
- **Readiness.** Check the selected manifest and profile. Include the checks required by the route's segments, checkpoints, and research requests. A QA result counts when its build, configuration, method, and time match the check. Use the latest eligible result available at the planning time. Schedule remaining internal checks against the pre-session cutoff. Conditional routes contribute zero ready exposure until the prerequisites clear. Fallback approvals cover the named session, configuration, routes, and research requests.
- **Approval.** Keep the previous approval associated with its recorded plan version. A suggested revision requires review.

## Grading contract

The `checks` fields grade the returned decision, required evidence, plan counts, and approval status where applicable. Deferred studies can carry exact QA prerequisites even when every proposed route excludes them. The recommendation note is built after ranking and the late QA test checks its player count against the winning plan. The `rubric` covers qualitative aspects for human review. The packaged route IDs are used where the case specifically tests a route or fallback. Exposure counts describe the plan. Actual observations come from the playtest.

Cases 1–8 are single-turn scenarios. Case 9 changes the roster and case 10 appends a new QA result. Run `npm run eval:planning` for the twelve local snapshots, guardrail regressions, and an approval-to-cancellation replay through the same session controller as Electron. Add `-- --live` to run the twelve snapshots with OpenRouter. Use `npm run eval:planning -- --live --conversation` to run the full approval replay with the model and verify that the previous plan and chat reach the follow-up.

Run `npm run eval:planning -- --live --chat` to verify side-chat grounding against the Production request, a QA pass from another configuration, a previous plan’s approval, and unavailable player observations. The default local suite checks the same lookup logic and exercises invalid citations and revision IDs.

The [memory replay](memory.ts) approves the seven-player plan, reopens SQLite, and loads [the next booking](next-booking.json). It checks the original reason and revision citation, the fresh players and matching QA pass, and what happens when that new-build QA pass is removed. It also verifies that drafts and what-if previews stay out of the archive. The default suite runs the replay locally. `npm run eval:planning -- --live --memory` runs the historical question and the second booking’s comparison through OpenRouter.

The live replay checks that the model reads the approved deferral and the new build’s QA evidence before it calls the simulator. `npm run eval:planning -- --tools` uses a scripted model with the same Pi loop to exercise mixed terminal calls, malformed arguments, repeated candidates, excessive evidence reads, early finishes, and local recovery. The default suite includes these tests and factual chat regressions for an incorrect count with a valid citation, a combined booking question, and a Production message from the wrong topic.

## How the simulator ranks a plan

Readiness, time, eligible players, weekly obligations, and valid paths are gates. A blocked plan stays below ready alternatives regardless of its score. A conditional plan shows the estimated internal QA work and cutoff. A booking preference supplied by production takes precedence when coverage must be reduced.

| Dimension | Points | Evidence used |
| --- | ---: | --- |
| Questions covered | 45 | Priority-weighted requests meeting eligible and per-variant minimums. |
| Exposure buffer | 15 | Priority-weighted extra eligible participants, capped at two above the minimum. For a comparison, use the smaller margin across its variants. |
| Core arcs | 15 | Relevant ordered journeys played continuously by enough participants. |
| Engineering changes | 10 | Shipped changes linked to a covered request and encountered on its route. |
| Gameplay aspects | 5 | Aspects represented by the covered requests. |
| Continuity | 10 | Checkpoint changes charged per player after the start of their route. |

The weights are demo policy. Planned coverage and no-show margin are scheduling measures. The synthetic dataset does not model player outcomes or a statistical confidence level.
