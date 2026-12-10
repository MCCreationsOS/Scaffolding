# Client contract

What the mod and the desktop app build against (PLAN.md §11). The TypeBox schemas themselves live
in [`src/contracts/`](../src/contracts) so the API compiles and validates against them directly;
everything here is generated from them or checked against them.

| Path | What it is |
|---|---|
| `openapi.json` | OpenAPI 3.1 for every `/clients/v1` and `/ingame/v1` route. Same document the API serves at `/ingame/v1/openapi.json`. Generate client types from this |
| `vectors/magic-links.json` | `mccreations://` link parsing cases. Clients must produce the same `expected` |
| `vectors/refs.json` | CreationRef and FileRef parsing cases |
| `vectors/client-header.json` | `X-MCC-Client` header cases |
| `mock/server.js` | A dependency-free mock API (`npm run mock`, port 8787). Serves a real fixture world zip with its real sha256, a working device flow and an SSE device stream |
| `mock/fixtures.json` | The mock's responses, validated against the route schemas |

Still to come, with their phases: fingerprint vectors (`fp1`, phase 2), manifest examples and
signal snapshot vectors (phase 3).

## Checking

```sh
npm run check-contracts             # vectors, fixtures vs schemas, openapi.json up to date
npm run check-contracts -- --write  # regenerate openapi.json after changing src/contracts
```

Run it in CI. It needs no database or network.

## Changing the contract

1. Edit the schemas or route specs in `src/contracts/`. Changes must be additive (PLAN.md §1).
2. Update `mock/fixtures.json` if responses changed, and add vectors for new parsing rules.
3. `npm run check-contracts -- --write`, then commit `openapi.json` with the change.
4. Update PLAN.md in the same PR if a decision changed.
