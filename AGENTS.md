# Conventions for coding agents

## Isolation boundary
- Isolate all `@earendil-works/pi-durable` and `@earendil-works/pi-coding-agent` imports behind dedicated adapter modules (`src/host/` and `src/extension/`). Never import Pi runtime types directly inside the core Factory engine or store.
- Reference `bb-plugin-factory` as the behavioral specification for the Factory engine, store migrations, operations registry, self-judging rules (`refuseOwn`, `refuseLoosening`), and `swap-thread`.

## Operations registry
- Define every Factory operation once in `src/operations/` and generate both `pi.registerTool(...)` and `/factory` slash commands from the single registry. Enforce parity with a test.

## Append-only migrations
- SQLite `MIGRATIONS` are strictly append-only. Never edit or reorder an existing migration. Anchor migration tests by fixed forward index, never by reverse offset from the end of `MIGRATIONS`.

## Ownership checks with no intervening await
- Perform host reads first, check abort/disposal, then recheck ownership and perform guarded writes synchronously inside a transaction with no intervening `await`.

## Checks
- Run `npm test` and `npm run typecheck` before submitting.
- Never depend on real wall-clock sleeps (`setTimeout` / `setInterval`) in tests; use fake timers (restored in `finally`) or condition polling helpers.
