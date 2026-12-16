# omp-unlimited-pvp

Raises **oh-my-pi (OMP)**'s native retry budget without replacing its retry flow.

## Behavior

`/pvp` raises only the current session's `retry.maxRetries` to `999999`, leaving higher limits intact. Disabling PVP, reaching the success target, or closing the session restores the previous limit. No configuration file is written.

OMP controls error classification, backoff, provider retries, model fallback, and cancellation. If `retry.enabled` is false, PVP warns without enabling retries. The limit is not a guaranteed number of attempts: when OMP stops, PVP never resends the turn. The old switches for intercepting fallback or changing backoff have been removed so OMP retains its native policy.

## Installation

Install from Git with `omp install https://github.com/Xeltra233/omp-unlimited-pvp`. From a local checkout, try `omp -e ./src/index.ts` or install with `omp install .`.

## Commands

| Command | Behavior |
|---|---|
| `/pvp` or `/pvp on` | Raise the native retry budget and keep PVP enabled |
| `/pvp <n>` | Raise the budget; turn off after `n` successful turns |
| `/pvp off` | Disable PVP and restore session settings |

The status indicator shows the mode and OMP's retry count. The `n` in `/pvp <n>` counts successful turns, not retries. Use OMP's cancel action to interrupt a running request.

## Development and verification

Development dependencies are pinned to OMP 19.3.0 and Bun 1.4.5.

```bash
bun run test
bun run test:native-retry
bun run test:native-cancel
bun run typecheck
bun run build
```

`test:native-retry` runs OMP SDK sessions with synthetic provider responses to check native retries, limited mode, cancellation, disabled retries, and model fallback. `test:native-cancel` runs the OMP CLI against a local HTTP server. Neither test calls a real provider.

## Compatibility

Declared OMP peer versions: `>=18.1.14 <19.0.0` or `19.3.0`. Actual local runtime acceptance is limited to the smoke script and pinned development dependency.

## License

[MIT License](LICENSE)
