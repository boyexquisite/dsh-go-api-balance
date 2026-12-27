# dsh-go-api-balance

The native DSH Go **API balance** panel shows a card for each service. This guide covers the local 0.8.9 source tree. The published npm package may have different features.

## Quick start

1. Open **API balance → Add service**. Enter the full HTTPS billing endpoint and a key. The name defaults to the hostname.
2. Save to issue a GET request. Bearer authentication is the default. Use a billing endpoint that returns account or usage data. The plugin does not guess a billing path from a model base URL.
3. For missed fields, tap the service name and open **Edit → Advanced**. You can map specific numeric fields, set a currency path or adjust a divisor. A direct numeric mapping overrides automatic detection of the same source field.
4. For headers, cookies, Basic auth, query parameters, POST, a separate login or another endpoint, use **More connection options** and select a preset or **Custom**.

This sample shows a CNY balance and two funding sources. Expand the service to see the zero request count. Fields that were not returned take up no space.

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

## What automatic detection reads

The card uses recognized fields in the response. It keeps zero and negative values, separates wallets and currencies, and distinguishes account funds, available credit, key limits and actual spend. Monetary amounts retain up to six fractional digits with extra precision for smaller values. Counts and tokens keep their own units.

| Response | Display |
|---|---|
| Currency, points or micro-units | The host's currency codes, USDT, USDC and points remain distinct. `balance_usd_cents: 125` gives `$1.25`. An amount of 123 in `USD_MICROS` gives `$0.000123`. Bare cents require a currency |
| New API, One API and compatible relays | Account, token, subscription and dashboard data stay separate. Missing or conflicting conversion parameters leave raw quotas unchanged |
| Sub2API, LiteLLM, OpenRouter and Tavily | Wallet, subscription, effective budget, actual spend, list price and pay-as-you-go metrics have separate labels. Only the official OpenRouter credits route uses credits minus usage for balance |
| Codex, OpenCode Go, Command Code, MiniMax and GLM | Independent limits and reset times, credits and explicit unlimited windows. Missing durations use primary or secondary labels |
| OpenAI and Claude organization reports | Actual costs grouped by currency. Claude fractional cents convert once. Unfinished pagination and overlapping time buckets suppress affected totals. Only the presets add the paired usage report |
| Usage and rate metadata | OpenAI-compatible usage, Gemini `usageMetadata` and known OpenAI and Claude rate-limit headers. Approximate Claude token counts are marked with `≈` |
| Pre-authorized cloud billing responses | Recognized fields from Alibaba Cloud QueryAccountBalance, Tencent Cloud DescribeAccountBalance, Volcengine QueryBalanceAcct and Huawei Cloud ListPartnerBalances. Tencent minor units stay in minor units when the currency is unknown. The plugin does not generate cloud signatures |

Raw quotas may trigger one unauthenticated GET to `/api/status` under the same origin and path prefix. Valid units are cached for ten minutes. Exact official Claude organization and GLM Coding Plan routes select their required authentication headers. Other domains keep the configured method. The plugin never sends a model request to discover usage. APIs requiring separate provider signatures or dashboard-only data need an appropriate integration.

## Using the cards

- Tap the service name or the arrow on its right to show the last update, additional figures and controls to refresh, edit or delete the service. Expanding a card sends no request to the provider. Large pages can offer **Load all figures** inside the fold to read the remaining cached figures.
- Zero balances, exhausted quotas, debt, unavailability and refresh failures remain on the card. Expand it to see secondary zero usage or a funding breakdown that simply repeats the total.
- Each page holds eight services, with up to 24 in total. **Display settings** controls compact mode, card tint and masking of values for this panel session. The app supplies light and dark themes.
- Automatic detection retains up to 24 recognized metrics and up to 24 subscription windows. Funding sources are paired only when nonnegative amounts in the same wallet and currency add up to the positive balance. Both amounts appear separately when both are positive.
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

Tap the service name, **Refresh this card** and **Confirm one request**. Each confirmed query calls a model and may incur charges. `max_tokens: 1` limits the output only. For HTTP 403, check which models the key can access and update the request body. Leave the key blank to retain it. Confirm a new query and check the success timestamp.

## Configuration and development

The host stores `config.json` and `results.json` under `$DSH_HOME/cache/dsh-go-api-balance/` with mode `0600`. Editing never pre-fills the key, custom headers or body. Old backups may contain credentials. See [SECURITY.md](SECURITY.md).

To install the published package, run `dsh plugin --profile web add dsh-go-api-balance`. To verify a source checkout, use the following commands. The panel check uses mock requests and accepts a kit path via `DSH_GO_PLUGIN_KIT`.

```sh
npm test
npm run check:panels
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" . --load
```

MIT
