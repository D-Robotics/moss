# Model catalog snapshot from pi

Status: done. Decision date 2026-12-01.
Goal: Moss knows a model's context window, price and image input without a
hand-kept table and without a network call at startup.

## What was missing

| fact           | before                                                           | for a model the catalog knows                                                      |
| -------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| context window | probed from the provider at startup; otherwise assumed 1,000,000 | the snapshot's number, dated; the startup probe still runs and wins                |
| price          | 45 hand-kept rows, checked 2026-10-09                            | the snapshot's price when the hand table has no row, on the vendor's own host only |
| image input    | one switch, `agent.supportsImages`, default true                 | the model's own input list decides the default; the switch still wins              |

The assumption was the costly one. `gpt-4o` has a 128k window; Moss planned
compaction as if it had 1M, eight times too late. `deepseek-v4-pro` takes text
only; Moss would have attached images to it.

## Source and shape

pi (`../pi`, `packages/ai`) keeps a model catalog generated from the
providers' own catalogs through models.dev:
`catalog/providers/<id>.ts` holds authored corrections, `catalog/generate.ts`
fetches upstream and writes JSON. `node scripts/generate-model-catalog.mjs`
runs pi's generator in JSON-only mode (nothing is written into the pi
checkout), keeps the providers Moss has a preset for, and writes
`src/cli/model-catalog-snapshot.ts`: 61 models over anthropic, deepseek and
openai, one row each, 256 lines, with pi's version and the snapshot date in
the header. `--check` regenerates and says whether the file is stale.

Not covered, on purpose: `qwen`, because pi's catalog does not carry
DashScope's pay-as-you-go models, so Moss's own qwen rows stay; and any
`openai-compatible` endpoint, because the same id on another host is another
model as far as Moss is concerned. The two sources agree on every id they
share (25 ids, 0 price disagreements), which is the check that the snapshot
can be trusted where it is used.

## Order, and the lesson it keeps

`resolveCliConfig` and `resolveContextTokensForModel` both apply:

    user setting  >  live provider probe  >  catalog snapshot  >  assumption

The comment that this replaces said not to fall back to a static name table,
because the one Moss had went stale (`deepseek-v4-flash` listed at 64k while
the API said 1M). That still holds for a hand-kept table. What is allowed in
its place differs in three ways: it is generated, not written; it is dated
and says so (source `catalog`, "model catalog snapshot 2026-11-30"); and a
live probe still overrides it, including the re-probe the runtime runs for a
catalog value. Unknown models keep the honest `unprobed` path.

Headless runs used to wait for that probe before the first turn, because an
assumed window is a bad thing to start a turn with. A catalog value is not an
assumption, so headless no longer waits when the source is `catalog`; the
probe runs in the background and corrects the window if it lands. Measured
with gpt-4o against an endpoint that never answers, `MOSS_STARTUP_TIMING=1`:
startup to the first turn 1,666 ms before, 178 ms after. A process whose run
ends while that probe is still pending lingers up to its 1.5 s timeout.

`src/cli/model-metadata.ts` is the lookup: provider-scoped, exact id first,
then a dated release to its base (`gpt-4o-2024-05-13` to `gpt-4o`), and
`catalogProviderForBaseUrl`, which names a vendor only on its official host.
Prices use that host rule; a gateway stays unpriced as before.

## Probes

The `model-metadata` stage is in the default gate: snapshot integrity, lookup
rules, the four-level order (with a probe stub that fails and one that
answers), the hand table winning where it has a row, the catalog pricing
`gpt-5-pro` on `api.openai.com` and not on a gateway, and `resolveCliConfig`
giving the window and the image default. With the order flipped it fails at
the order check.

## Not done

The hand-kept qwen rows are not generated from anything; models.dev has no
DashScope entries pi trusts. Refreshing the snapshot needs the network and is
a manual step (`--check` says when); the gate does not refresh it.
