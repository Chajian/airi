# Minecraft Autonomy Handoff - 2026-03-09

## Goal

Push `services/minecraft` toward a survival-mode autonomous bot that can:

- self-observe
- self-recover from stalls/death loops
- progress early-game without manual prompting
- eventually support longer-term self-progression

Current engineering phase is still early-game autonomy stabilization, not endgame capability.

## User Operating Preference

The user has repeated this clearly across many turns:

- keep pushing toward the final autonomous goal
- do not stop for confirmations unless truly blocked
- prefer direct implementation over discussion-only responses
- user is frustrated by having to manually ask for every next step

For future sessions, default to:

- inspect code
- implement the next highest-value fix
- run targeted validation
- if possible, restart and inspect real bot logs

## What Is Already Implemented

### Deterministic early progression

These deterministic templates are already wired into autonomy / mission progression:

- `resource.collect_coal_local_scan`
- `resource.collect_raw_iron_local_scan`
- `craft.smelt_raw_iron`

Primary file:

- [mission-manager.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/mission-manager.ts)

### Learning / autonomy trace persistence

Learning journal exists and writes JSONL records.

Files:

- [learning-journal.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/learning-journal.ts)
- log output: `services/minecraft/logs/autonomy/learning-journal.jsonl`

### Runtime robustness fixes already in place

- `interrupted` action results are handled as cancellation semantics
- recoverable collect-log failures no longer over-trigger the error-burst guard
- query block matching is more exact
- gather-wood behavior improved
- ore/item alias handling improved
- combat now includes better post-kill pickup
- `placeHere` improved
- `base.basic_shelter_setup` already upgraded once from a trivial placeholder to a real deterministic base bootstrap template

Key files:

- [task-executor.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/action/task-executor.ts)
- [brain.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.ts)
- [query-dsl.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/query-dsl.ts)
- [gather-wood.ts](/D:/workspace/project/airi/services/minecraft/src/skills/actions/gather-wood.ts)
- [collect-block.ts](/D:/workspace/project/airi/services/minecraft/src/skills/actions/collect-block.ts)
- [combat.ts](/D:/workspace/project/airi/services/minecraft/src/skills/combat.ts)
- [llm-actions.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/action/llm-actions.ts)
- [catalog.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.ts)

### Real fixes added most recently

These were already completed before this handoff:

- `Brain` now prioritizes `resource.log_search_backoff` better when log gathering is clearly stuck
- candidate selection in `Brain` now prefers higher priority before template score
- `collect_logs_local_scan` now:
  - moves closer before collecting visible logs
  - remembers recently failed local regions
  - ignores recently failed local tree zones
  - writes `avoidPos` / `avoidUntil`
- `resource.log_search_backoff` now writes bounded local failure memory
- `collectBlock` now has hard budgets so one bad collect action cannot monopolize autonomy for minutes
- strategy registry test isolation was fixed

Key files:

- [brain.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.ts)
- [catalog.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.ts)
- [collect-block.ts](/D:/workspace/project/airi/services/minecraft/src/skills/actions/collect-block.ts)
- [strategy-registry.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/strategy-registry.test.ts)

## Validation Status At Last Known Good Point

These commands were green after the most recent implemented fixes:

```powershell
pnpm -F @proj-airi/minecraft-bot exec vitest run
pnpm -F @proj-airi/minecraft-bot typecheck
pnpm -F @proj-airi/minecraft-bot lint:fix
```

Known result at that point:

- `28 passed files`
- `190 passed tests`

If continuing work, rerun the same three commands after new edits.

## Real Runtime Evidence

Main inspected run log:

- [bot-direct-20260309-223714.log](/D:/workspace/project/airi/services/minecraft/.runlogs/bot-direct-20260309-223714.log)

What runtime has already proven:

- autonomy LLM diagnosis is actually happening in real logs
- repeated `collectBlocks` no longer runs forever
- `goToCoordinate` dead-ends can now trigger `resource.log_search_backoff`
- recently failed local log zones are being remembered and avoided

Useful log signatures already seen:

- `Brain: autonomy llm diagnosis`
- `Stopping oak_log collection after 45000ms budget.`
- `Ignoring recently failed local log target zone.`
- `Log search dead end detected. Resetting bounded log scan state.`

## Current Root Problem

The bot is no longer hard-frozen in the old sense, but it still regresses during `shelter_recovery`.

Observed issue:

- survival mode is `shelter_recovery`
- survival templates include `base.basic_shelter_setup`
- selected template still becomes `resource.collect_logs_local_scan`

Why this is happening:

- [brain.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.ts) still treats `base.basic_shelter_setup` as non-executable when direct shelter materials are not already in inventory
- once that template is filtered out, autonomy falls back to the mission template `resource.collect_logs_local_scan`
- the bot then spends too long doing generalized wood search around a bad base area instead of doing base-focused shelter bootstrap

This is the main bottleneck right now.

## Current Real Runtime Symptom

The "not moving" behavior the user sees is mostly this:

- autonomy keeps selecting log-collection behavior during `shelter_recovery`
- control actions spend too long on path attempts
- autonomy ticks get suppressed while a long control action is still executing
- even when watchdog notices a stall, the system often returns to another wood-search attempt rather than a true shelter bootstrap sequence

