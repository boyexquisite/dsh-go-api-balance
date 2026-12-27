# dsh-go-api-balance

The native DSH Go **API balance** panel shows a card for each service. This guide covers the local 0.8.7 source tree. The published npm package may have different features.

## Quick start

1. Open **API balance → Add service**. Enter the full HTTPS billing endpoint and a key. The name defaults to the hostname.
2. Save to send a Bearer-authenticated GET request. The panel recognizes billing fields in that response automatically. It needs the billing URL and does not probe other paths on a model endpoint.
3. For missed fields, tap the title and open **Edit → Advanced**. You can map specific numeric fields, set a currency path or adjust a divisor. A direct numeric mapping overrides automatic detection of the same source field.
4. For headers, cookies, Basic auth, query parameters, POST, a separate login or another endpoint, use **More connection options** and select a preset or **Custom**.

This sample shows a CNY balance, two funding sources and zero requests. Fields that were not returned take up no space.

```json
{
  "data": {
    "currency": "CNY",
    "balance": 128.60,
    "topped_up_balance": 100,
    "granted_balance": 28.60,
    "request_count": 0
  }
}
```

## Using the cards

- Tap the title to expand additional fields, refresh one card, edit or delete. Each page holds eight services, with up to 24 in total. **Display settings** controls compact mode, card tint and masking of values for this panel session. The app supplies light and dark themes.
- Automatic detection retains up to 24 recognized metrics. It preserves zeros, negative balances and explicit unavailability. Wallets and currencies remain separate. Funding shares require nonnegative amounts in the same wallet and currency that add up to a positive balance.
- On open, eligible services refresh if their cache is missing or over 60 seconds old and refresh on open is enabled. Failed updates show the previous success time when available. Partial failures leave valid data visible. Expand the card to see which parts are unavailable.
- **Balance and usage POST requests require confirmation on that card.** Opening, saving or refreshing all skips these services. A read-only provider may use a login POST to obtain a token.

## Connection options

| Service | Shows when available | Credential |
|---|---|---|
| DeepSeek | Wallets by currency, top-ups, gifts and availability | API key |
| Ace Data Cloud | Global balance, application balances, usage and seven-day spend | Console email and password or an existing platform token configuration |
| new-api / one-api | Balance, seven-day usage, applicable subscription limits | Access token |
| OpenRouter | Remaining key limit, daily and monthly spend | API key |
| AIHubMix | USD balance, lifetime spend and request count | Manage Key |
| OpenAI / Claude spend | Monthly spend and token usage | Organization Admin key |
| Codex | Remaining percentages and reset times | Existing DSH `openai-codex` sign-in |
| OpenCode Go / Command Code | Subscription quota, percentages and resets | API key |

**AIHubMix** defaults to the author's public proxy at `miao233.top`. Queries send your Manage Key there. You can replace the URL with your own exact-path proxy before saving.

**Ace** requests the signed-in user's first 100 Usage applications and keeps up to 24 active entries. Incomplete results skip aggregate queries. Multiple applications can share a request count. A single Global application with no reported unit shows the raw balance and spend. A points application displays a trend only if its daily records for today and the previous six days in Shanghai time add up to the reported total.

**Custom** supports `data.quota`, `balance_infos[0].total_balance`, `items[].amount`, `a + b` and `a - b`. A balance path of `@header:x-xxx` reads a response header and cancels the body. Same-response JSON details are unavailable in this mode.

### OpenKodo

Select POST and Bearer authentication for `https://api.openkodo.dev/v1/chat/completions`. Set the balance path to `@header:x-openkodo-credits-remaining-micros`, divisor to `1000000` and symbol to `$`. Paste the [example request](examples/openkodo-balance-request.json) into **Advanced → Request body (JSON)**.

Tap the title, **Refresh this card** and **Confirm one request**. Each confirmed query calls a model and may incur charges. `max_tokens: 1` limits the output only. For HTTP 403, check which models the key can access and update the request body. Leave the key blank to retain it. Confirm a new query and check the success timestamp.

## Configuration and development

The host stores `config.json` and `results.json` under `$DSH_HOME/cache/dsh-go-api-balance/` with mode `0600`. Editing never pre-fills the key, custom headers or body. Old backups may contain credentials. See [SECURITY.md](SECURITY.md).

To install the published package, run `dsh plugin --profile web add dsh-go-api-balance`. To verify a source checkout, use the following commands. The panel check uses mock requests and accepts a kit path via `DSH_GO_PLUGIN_KIT`.

```sh
npm test
npm run check:panels
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" . --load
```

MIT
