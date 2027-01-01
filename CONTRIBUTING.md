# Contributing

Thanks for contributing to `t3-smart-router`! Keep the repository zero-dependency (`Node >= 22`, pure ESM) and free of personal paths, emails, or client-specific names.

## Benchmark Update PRs

1. **No invented numbers.** Every raw score added or updated in `data/model-benchmarks.json` must cite a public, verifiable source (Artificial Analysis, FrontierCode, Terminal-Bench, AutomationBench, LMArena/WebDev Arena, HLE-Diamond, official provider pricing/evals, etc.). Leave unknown fields as `null`.
2. **Never hand-assign area scores.** Add the published result to `models[slug].evidence[benchmarkId][effort]`, in the benchmark's own unit and at the effort that was measured. A new benchmark needs an `evidenceSources` entry with its areas and URL, and at least 8 models.
3. **Update `docs/BENCHMARKS.md`** in the same PR so the markdown snapshot stays in sync with `data/model-benchmarks.json`.
4. **Keep defaults neutral.** Do not put personal `forcedEffort` pins or private overrides in `data/model-benchmarks.json`; document user overrides in `examples/smart-router.config.example.json` instead.
5. **Update `updatedAt`** in `data/model-benchmarks.json` to the ISO timestamp of your verified check.

## Testing New Provider Cache Formats

1. Inspect a redacted sample of `$T3CODE_HOME/caches/<provider>.json` (confirm `driver`, `instanceId`, `status`, `models[]`, `usageLimits.windows[]`).
2. Add a unit test in `tests/router-engine.test.mjs` using an isolated temp directory (`fs.mkdtempSync`) — never rely on a contributor's local `~/.t3/` directory.
3. Run:

```bash
npm test
```

All tests must pass on Node 22 and Node 24 without network access or external packages.

## Code Guidelines

- Use `node:*` built-ins only; keep `package.json` dependency-free.
- Preserve backward-compatible schemas for MCP tool responses (`route_recommend`, `quota_status`, `route_record_outcome`, `model_radar_check`).
- Never silently overwrite a user's `settings.json` or `smart-router.config.json` in `src/installer.mjs`.
