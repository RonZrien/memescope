# memescope

A memecoin scanner for Solana, Base and Ethereum. It follows every token it finds for 30 days and learns which early signals came before a 2x.

- `collector/collect.mjs`: runs every 15 minutes in GitHub Actions (`.github/workflows/collect.yml`). It has no dependencies.
  - **Discovery:** GeckoTerminal new and trending pools, plus DexScreener profiles and boosts.
  - **Snapshots:** DexScreener price, liquidity, volume and buy/sell counts. Every run for the first 24h, then hourly.
  - **Safety checks:** RugCheck for Solana, GoPlus for Base and Ethereum.
  - **Learning:** once a token has 24h of tracking, the collector compares its discovery-time features between tokens that hit 2x and tokens that didn't.
- Data goes to the `data` branch as a single commit, force-pushed with no history so the repo stays small:
  - `summary.json`: live tokens, recent tokens and the learned model
  - `archive.json`: older and dead tokens
  - `series/<chain>_<address>.json`: one snapshot series per token
  - `state.json`, `runs.json`
- `index.html`: static dashboard served by Vercel. It reads the `data` branch through raw.githubusercontent.com. For local testing, open `index.html?src=<folder>/`.

Offline test with a simulated market: `node test/sim.mjs 4 test/out`

This is a research tool, not investment advice.
