# flop-claim-relay

A tiny relay on Render's free tier. All traffic leaves from Render's egress
IP, separate from Luna VM, the InstaBox cloud PC and the home PC. It holds
**no keys, no mnemonic** — signing always happens on Luna VM.

Auth: env `CLAIM_TOKEN` on Render. Claim uses header `x-claim-token`;
the pipes accept header `x-relay-token` (or `x-claim-token`) or `?t=`.

Endpoints:

- `GET /` → health check.
- `POST /claim` with `{"address","nonce","signature"}` → forwards to the
  Flop testnet faucet `agent-claims` endpoint and returns its answer.
- `ANY /miner/*` → forwards to `https://miner.pikachumania.site/*`,
  passing through status code and body. Token required (401 without).
- `WS /chain-ws?t=<token>` → raw WebSocket tunnel to
  `wss://testnet.flop.network/`. Token required (401 without).
