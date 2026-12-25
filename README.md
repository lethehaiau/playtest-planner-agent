# Flood District Playtest Planner

A demo agent for a fictional game studio. It helps the QA lead turn engineering changes, QA results, gameplay research questions, and a fixed player roster into a feasible playtest plan.

![Playtest Planner showing a comparison of three plans and the current booking](docs/playtest-planner.png)

*The eight-player booking compared in local mode.*

## Run the demo

Requires Node.js 22.19 or later and a desktop environment for Electron.

```sh
git clone https://github.com/lethehaiau/playtest-planner-agent.git
cd playtest-planner-agent
npm ci
```

For live chat and agent-generated candidates, copy `.env.example` to `.env` and set `OPENROUTER_API_KEY`. The default model is `deepseek/deepseek-v4.1-flash`. Override it with `OPENROUTER_MODEL` if needed.

```sh
cp .env.example .env
npm run gui
```

The app also works without an API key for local plan comparisons. Choose **Session → Compare locally**.

To start with empty approval history on macOS or Linux, run:

```sh
npm run gui -- --user-data-dir="$(mktemp -d)"
```

## Walkthrough

1. **Read State.** Review the booked players, 55-minute session, research questions, and build. Expand Engineering, QA evidence, and Production chat to see the underlying records.
2. **Draft a plan.** Ask “Draft Friday’s playtest plan.” The expected recommendation covers four research questions in 52 minutes. Click an option to inspect the groups, routes, timing, score, and QA evidence. Approve the recommendation.
3. **Replan.** Send “One player canceled. Recompare the plans.” The seven-player recommendation covers three questions and defers the healing study. Approve the revised plan. In offline mode, use the **Compare locally** recovery button after submitting the cancellation.
4. **Continue next week.** Open **Session → Next Friday’s playtest**. Expand Carryover or ask “What did we leave open last Friday, and why?” Then ask “Inspect the prior approved healing deferral and the current build’s QA for that study. Then draft and compare this Friday’s plans.” With the new roster and matching QA evidence, four questions fit again.

Select text in a plan and choose **Ask about selection** to ask about a particular detail. Expand **Tool trace** to inspect the agent's calls. Use **Copy handoff** after approval.

## How it works

- [Agent loop](src/planning-agent.ts) uses Pi Agent Core to inspect evidence, propose candidates, simulate them, and finish the comparison.
- [Simulator](src/planning-simulator.ts) checks routes, session duration, participant eligibility, coverage, and QA evidence for the exact build and configuration. [Comparison logic](src/planning-comparison.ts) ranks the checked options.
- [Memory](src/planning-memory.ts) stores approved plans and deferred studies in local SQLite. **Reset session** clears the current conversation and preserves approvals.
- [Fixtures and evaluation](eval/planning/README.md) include synthetic engineering, production, QA, and route records, with ten scenarios and twelve planning turns.

## Evaluation

Run the deterministic comparison and scripted guardrail tests without a model key:

```sh
npm run typecheck
npm run eval:planning
```

With an OpenRouter key, run the live agent checks:

```sh
npm run eval:planning -- --live --case 09-replan-after-cancellation
npm run eval:planning -- --live --conversation --chat --memory
npm run eval:planning -- --live
```

All 12 local planning turns passed, along with the chat, memory, and tool guardrail checks. The recorded full V4.1 Flash live run passed 9 of 12 turns. Both main demo planning turns and factual chat passed, and the carryover replay passed on retry.

## Assumptions and limits

All game and studio records are synthetic. Route times and minimum player counts are planning assumptions. The scores describe planned coverage. Actual player observations come from a real playtest.

The app requires QA lead approval for the handoff. Free-form answers use source ID validation and selected factual checks. The local comparison is available if the live model reaches its limits or the provider is unavailable.
