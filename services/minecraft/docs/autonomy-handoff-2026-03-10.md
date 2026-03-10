# Minecraft Autonomy Handoff - 2026-03-10

## Goal
Keep pushing `services/minecraft` toward a survival-mode autonomous bot that can self-recover, avoid stalls/death loops, and progress early-game without manual prompting.

## User Operating Preference
- Keep pushing toward the final autonomous goal
- Do not stop for confirmations unless truly blocked
- Prefer direct implementation over discussion-only responses
- Avoid repeated manual prompts

## Key Fixes Added (2026-03-10)

### 1) Disconnect-safe autonomy execution
- **Base manager** now guards missing `bot.entity` and `findBlocks` exceptions so disconnects do not crash base refresh.
- **Actions** `goToCoordinate`, `goToPlayer`, and `placeHere` return `ok:false, reason:'interrupted'` when the bot is disconnected instead of throwing.
- **Query runtime** `query.self()` now tolerates disconnects using `lastKnownPos` and exposes `connected` flag.
- **Brain** suppresses `system_alert` autonomy ticks while disconnected (only when `bot.ready` exists and `entity` is missing).
- **Brain** treats disconnects as autonomy suppression to avoid updating autonomy cooldowns while offline.
- **Action registry** short-circuits non-safe actions when disconnected, returning `ok:false, reason:'interrupted'`.
- **TaskExecutor** emits `action:cancelled` on interrupted actions to avoid stuck in-flight counters.
- **TaskExecutor** returns `ok:false, reason:'interrupted'` so control action queue can cancel cleanly.
- **Control action queue** cancels pending actions on disconnect to avoid stale work.

Files:
- `services/minecraft/src/cognitive/autonomy/base-manager.ts`
- `services/minecraft/src/cognitive/action/llm-actions.ts`
- `services/minecraft/src/cognitive/conscious/query-dsl.ts`
- `services/minecraft/src/cognitive/conscious/brain.ts`
- `services/minecraft/src/libs/mineflayer/core.ts`

### 2) Duplicate login backoff & suspension
- Kicked reason is normalized so `duplicate_login` is detected reliably.
- Reconnect delay for `duplicate_login` now backs off to 15s -> 30s -> 45s -> 60s.
- If `duplicate_login` occurs 3 times in a 5-minute window, **reconnect is suspended for 5 minutes** to prevent reconnect storms.
- Counters and suspension reset after successful spawn.

File:
- `services/minecraft/src/libs/mineflayer/core.ts`

### 3) Shelter recovery fix maintained
- `base.basic_shelter_setup` is **always selected** during `shelter_recovery` (when base anchor exists), even if missing direct materials.
- Template self-bootstraps missing logs and base items in a bounded, local way.
- Mission template `resource.collect_logs_local_scan` is suppressed during anchored shelter recovery.

Files:
- `services/minecraft/src/cognitive/conscious/brain.ts`
- `services/minecraft/src/cognitive/conscious/patterns/catalog.ts`

## Tests Added / Updated
- `services/minecraft/src/cognitive/autonomy/base-manager.test.ts`
  - refresh does not throw when entity missing
- `services/minecraft/src/cognitive/action/llm-actions.test.ts`
  - `goToCoordinate` returns interrupted without entity
  - `placeHere` returns interrupted without entity
- `services/minecraft/src/cognitive/conscious/brain.test.ts`
  - autonomy tick suppressed when bot disconnected
- `services/minecraft/src/cognitive/conscious/query-dsl.test.ts`
  - still passes with `connected`/`lastKnownPos` changes

## Validation Status (last run)
Commands run successfully:
```
corepack pnpm -F @proj-airi/minecraft-bot exec vitest run
corepack pnpm -F @proj-airi/minecraft-bot typecheck
corepack pnpm -F @proj-airi/minecraft-bot lint:fix
```

Targeted tests:
```
corepack pnpm -F @proj-airi/minecraft-bot exec vitest run src/cognitive/conscious/brain.test.ts
corepack pnpm -F @proj-airi/minecraft-bot exec vitest run src/cognitive/action/llm-actions.test.ts
corepack pnpm -F @proj-airi/minecraft-bot exec vitest run src/cognitive/conscious/query-dsl.test.ts
```

## Runtime Observations
- `BOT_HOSTNAME` must be `host.docker.internal` when running in container.
- With `shelter_recovery`, autonomy reliably selects `base.basic_shelter_setup` and enqueues `goToCoordinate` toward base.
- `duplicate_login` still occurs if another instance is connected; now auto-backs off and suspends reconnect after repeated kicks.
- `query.self()` no longer crashes when disconnected.

## Remaining Known Issues / Next Steps
1. **Duplicate login root cause** is external: only one instance can be connected per username. Either ensure only one bot instance, or use a new username.
2. Consider extending the disconnect suppression to skip more work on `system_alert` ticks (reduce overhead while waiting on reconnect).
3. Track `duplicate_login` suspension in logs more explicitly (optional).

## Quick Start (dev)
```
corepack pnpm -F @proj-airi/minecraft-bot dev
```

## References / Logs
- Live run logs were inspected (UTF-16LE). Example:
  - `services/minecraft/.runlogs/bot-direct-20260309-223714.log`
  - Use: `iconv -f UTF-16LE -t UTF-8 <log> | rg "duplicate_login|selectedTemplate|Brain"`
