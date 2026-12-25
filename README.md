# Flood District playtest planner

An interview demo for a fictional game studio. The QA lead compares plans for a booked player session and reviews the internal checks that make each route ready.

## Run the planner

Use Node.js 22.19 or newer. Copy `.env.example` to `.env` and set `OPENROUTER_API_KEY` for live chat and comparisons. The default model is `deepseek/deepseek-v4.1-flash`. Set `OPENROUTER_MODEL` to override it with a compatible model available in your environment. **Session → Compare locally** uses the same simulator and works offline.

```sh
npm ci
npm run gui
```

For a fresh rehearsal on macOS or Linux, use an empty temporary profile with `npm run gui -- --user-data-dir="$(mktemp -d)"`.

1. Review **State** for the first-time and returning player counts, the research questions, and which build is booked. Expand **Engineering** for manifests and tickets, **QA evidence** for matching and historical runs, and **Production chat** for the producer’s debrief request.
2. Send “Draft Friday’s playtest plan.” Chat shows each candidate check as it runs, then posts the ranked comparison. Click a row to inspect routes, exposure, QA evidence, and the score breakdown. Approve the recommended plan from this dialog.
3. Send “One player canceled. Recompare the plans.” The seven-player recommendation keeps the shared opening and prioritizes the upgrade study. Approve this revision to save why the healing study was deferred. Ask “What if one player cancels?” to preview the change before updating the booking.
4. Open **Session → Next Friday’s playtest**. Expand **Carryover** in State, or ask “What did we leave open last Friday, and why?” Open the cited revision to see the earlier decision. Then ask “Inspect the prior approved healing deferral and the current build’s QA for that study. Then draft and compare this Friday’s plans.” Expand **Tool trace** to follow what the agent read and checked.

To ask about a specific line, select text in a plan dialog and choose **Ask about selection**. The quoted text stays attached to the next message.

## Verify the planner

```sh
npm run eval:planning
npm run eval:planning -- --live
npm run eval:planning -- --live --conversation
npm run eval:planning -- --live --chat
npm run eval:planning -- --live --memory
npm run eval:planning -- --tools
npm run typecheck
```

The [fixture guide](eval/planning/README.md) describes the ten cases and the scoring policy. The [simulator](src/planning-simulator.ts) checks structured candidates. The [Pi agent](src/planning-agent.ts) receives route-step options derived from the current catalog and brief, chooses player groups and study assignments, submits alternatives, and reads their diagnostics. The app ranks the checked candidates and explains the winner. The exposure buffer measures how many scheduled observations the plan can lose before falling below a target.

In side chat, expand **Sources** to see the records behind an answer. The app reads QA readiness, Production instructions, approvals, carryover, and planning figures from source records. It checks fact references and source IDs before displaying the reply. If a live planning request reaches its run limits, the app labels and displays a locally checked comparison. If the provider is unavailable, use **Session → Compare locally** or configure a compatible model through `OPENROUTER_MODEL`.

Electron saves approved revision snapshots and study dispositions in `playtest-data/memory.sqlite` under its local `userData` directory. **Reset session** starts a fresh conversation and keeps the approval history. Drafts, previews, and chat stay in the running session. Carryover is limited to studies the current brief permits, and the simulator checks them against the current roster and QA results.

## Assumptions and limits

All game, player, and source records are synthetic. The simulator estimates planned exposure, route time, and readiness using those records and the stated rules. The scores are planning measures and player observations still require a real playtest. Human approval is required before copying a handoff. Free-form chat uses citation validation and selected typed fact checks, with human review for other claims.