Important log lines confirming that diagnosis are in:

- [bot-direct-20260309-223714.log](/D:/workspace/project/airi/services/minecraft/.runlogs/bot-direct-20260309-223714.log)

Examples already observed there:

- `survivalMode=shelter_recovery`
- `survivalTemplates=["base.place_bed","base.basic_shelter_setup"]`
- `selectedTemplate=resource.collect_logs_local_scan`
- `control_queue_stall`

## Next Engineering Step

The next session should directly implement this:

### 1. Make `base.basic_shelter_setup` self-bootstrap missing materials

Target file:

- [catalog.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.ts)

Expected shape:

- if away from base anchor, return there first
- if bed exists in inventory and base has no bed, place it
- if furnace or chest exists in inventory, place them
- if missing support materials, the base template itself should gather a small amount of nearby logs in a bounded way
- do not fall back immediately to generic mission-level `collect_logs`
- keep the action bounded and base-centered

Practical implementation idea:

- add a small shelter-specific bootstrap branch inside `base.basic_shelter_setup`
- look for visible nearby logs first
- move closer if visible log is too far
- collect a small amount like `num: 2` or `num: 3`
- if no visible log exists, do only a short bounded reposition around `base.anchor`
- store a small state object in `mem`, similar to `mem.collectLogsSearch`, but simpler and base-focused

### 2. Make `Brain` consider that template executable during shelter recovery

Target file:

- [brain.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.ts)

Likely change:

- in `canUseDeterministicTemplate(...)`
- allow `base.basic_shelter_setup` when `survival.mode === "shelter_recovery"` and `base.anchor` exists
- do not require direct pre-existing materials if the template now owns its own bootstrap path

### 3. Update tests to match the new behavior

Targets:

- [brain.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.test.ts)
- [catalog.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.test.ts)

Specific test likely to replace or change:

- current test name:
  - `skips impossible shelter templates and falls back to the mission template`

New expected behavior should become roughly:

- `base.basic_shelter_setup` is selected during `shelter_recovery` even when direct shelter materials are missing, because the template can bootstrap them

### 4. Re-validate and then inspect runtime

After edits:

```powershell
pnpm -F @proj-airi/minecraft-bot exec vitest run
pnpm -F @proj-airi/minecraft-bot typecheck
pnpm -F @proj-airi/minecraft-bot lint:fix
```

Then restart the bot and inspect 1 to 2 real autonomy ticks, verifying:

- `shelter_recovery` selects `base.basic_shelter_setup`
- missing-wood bootstrap happens inside the base template
- it does not immediately collapse back into generic `resource.collect_logs_local_scan`

## Important File Index

Behavior core:

- [brain.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.ts)
- [catalog.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.ts)
- [mission-manager.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/mission-manager.ts)
- [survival-manager.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/survival-manager.ts)
- [base-manager.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/base-manager.ts)

Action / skill layer:

- [task-executor.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/action/task-executor.ts)
- [llm-actions.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/action/llm-actions.ts)
- [collect-block.ts](/D:/workspace/project/airi/services/minecraft/src/skills/actions/collect-block.ts)
- [gather-wood.ts](/D:/workspace/project/airi/services/minecraft/src/skills/actions/gather-wood.ts)
- [combat.ts](/D:/workspace/project/airi/services/minecraft/src/skills/combat.ts)

Tests:

- [brain.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.test.ts)
- [catalog.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.test.ts)
- [collect-block.test.ts](/D:/workspace/project/airi/services/minecraft/src/skills/actions/collect-block.test.ts)
- [strategy-registry.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/autonomy/strategy-registry.test.ts)

Runtime logs and config:

- [bot-direct-20260309-223714.log](/D:/workspace/project/airi/services/minecraft/.runlogs/bot-direct-20260309-223714.log)
- [services/minecraft/.env](/D:/workspace/project/airi/services/minecraft/.env)

## Environment Snapshot

Known `.env` values at last handoff:

- `BOT_PORT=60424`
- `BOT_VERSION=1.20.4`
- `AUTO_TICK_MS=60000`
- SiliconFlow API already configured

Bot username in prior runs:

- `BlackSnickBot`

## Worktree Notes

The repo is dirty and contains many pre-existing modifications beyond the immediate shelter fix area.

Do not revert unrelated changes.

Before continuing, check:

```powershell
git status --short
```

If you see new edits in files you were about to change and they do not match this handoff, inspect carefully before proceeding.

## Recommended Resume Sequence For Next Session

1. Read this file.
2. Inspect:
   - [brain.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.ts)
   - [catalog.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.ts)
   - [brain.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/brain.test.ts)
   - [catalog.test.ts](/D:/workspace/project/airi/services/minecraft/src/cognitive/conscious/patterns/catalog.test.ts)
3. Implement the shelter-template self-bootstrap path.
4. Adjust deterministic template executability logic in `Brain`.
5. Run tests, typecheck, lint.
6. Restart bot and inspect fresh run logs for `shelter_recovery` selection behavior.

