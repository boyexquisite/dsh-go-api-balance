# dsh-go-api-balance · v1 实现规格（契约）

> 历史说明：§1–§10 是 v1 契约，其中 `maskSecret`/`providerToDraft`/`stripEnabled`/`rawPreview`/`queryProvider`/`queryAll`/`PRESETS` 等 API 已在 0.7.x 删除；现行实现以 `lib/` 与 §11 之后的版本记录为准。

> 目标：DSH Go 手机 App 原生面板「API 余额」。面板里可添加/编辑任意「服务」（地址 + 鉴权 + 余额字段路径），
> 拉取并展示余额；内置 DeepSeek 官方与 new-api/one-api 中转两个模板，其余完全自定义。
> 凭证只写主机本地文件，不进模型上下文、不进日志、不上传。
>
> 本文是 core / ui 两条线共同遵守的契约。接口签名和字段名**不要改**；确需改动先发消息给 Lead。

## 0. 非目标（v1 不做）

- 不做网页版 / 桌面端插件（只做 dsh-go App 原生面板 + 状态条）。
- 不做余额历史曲线、消费趋势、告警、定时推送。
- 不做 OAuth、不解析网页 HTML（只认 JSON 接口）。
- 不读剪贴板、不读对话内容、不调模型；不依赖任何 npm 包（零运行时依赖）。

## 1. 目录与所有权

| 文件 | 负责人 | 说明 |
|---|---|---|
| `lib/extract.js` `lib/config.js` `lib/presets.js` `lib/query.js` | core | 数据层，纯函数 + fs/网络，可单测 |
| `test/config.test.js` `test/extract.test.js` `test/query.test.js` `test/presets.test.js` | core | `node --test` |
| `lib/format.js` `lib/view.js` `lib/index.js` | ui | 展示层、面板数据、注册与点按处理 |
| `test/view.test.js` `test/format.test.js` | ui | 结构/文案/上限测试 |
| `package.json` `cordis.patch.yml` `README*` `docs/` `scripts/` `.github/` | Lead | 清单与发布 |

- 只改自己负责的文件；不要动别人文件、不要动 `package.json`（改清单先告诉 Lead）。
- 语言：UI 文案中文为主、英文在 `words()` 里给一份；给用户看的报错必须是**人话中文**（不出现 `TypeError: fetch failed` 之类）。
- 代码风格：`export function` / `export const`，`type: module`，缩进 2 空格，单引号，无分号行尾（跟 token-usage 插件一致）。
- 测试用 `node:test` + `node:assert/strict`；网络全部通过注入的 `fetchImpl` mock，测试不联网、不写真实 `$DSH_HOME`（用临时目录）。

## 2. 存储（`lib/config.js`）

`$DSH_HOME` = `process.env.DSH_HOME`（非空）否则 `path.join(os.homedir(), '.dsh')`。

- 配置：`$DSH_HOME/cache/dsh-go-api-balance/config.json`
- 结果缓存：`$DSH_HOME/cache/dsh-go-api-balance/results.json`
- 两者都以 **0600** 权限、原子写（同目录临时文件 `fs.writeFile(tmp, data, {mode:0o600})` → `fs.rename`）。
- 目录不存在自动 `mkdir -p`（递归、`mode: 0o700`）。
- 配置读取失败（JSON 坏 / 版本不认）→ 改名备份为 `config.json.bad-<timestamp>`，返回默认配置，不抛给 UI。
- 导出：

```js
export const CONFIG_VERSION = 1
export const RESULTS_VERSION = 1

export function resolveHome(env = process.env)                 // string
export function configDir(home = resolveHome())                // string
export function configPath(home = resolveHome())               // string
export function resultsPath(home = resolveHome())              // string
export function defaultConfig()                                // Config
export function defaultSettings()                              // Settings
export function newProviderId(now = Date.now, rand = Math.random) // 'p_'+8 位 base36

export async function loadConfig(file = configPath())          // Promise<Config>
export async function saveConfig(config, file = configPath())  // Promise<void>，写前 normalize
export async function loadResults(file = resultsPath())        // Promise<{v:1, results:{}}>
export async function saveResults(results, file = resultsPath()) // Promise<void>

export function validateProvider(draft, { existing = null } = {})
// → { ok: true, provider } | { ok: false, errors: { [field]: '中文错误' } }
export function maskSecret(secret)                             // '••••' + 末 4 位；≤8 位时 '••••'
export function providerToDraft(provider)                      // form 用：secret 不带出来（见 §5）
```

### 2.1 Config

```js
{
  v: 1,
  providers: [Provider, ...],          // ≤ 24
  settings: {
    stripEnabled: true,                // 输入框上方状态条
    refreshOnOpen: true,               // 打开面板时自动刷新
    timeoutMs: 12000,                  // 单次请求超时，4000..30000
  }
}
```

### 2.2 Provider（存储结构，所有字段必存）

| 字段 | 类型 | 规则 / 默认 |
|---|---|---|
| `id` | string | `^p_[a-z0-9]{6,12}$`；新建时生成；编辑保留 |
| `name` | string | trim 后 1–24 字；必填 |
| `preset` | `'custom'\|'deepseek'\|'newapi'` | 默认 `custom` |
| `url` | string | 必填；**带密钥的请求只允许 https**（本机 localhost/127.0.0.1 可用 http），≤ 2048 字符 |
| `method` | `'GET'\|'POST'` | 默认 `GET` |
| `authType` | `'bearer'\|'header'\|'query'\|'cookie'\|'basic'\|'login'` | 默认 `bearer` |
| `secret` | string | 鉴权值；除 `cookie` 外 trim；≤ 2048；见下 |
| `secretHeader` | string | `authType=header` 时用；默认 `'X-API-Key'`，≤ 64 |
| `secretParam` | string | `authType=query` 时用；默认 `'key'`，≤ 64 |
| `username` | string | `basic` / `login` 必填；≤ 128 |
| `loginUrl` | string | `authType=login` 必填，https（本机回环可用 http）；≤ 2048 |
| `tokenPath` | string | `authType=login` 时取 token 的路径；默认 `'data.token'` |
| `tokenHeader` | string | `login` 取到 token 后放哪个头；默认 `'Authorization'`；值为 `tokenPrefix + token` |
| `tokenPrefix` | string | 默认 `'Bearer '`；≤ 32 |
| `headersText` | string | 额外请求头 JSON 文本；空串=无；≤ 4096；必须是 JSON 对象 |
| `bodyText` | string | POST 请求体 JSON 文本；空串=无；≤ 4096；必须是 JSON（对象/数组） |
| `balancePath` | string | 必填，JSON 取值路径（§4） |
| `currencyPath` | string | 可选；取币种代码（如 `CNY`） |
| `detailPaths` | `[{label,path,kind?}]` | ≤ 6 项；label 1–20 字；path 合法（§4 表达式）；kind 可选 `money`/`count`/`text`/`date` |
| `extraUrl` | string | 可选；附加信息请求（如 new-api 订阅），https（本机回环可用 http），≤ 512 |
| `extraFields` | `[{label,path,kind?}]` | ≤ 4 项；path 用 §4 表达式；kind 同上 |
| `divisor` | number | > 0；默认 1；0.000001..1e12 |
| `multiplier` | number | > 0；默认 1；0.000001..1e12 |
| `symbol` | string | 显示货币符号；≤ 8；默认 `'¥'`；可空 |
| `decimals` | integer | 0–4；默认 2 |
| `enabled` | boolean | 默认 true |

`validateProvider` 的规则：

- 未知字段丢弃（白名单重建对象）；数字字符串（表单来的）转 number；`decimals` 取整。
- `secret` 规则：
  - `bearer` / `header` / `query` / `cookie` / `basic`（password）：新建必填；编辑时若 `existing` 存在且传入的 `secret` 为**空串**，沿用 `existing.secret`（表单「留空=不改」）。
  - `login`：password 同上；另须 `username`、`loginUrl`。
  - `cookie` 允许 `;` `=` 等字符，只 trim 两端空白。
- 错误信息中文（示例）：`'请填名称'` `'地址要以 http:// 或 https:// 开头'` `'请填密钥/令牌'` `'余额字段路径不合法'` `'额外请求头要是 JSON 对象'` `'超时时间要在 4–30 秒之间'`。
- `maskSecret('sk-abcdef123456')` → `'••••3456'`；长度 ≤ 8 → `'••••'`。
- `providerToDraft(provider)` → 给表单的草稿：复制全部字段，但 `secret: ''`，另加 `secretSet: true`（UI 据此决定密钥框 placeholder 和是否必填）。

### 2.3 Results 缓存

```js
{ v: 1, results: { [providerId]: Result } }
```

读取时丢弃坏项；写失败不抛给 UI（缓存是加速，不是真相）。

## 3. Result（运行时，`lib/query.js`）

```js
{
  id: string,
  ok: boolean,
  balance: number | null,        // 原始数值（未乘除），失败为 null
  currency: string,              // currencyPath 取到的，或 provider.symbol
  symbol: string,
  decimals: number,
  details: [{ label: string, value: number|string|null }],  // 按 detailPaths 取，取不到 null
  usage: [{ label: string, value: number }],                // 用量（v1.1+），失败空数组
  extra: [{ label: string, value: number, kind: string }],  // 附加信息（v2.0），失败空数组
  unit: { divisor, multiplier, symbol, decimals } | null,   // 站点自动单位（v1.7+）
  rawPreview: string | null,     // 仅 preview=true 时给，JSON 文本，≤ 8192 字符
  error: string | null,          // 中文人话
  fetchedAt: number,             // epoch ms
}
```

`formatAmount(provider, value)`（在 `lib/format.js`，UI 线）→ 显示文本：`symbol` + 千分位 + `decimals` 位小数；`symbol` 为空则纯数字；非有限值返回 `'—'`。

## 4. 路径语法（`lib/extract.js`）

- 支持点号与下标：`data.quota`、`balance_infos[0].total_balance`、`a[1].b`。
- 允许前缀 `$.`（去掉）。数组下标只能是非负整数。路径 ≤ 256 字符。
- `getByPath(obj, path)` → 命中返回值（可能是 `null`），未命中/非法返回 `undefined`；**不抛异常**。
- `validatePath(path)` → boolean（合法：`^[A-Za-z_$][\w$]*(\[\d+\]|\.[A-Za-z_$][\w$]*)*$`，允许 `$.` 前缀）。
- `pickNumber(value)` → 数字或 null：`number` 有限值直接要；字符串 trim 后能 `Number()` 且有限；否则 null。
- **表达式（v2.0）**：`isExpression(path)` 判断是否含 `+`/`-`；`validateExpression(path)` 校验；`evalExpression(obj, expr)` 对「路径 ± 路径」求值（路径支持 `[]` 通配求和，数字字符串也认）。任一操作数取不到 → `null`。不使用 `eval`。

## 5. 取数（`lib/query.js`）

```js
export function createRunner({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  defaultTimeoutMs = 12000,
} = {}) // → { queryProvider, queryAll, clearTokenCache }

export async function queryProvider(provider, { signal, timeoutMs, preview = false } = {})
// → Promise<Result>；绝不抛异常，所有失败都落到 Result.ok=false + error

export async function queryAll(providers, { signal, timeoutMs, preview = false, limit = 3 } = {})
// → Promise<Result[]>；按传入顺序返回；并发 ≤ limit；单家失败不影响别家
```

- 请求构造：
  - `url` 按 `authType` 拼鉴权：`query` 用 `?<secretParam>=<secret>`（URLSearchParams 合并，注意保留已有 query）。
  - 请求头：先 `headersText` 里头的 JSON 对象，再按 `authType` 覆盖：`bearer` → `Authorization: Bearer <secret>`；`header` → `<secretHeader>: <secret>`；`cookie` → `Cookie: <secret>`；`basic` → `Authorization: Basic base64(user:pass)`（UTF-8 安全）；`login` → `<tokenHeader>: <tokenPrefix><token>`。
  - `method === 'POST'` 且 `bodyText` 非空：body=bodyText，若用户没显式给 `Content-Type` 则 `application/json`。
  - 一律带 `Accept: application/json`（用户显式给就以用户为准）。
- 超时：用 `AbortController` + 定时器（`timeoutMs`）；外部 `signal` 也接（任一触发即取消），完成后清定时器。绝不留下悬挂 timer。
- 响应：读文本（≤ 256 KiB，超了截断）；非 2xx 映射成中文错误；JSON 解析失败 → `'返回的不是 JSON'`；`balancePath` 取不到 → `'解析不到余额字段，检查取值路径'`；数值解析失败 → `'余额不是数字'`。
- HTTP 映射：401 `'密钥或令牌无效'`、403 `'没有权限访问这个接口'`、404 `'接口不存在，检查地址'`、429 `'请求太频繁，稍后再试'`、5xx `'对方服务出错（HTTP n）'`、网络异常 `'连不上接口，检查地址或网络'`、超时 `'请求超时'`、取消 `'已取消'`。
- `currency`：`currencyPath` 命中且是字符串则用；否则用 `provider.symbol`。
- `details`：每条 `detailPaths` 取值，取不到 `null`；表达式路径用 `evalExpression`。
- `extra`（v2.0）：`extraUrl` 非空且 `extraFields` 非空时，用同一鉴权再发一次 GET（`{...}` 占位符照常替换），按 `extraFields` 求值；失败/非 2xx/无字段一律静默返回 `[]`，不影响 `ok`/`error`。
- `login` 鉴权：token 缓存在 runner 内 `Map`（key=provider.id+loginUrl+username）；没有缓存则 POST `loginUrl`（JSON `{username,password}`，`Content-Type: application/json`），必须 2xx 且 `tokenPath` 取到非空字符串，否则 `'登录失败，检查账号密码'`；主请求返回 401/403 时清缓存重试一次。
- `balance`：`pickNumber(getByPath(json, balancePath))`；`null` → 失败。
- `rawPreview`：仅 `preview` 时给，`JSON.stringify(json)` 截前 8192 字符。
- `fetchedAt` 用注入的 `now()`。

## 6. 模板（`lib/presets.js`）

```js
export const PRESETS = [
  { id: 'deepseek', label: 'DeepSeek 官方' },
  { id: 'newapi', label: 'new-api 中转' },
  { id: 'oneapi', label: 'one-api 中转（旧站）' },
  { id: 'kimi', label: 'Kimi / Moonshot' },
  { id: 'mimo', label: '小米 MiMo' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'openai-cost', label: 'OpenAI 花费' },
  { id: 'anthropic-cost', label: 'Claude 花费' },
  { id: 'opencode-go', label: 'OpenCode Go（订阅）' },
  { id: 'commandcode', label: 'Command Code（订阅）' },
]
export function presetDraft(presetId, { base = '', token = '', rate = 1 } = {})
// → 表单草稿（含 preset、name、url、authType、balancePath、currencyPath、detailPaths、
//    divisor、multiplier、symbol、decimals；secret/username 由用户填）
export function presetOptions() // → [{ label, value }] 给 UI 选项（含 custom「自定义」）
```

- `deepseek`：`https://api.deepseek.com/user/balance`，GET，bearer，`balancePath='balance_infos[0].total_balance'`，`currencyPath='balance_infos[0].currency'`，明细 `充值余额 balance_infos[0].topped_up_balance`、`赠送余额 balance_infos[0].granted_balance`，`symbol='¥'`，`decimals=2`，name=`'DeepSeek'`。
- `newapi`：`base` 去掉尾部 `/` 后拼 `/api/user/self`（base 空则留空让用户填），GET，bearer，`balancePath='data.quota'`，`divisor=500000`，`multiplier=rate`（默认 1），`symbol='¥'`，`decimals=2`，`autoUnit=true`，name=`'new-api 中转'`，明细 `已用额度 data.used_quota`，用量 `/api/data/self`（`{7d}`/`{now}`），附加信息 `/api/subscription/self`（订阅剩余/总量/已用/到期）。
- `oneapi`：同上余额；用量走 `/api/user/dashboard`（固定近 7 天，`prompt_tokens + completion_tokens` 与 `request_count`），没有附加信息。
- `mimo`：余额 `balance_infos[0].cash_balance + balance_infos[0].gift_balance`（不含授信），明细现金/赠送/冻结/授信可用。
- `custom`：全空白草稿（`preset='custom'`, `symbol='¥'`, `decimals=2`, `divisor=1`, `multiplier=1`）。

## 7. 展示层（`lib/view.js` + `lib/format.js` + `lib/index.js`）

> recon（docs/recon.md）确认的平台事实，按此实现：
> - 视图根节点 `v: 2`、`accent: 'app'`；清单 `dshGo.v` 仍为 `1`；**不写 `minApp`**；
>   老 App 用 `caps.components` 判断，缺 `form`/`textField` 等时退成 v1 只读摘要 + 升级提示。
> - `options` 组件上限 8 项，**服务列表用 `list` 行内 action**（`items` 绑 `data.rows`，行里放 `action:{id:'select',args:{id}}`）。
> - `panel` 的 `actions` 支持延后效果；`pending.label ≤16 字`、`timeoutMs=30000`；延后结果只能用 `patch`/`toast`/`copy`/`insert`。
> - patch 是 RFC 7386（数组整体替换、`null` 删除、≤16 KiB），数据整份 ≤32 KiB；**数据对象每次都传新对象**。
> - 面板 GET 最多等 1 秒首帧：`data()` 先同步 emit 缓存，再后台刷新；`strip` 的 data 常驻，**只读缓存、绝不联网**。
> - 结构随状态变化（表单展开/收起、测试结果、删除确认）时，视图函数闭包读状态，状态变后调 `ctx.dshGo.refresh('balance')`。

- 面板结构（自上而下，条件块按状态出现）：
  1. 总余额 `metric`（值 `data.total.text`，caption `data.total.caption`；没有可汇总值为 `'—'`）。
  2. 一行 `actions`：刷新、添加服务。
  3. 服务列表 `list`（`items: {$:'data.rows'}`）：行 = `{ title, subtitle, trailing, tone, action:{id:'select',args:{id}} }`；没有服务时用一行 `emptyState`/`callout` 引导添加。
  4. 选中服务：`keyValue`（`data.detail.rows`）+ `callout`（`data.detail.error`）+ `actions`「编辑 / 删除」。
  5. 删除确认（`data.confirmDelete` 存在时）：`callout` + `confirm`（动作 `delete`，`event.value.confirmed`）。
  6. 测试结果（`data.test` 存在时）：`codeBlock`（`data.test.raw`）+ `actions`「关闭」。
  7. 服务表单（`data.formOpen` 时）：`form`（提交动作 `save`）内放 `tabs` 三组：基本信息 / 鉴权 / 字段与显示；表单外「取消」动作。
- 表单字段（`bind` 全部为 `data.form.<字段>`，同一视图内不重复）：
  `preset`(select 3 项) `name` `url` `method`(select) `authType`(select 6 项) `secret` `secretHeader` `secretParam` `username` `loginUrl` `tokenPath` `tokenHeader` `tokenPrefix` `balancePath` `currencyPath` `detailText`（每行 `标签=路径`）`divisor`(number) `multiplier`(number) `symbol` `decimals`(stepper 0..4) `headersText`(multiline) `bodyText`(multiline) `enabled`(toggle)。
- **4 KiB 提交预算**（App 硬上限）：视图 `maxLength` 见 `FORM_LIMITS`（v0.3.0：url 380、loginUrl 260、secret 600、headersText/bodyText 180、detailText 280、usageUrl 280、extraUrl 240、extraFieldsText 100 等）；单测按最坏情况填满断言 `Buffer.byteLength(JSON.stringify(values)) < 4096`。core 校验仍按 §2 接受文件里更长的值。
- 视图预算：整树 JSON ≤32 KiB、节点 ≤120、深度 ≤8、单个 `stack`/`row` 直接孩子 ≤32、`tabs` ≤8 项、`list` ≤50 行、`keyValue` ≤24 项、`actions` ≤4 个。
- `select` 动作：`event.value.id` → 设为 `selectedId`，清 `test`/`confirmDelete`，`patch` 数据（或 emit）并 `refresh` 视图（结构可能变化）。
- `refresh`：延后效果，`queryAll(enabled,{signal})` → 写 `results`、`saveResults`、更新数据、`toast '已更新 N 家'`；`signal.aborted` 立即返回 `{}`。
- `test`：延后效果，`queryProvider(selected,{preview:true})`；**先把 `rawPreview` 里的 `provider.secret` / `username` 原文替换成 `'••••'` 再 patch**；`toast` 不带密钥/URL query。
- `add` / `edit`：`formOpen=true` + 填 `data.form`（`edit` 用 `providerToDraft`，secret 留空、`secretSet=true`），`refresh`。`form-cancel`：`formOpen=false`，`refresh`。
- `save`：从 `event.value.values` 按完整 bind 路径取字段（key 形如 `'data.form.name'`），以当前 form 草稿为底组装 draft，`validateProvider(draft,{existing})`；失败 `toast` 第一条中文错误；成功 upsert + `saveConfig` + `selectedId=id` + `formOpen=false` + `refresh` + `toast '已保存'`。
- `preset`：`select` 的 `onChange`（`{bind,value}`，250ms 合并，只能返回 patch/refresh）或独立动作填模板字段；保留已填的 name/url 不覆盖（除非为空）。
- `delete`：`confirm` 组件（`confirmDelete` 状态）→ `event.value.confirmed` 为 true 才删；删后清状态、`saveConfig`、`refresh`、`toast '已删除'`。
- 状态条：`{ text, icon: 'wallet' }`，≤24 字，例如 `'余额 ¥1,234 · 3 家'`；`stripEnabled=false` 或没有结果 → `{ text: '' }`。
- 文案：中文优先，`words(locale)` 给英文；`locale` 取 `caps.locale`（`startsWith('en')`）。
- `apply(ctx, options = {})`：`options.home/fetchImpl/now` 透传（测试用），见 §7.1。

## 8. 安全与隐私

- `secret` 只出现在存储文件、请求头、内存；**不写日志、不发模型、不放进视图/数据/效果文本**。
- 面板与表单**不回显任何密钥**：`data.form.secret` 恒为空串；编辑时只给 `secretSet:true`（视图 placeholder「已保存，留空不改」）；不把 `maskSecret` 结果放进数据/视图（README 只写「不显示密钥」）。
- `rawPreview`：只在用户点「测试」后出现，≤8192 字符；patch 前把 `provider.secret`、`username` 的原文替换成 `'••••'`（含 `Bearer <token>` 里的 token 子串）。
- 错误文案/URL/toast 不得带 query 里的密钥；`authType=query` 的 URL 不进任何 UI 文本。
- 不在插件加载时联网；只在打开面板/点按后取数；`strip` 不联网。
- 不读 `$DSH_HOME/sessions`、不读对话内容、不读剪贴板。
- 配置目录 0700、文件 0600、原子写（§2）。

## 9. 测试要求

- core：路径解析、校验规则（逐字段非法/边界）、配置读写 0600 + 原子性 + 坏文件恢复、results 缓存、鉴权构造（6 种）、HTTP 错误映射、超时/取消、登录缓存与 401 重试、数值换算、预览截断。
- ui：`panelView` 的绑定路径必须都在 `panelData` 产出的数据里；面板字节/节点数上限；`formatAmount` 千分位/小数/符号/异常值；状态条 24 字上限；中英文案 key 齐全。
- 全部用 `node --test test/*.test.js` 跑；测试不联网。
- 总测试数目标 ≥ 60。

## 10. 验收

- `npm test` 全绿。
- `node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load` 无 error。
- Lead 装到本机 `dsh plugin --profile web add .` 后，App 面板能打开、能加服务、能查到余额。

## 11. v1.1：每家服务的「用量」（API usage）

> 哥哥 2026-11-13 追加要求：余额面板里显示每家服务自己的用量（Token 数/请求数）。
> DeepSeek 官方 API 只有余额、没有用量接口，**本期只给中转站/自定义服务加**，DeepSeek 保持余额。

### 11.1 Provider 新增可选字段（全部可空；空 = 不查用量）

| 字段 | 类型 | 规则 / 默认 |
|---|---|---|
| `usageUrl` | string | ≤512（表单 maxLength 300）；`http(s)` 开头；支持占位符 `{now}`（当前 epoch 秒）、`{today}`（本地当天 00:00 epoch 秒）、`{7d}`（now-7×86400） |
| `usageMethod` | `'GET'\|'POST'` | 默认 `GET` |
| `usageArrayPath` | string | ≤120（表单 40）；JSON 路径；空 = 先对整份 JSON 求表达式（支持 `[]` 与 +/−），取不到再按旧版自动找数组（顶层数组 → `data` 数组 → 第一个数组） |
| `usageFields` | `[{label, path}]` | ≤4 项；label 1–20 字；path 合法；对数组每项按 path 取数**求和**，标量则直接取 |
| `usageScale` | boolean | 默认 false；true = 数值按 provider 的 divisor/multiplier/symbol 格式化（额度类），false = 原始计数（Token/请求数） |
| `usageFieldsText` | 仅表单用（不落盘） | 每行 `标签=路径`，最多 4 行；保存时解析成 `usageFields` |
| `usageHeadersText` | 暂不做（v1.1 不新增独立鉴权；用量请求复用 provider 鉴权） | — |

校验：填了 `usageUrl` 就必须至少 1 个 `usageFields`，否则中文报错「填了用量地址就要填用量字段」；
`usageUrl` 非空时按 http(s) 校验，其余不填即忽略。

### 11.2 取数（`lib/query.js`）

- `queryProvider` 在余额请求完成后（余额成功或失败都行）若 `usageUrl` 非空，再发一次用量请求：
  - URL 占位符替换（本地时区）；鉴权与余额请求相同（Bearer/Header/Query/Cookie/Basic/Login token 缓存复用）。
  - JSON 解析后按 §11.1 取数组、逐字段求和；取不到/非数字 → 该字段省略。
  - 用量失败（HTTP/网络/解析）**不污染 Result**：`usage = []`，不写 error、不上抛；超时/取消同样静默。
  - 每次请求都独立超时（同一 timeoutMs）。
- Result 新增 `usage: [{ label, value }]`（value 有限数字；≤4 项；失败为空数组）。
- 新增导出 `resolveUsageUrl(provider, now)`（纯函数，测试用）：替换占位符。

### 11.3 模板（`lib/presets.js`）

- `newapi` 追加：
  - `usageUrl = '<base>/api/data/self?start_timestamp={7d}&end_timestamp={now}&default_time=day'`
  - `usageArrayPath = 'data'`
  - `usageFields = [{label:'近7天 Token', path:'token_used'}, {label:'近7天 请求', path:'count'}]`
  - `usageScale = false`
  - 实测 STA1N：34 条桶求和 = Token 1554060713、请求 6837（2026-11-13 验证）。
- `deepseek` / `custom`：不填 usage（空）。

### 11.4 展示（`lib/view.js` / `lib/format.js` / `lib/index.js`）

- 列表行副标题：`成功 · 09:25 · 近7天 Token 1.55亿 · 近7天 请求 6,837`——把 `result.usage` 的 `text` 用 ` · ` 拼在状态/时间后面，最多 2 项、整行 ≤ 60 字（超出截断加 `…`）；没有 usage 时保持现状。
- 用量数值格式（`lib/format.js` 新增 `formatUsage(provider, field)`）：
  - `usageScale=true` → `formatAmount(provider, value)`；
  - 否则 → 原始计数千分位；≥1e8 用「亿」、≥1e4 用「万」（英文用 B/M/K），保留 1 位小数。
- 表单新增第 4 个页签「用量」：`usageUrl`、`usageArrayPath`、`usageFieldsText`（multiline）、`usageScale`（toggle）；不改变其它页签。
- 表单 maxLength 相应收紧（保证最坏提交 <4096B）：`url 400`、`loginUrl 300`、`secret 600`、`username 80`、`tokenPath 80`、`tokenHeader 48`、`tokenPrefix 24`、`secretHeader 48`、`secretParam 48`、`balancePath 100`、`currencyPath 80`、`headersText 200`、`bodyText 200`、`detailText 300`、`usageUrl 300`、`usageArrayPath 40`、`usageFieldsText 120`；单测按最坏情况填满断言 <4096。
- `lib/index.js` 的 `save`：`usageFieldsText` 解析（每行 `标签=路径`，≤4）写入 `usageFields`；其余字段按现有逻辑透传。
- 详情区块不变（仍只放 `result.details`）；错误/预算/v1 降级不变。

## 12. v1.2：模板向导（表单「不知道怎么填」的解法）

> 哥哥 2026-11-13 反馈：字段太多、JSON 路径不知道咋填。改成**先选服务类型，再只填关键项**；
> 高级字段只在「自定义」里出现，且收进「高级」页签。core（config/query/presets）不改。

### 12.1 添加入口

- 「添加服务」不再直接开大表单，先进入「选择服务类型」：`list` 三行（`action:{id:'choose-template',args:{preset}}`）：
  - `DeepSeek 官方` —— 副标题「只填 API Key，余额自动读」
  - `new-api / one-api 中转` —— 副标题「填站点地址和访问令牌，余额/用量自动读」
  - `自定义` —— 副标题「自己的接口，需要填地址和字段路径」
- 选完才出对应表单；表单上方给一行 caption 写明自动配置了什么（如「自动：/user/balance · 只显示余额」）。
- 面板状态新增 `pickTemplate: boolean`；`add` → `pickTemplate=true`；`choose-template` → `form = presetDraft(preset)`、`pickTemplate=false`、`formOpen=true`；`form-cancel` 清两者。

### 12.2 模板表单（只显示关键字段）

- **DeepSeek**：名称（默认「DeepSeek」）、密钥（`secret`，编辑时留空=不改，placeholder「已保存，留空不改」）。其它字段全部隐藏，保存时由模板固定（url/路径/明细）。
- **new-api / one-api**：名称（默认「new-api 中转」）、站点地址（表单字段 `siteBase`，如 `https://sta1n.ai`）、访问令牌（`secret`）、货币符号（`symbol`，默认 ¥）、乘数（`multiplier`，默认 1；说明「额度 ÷500000 × 乘数」）。隐藏 url/usage 路径。
  - 保存时 `siteBase` 必填 http(s)；`url = siteBase + '/api/user/self'`；`usageUrl = siteBase + '/api/data/self?start_timestamp={7d}&end_timestamp={now}&default_time=day'`；`usageArrayPath='data'`；`usageFields` 用模板默认（`近7天 Token=token_used`、`近7天 请求=count`）；`usageScale=false`。
  - 编辑已有 newapi 服务：从 `provider.url` 反推 siteBase（去掉 `/api/user/self`；去不掉就原样显示，用户可改）。
- **自定义**：两页签 `常用` / `高级`：
  - 常用：名称、地址、方法、鉴权方式、密钥（及该鉴权需要的 username/header 名/param 名/登录地址等）、余额字段路径（必填，hint「点保存后可回来改；或按原始 JSON 对照」）、货币符号。
  - 高级：币种路径、明细字段、除数、乘数、小数位、额外请求头、请求体、用量地址、用量数组路径、用量字段、用量换算开关。
  - 保持现有表单上限与 4 KiB 断言；`usageFieldsText` 解析逻辑不变。

### 12.3 交互细节

- `siteBase` 是表单专用字段（不落盘），`panelData.form` 里带 `siteBase`；`providerForm` 反推；`emptyForm` 置空。
- `save`：按 `base.preset` 分支（deepseek/newapi/custom）组装 draft 后走现有 `validateProvider`；模板分支里若名称为空用默认名。
- 保存成功后自动触发一次后台刷新（`startBackgroundRefresh()` 风格），不用用户再点「刷新」。
- 移除表单里的「内置模板」select 与 `preset` onChange 动作（避免 patch 不刷新可见值的坑）；模板只能在添加时选。
- 视图预算、绑定路径、v1 降级、删除确认、测试动作等其余行为不变；tests 同步更新。

## 13. v1.3：new-api 站点地址容错（接入地址也能用）

> 哥哥 2026-11-13 实测：站点地址填了 OpenAI 兼容的「接入地址」`https://sta1n.ai/v1`，
> 插件拼成 `https://sta1n.ai/v1/api/user/self` → 404「接口不存在」。
> 站点后台接口在**站点根**下（`/api/user/self`、`/api/data/self`），所以要容错归一化。

- 新增纯函数 `normalizeSiteBase(input)`：
  1. trim、去掉末尾多余的 `/`；
  2. 若以 `/api/user/self` 或 `/api/data/self` 等已知后台路径结尾 → 先剥掉该后缀（用户可能直接粘了完整接口地址）；
  3. 若以 `/v1` 或 `/v1/...` 结尾（OpenAI 兼容接入地址）→ 去掉最后的 `/v1`；
  4. 仍保留用户可能自带的子路径（如反代 `https://host/newapi`），只做上面的确定性剥离；
  5. 返回去掉尾部 `/` 的字符串；不合法（非 http(s)）交给现有校验报错。
- `newapi` 保存：`base = normalizeSiteBase(siteBase)`，`url = base + '/api/user/self'`，`usageUrl = base + '/api/data/self?start_timestamp={7d}&end_timestamp={now}&default_time=day'`。
- 编辑已有 newapi 服务：`siteBaseOf(provider.url)` = 先剥 `/api/user/self` / `/api/data/self` 后缀，再 `normalizeSiteBase`（所以之前存错的 `https://sta1n.ai/v1/...` 打开编辑会显示 `https://sta1n.ai`，保存即修正）。
- 表单 caption 文案改成提示：「填站点根地址，或 OpenAI 接入地址（含 /v1 也行，会自动去掉）」。
- 单元测试：`normalizeSiteBase` 各种输入（带/不带尾斜杠、`/v1`、`/v1/`、完整后台地址、带反代子路径、非法值不抛），以及保存分支与编辑反推；测试宿主集成里用 `https://sta1n.ai/v1` 作为站点地址保存后，provider.url 必须是 `https://sta1n.ai/api/user/self`。

## 14. v1.4：一家一块的卡片式面板（去掉总余额）

> 哥哥 2026-11-13 真机反馈：不要列表 + 选中详情的形态，要「一家一块」；不要总余额，
> 因为不同站货币不同、相加是错的（¥ + 🍪 混算）。状态条同理去掉总余额。

### 14.1 面板结构（v2）

- **删除总余额 metric**，删除列表 + 选中详情 + 选中操作的结构。
- 根 stack 里：空状态 / 每家一张卡片（按 `state.config.providers` 顺序，视图构建时按数量生成静态卡片）→ 测试结果块（有 test 时）→ 添加服务向导（pickTemplate）/ 表单（formOpen）→ 最底部 actions [刷新, 添加服务]。
- 每家卡片（stack，`style:{card:'surface',padding:'M',gap:'S'}`）：
  - 名称（text，`size:'subtitle'`、`weight:'semibold'`）；
  - 余额（text，`size:'title'`、`weight:'bold'`，绑定 `data.cards.<i>.balance`）；
  - 用量行（text，`size:'caption'`、`color:'gray'`，`data.cards.<i>.usage`，可空）；
  - 状态行（text，`size:'caption'`、`data.cards.<i>.status`，如「成功 · 09:55」）；
  - 失败时：`callout tone:'bad'`（`data.cards.<i>.error`）；
  - 底部小按钮一行（`grid columns:2`，每格一个单项 `actions`）：「编辑」「删除」；`preset='custom'` 的服务多一个「测试」（`grid columns:3`）。
  - 删除确认：`state.confirmDelete` 指向这家时，卡片里改为 `callout`（「确认删除 X？」）+ `grid columns:2`：[确认删除] [取消]。
- 卡片里的动作直接带静态 args（视图构建时知道 provider id）：`{id:'edit',args:{id}}`、`{id:'delete',args:{id}}`、`{id:'test',args:{id}}`；确认删除用 `{id:'delete',args:{id,confirm:true}}`，取消用 `{id:'delete-cancel',args:{id}}`。
- 动作 handler 从 `event.value.id` 取 provider，不再依赖 selectedId；删除 `select` 动作与选中详情逻辑。
- `data.cards.<i>` 由 panelData 生成（与 providers 同序）：`{ name, balance, usage, status, error }`；`usage` = 前 2 个 usage 项 `label text` 用 ` · ` 拼接（超过截断）；`status` = `成功/失败/未查询 · HH:mm`。
- `strip`：不再显示总余额，`stripData` 返回 `{text:''}`（先隐藏；以后要再加别的口径）。
- 视图预算、向导/模板表单、自定义常用/高级、自动刷新、绑定路径、v1 降级（仍是只读列表摘要，不搞卡片）保持。
- tests 同步更新（卡片数量/绑定路径、无 metric、动作 args、确认删除、strip 空、预算）。

## 15. v1.5：卡片操作改成「胶囊」一行（App 按钮排不下一行的问题）

> 真机事实（App 源码确认）：视图 v2 里 `actions`/`confirm`/`grid`/`row` 的多列布局都有
> 「每个格子至少 136dp × 字号缩放」的下限；插件面板在手机上内容宽约 250dp，两个按钮永远排不下一行，
> 只能上下两个通栏大按钮。**input 组件（chips/segmented）不受这个下限限制**：面板里 v2 视图整体包在
> PluginControlsScope 里，带 bind 的 input 可直接编辑、onChange 可以返回 patch/refresh。
> 所以卡片操作行改用 `chips`，真正一行、更小。

- 卡片里删掉 `grid` + `actions` 操作行，改为一个 `chips`：
  - `label: '服务操作'`，`bind: 'data.cardChoice<i>'`（i 为卡片序，i=0..n-1，每个视图内唯一）；
  - `options: [{label:'编辑',value:'edit'}, {label:'删除',value:'delete'}]`；
  - `onChange: {id:'card-action', args:{id: <providerId>}}`。
- `panelData` 增加 `cardChoice0..cardChoice<n>`（恒为 null，供 chips 初始无选中；handler 之后由 patch 复位）。
- `card-action` handler（从 `event.value` 取 `value` 与 `id`）：
  - `edit` → 打开编辑表单（同现在的 edit 行为），返回 `patch + refresh`；
  - `delete` → 设 `confirmDelete={id}`，返回 `patch + refresh`（下一帧卡片显示确认）；
  - 其它忽略。
- 删除确认沿用：确认时卡片内 `callout` + `confirm`（`delete`，`event.value.confirmed`）；确认/取消逻辑不变。
- `formOpen === true` 时**卡片不渲染 chips**（省视图输入名额：面板每视图最多 32 个 input，表单本身约 27 个）。
- 移除卡片上的「测试」按钮与 `testView` 结果块（没有入口了）；`test` 动作保留在 handler 里也可以，但视图不再展示。
- 面板数据里的 chips 复位：panelData 始终带 `cardChoice<i>: null`；handler 返回的 patch 用 panelData 整份数据，App 的 draft 在 invoke 成功后是 clean，remote 变了会自动清掉草稿。
- 其余（卡片内容/状态、向导、模板表单、自动刷新、v1 降级、预算、4KiB 断言）不变。
- tests 同步：卡片 chips 结构/绑定路径（writable 路径也要在 panelData 里）、card-action 两个分支、确认删除、formOpen 时无 chips、输入字段数 ≤32、视图预算、strip 空。

## 16. v1.6：卡片右上角「≡」菜单（编辑/删除收进菜单）

> 哥哥要卡片右上角一个「三杠」菜单，把编辑/删除收进去。App 插件视图没有图标按钮/菜单组件，
> 也没有能右对齐的独立小按钮（actions/grid/row 都被 136dp × 字号缩放的下限卡住）。
> 可行做法：用 `list` 单行做卡片标题行——`title=服务名`、`trailing='≡'`、行 action 打开菜单，
> 右侧天然有箭头；菜单本身用 `list` 行（原生菜单观感）。整行可点，视觉上就是右上角的三杠。

- 卡片结构改为：
  1. `list`（单行）：`title`=服务名（静态，视图构建时取；改名后 save 会 refresh），`trailing='≡'`，`action:{id:'card-menu',args:{id}}`；
  2. 余额（text，title bold，绑 `data.cards.<i>.balance`）；
  3. 用量行（caption gray，绑 `data.cards.<i>.usage`，可空）；
  4. 状态行（caption，绑 `data.cards.<i>.status`）；
  5. 失败 callout（绑 error）。
- `state.menuId === provider.id` 时，卡片里追加菜单 `list`：
  - `{title:'编辑', action:{id:'card-edit',args:{id}}}`；
  - `{title:'删除', tone:'bad', action:{id:'card-delete',args:{id}}}`。
- `state.confirmDelete === provider.id` 时，菜单替换为确认 `list`：
  - `{title:'确认删除？', tone:'bad', action:{id:'card-delete-confirm',args:{id}}}`；
  - `{title:'取消', action:{id:'card-delete-cancel',args:{id}}}`。
- index handler：
  - `card-menu`：切换 menuId（同 id 再点关闭）、清 confirmDelete；返回 patch+refresh；
  - `card-edit`：打开编辑表单、清 menuId；patch+refresh；
  - `card-delete`：设 confirmDelete、清 menuId；patch+refresh；
  - `card-delete-confirm`：走现有删除逻辑（saveConfig/清 results/toast）并清状态；patch+refresh+toast；
  - `card-delete-cancel`：清 confirmDelete；patch+refresh。
- 移除 v1.5 的 chips 操作行、`cardChoice*`/`cardConfirm*` 数据和 `card-action`/`card-confirm` 动作。
- `formOpen===true` 时卡片标题行不渲染 action（不可点菜单），menuId 清空。
- 其余（余额/用量/状态展示、向导、模板表单、自动刷新、strip 空、v1 只读降级、预算）不变；tests 同步。

## 17. v1.7：站点货币自动识别 + 用量改成大号指标

> 哥哥 2026-11-13：①「单位有问题」（STA1N 显示 ¥，但站点货币是 🍪）；②「参考 Token 用量插件，把每块的用量不要弄那么小」。
> 站点后台 `/api/status` 是公开接口，带 `quota_per_unit` / `quota_display_type` / `custom_currency_symbol` /
> `custom_currency_exchange_rate` / `usd_exchange_rate`，可以自动识别货币单位，不用手填符号/乘数。

### 17.1 core：自动单位（`lib/query.js`、`lib/config.js`、`lib/presets.js`）

- Provider 新增 `autoUnit: boolean`（默认 false；`newapi` 预设默认 true）。`providerToDraft` 带出。
- `resolveUnit(provider, { signal, timeoutMs })`（导出，纯逻辑 + fetch）：
  - 从 `provider.url` 去掉 `/api/user/self` 得到站点根，GET `<根>/api/status`（公开、无鉴权、独立超时）；runner 内按站点根缓存 10 分钟。
  - 取 `data = json.data ?? json`；`qpu = Number(data.quota_per_unit) || 500000`。
  - `display_in_currency !== true` 或 `quota_display_type === 'TOKENS'` → `{ divisor:1, multiplier:1, symbol:'', decimals:0 }`；
  - `quota_display_type`：
    - `'USD'` → `{ divisor:qpu, multiplier:1, symbol:'$', decimals:2 }`
    - `'CNY'` → `{ divisor:qpu, multiplier:Number(data.usd_exchange_rate)||1, symbol:'¥', decimals:2 }`
    - `'CUSTOM'` → `{ divisor:qpu, multiplier:Number(data.custom_currency_exchange_rate)||1, symbol:String(data.custom_currency_symbol||''), decimals:2 }`
  - 其他/取不到 → null（失败静默，不污染 Result）。
- `queryProvider`：`provider.autoUnit && provider.preset === 'newapi'` 时先 `resolveUnit`，非空则 Result 增加 `unit`（否则 `unit:null`）。
- `Result.unit: { divisor, multiplier, symbol, decimals } | null`；换算仍由展示层做（balance 原始值不变）。
- 测试：CUSTOM/CNY/USD/TOKENS、缺字段回退、status 失败/超时/取消静默、缓存 10 分钟、非 newapi 不请求。

### 17.2 ui：用量大号指标 + 应用自动单位

- 卡片不再用 caption 小字显示用量；改为 `row` 里最多 2 个 `metric`（参考 Token 用量插件）：
  - 视图按 `provider.usageFields.length`（≤2）生成 metric 槽位：`label` 绑 `data.cards.<i>.usage0.label`、`value` 绑 `data.cards.<i>.usage0.value`（第二项 `usage1`）；
  - `panelData.cards[i].usage0/usage1 = { label, value } | null`；`value` 用 `formatUsage` 格式化（`usageScale` 时按有效单位）；
  - 两个 metric 并排在 `row` 里（metric 最小宽 96dp，两个 204dp < 卡片内容宽，可排下）；只有一个字段时单个 metric。
- 余额/明细/用量换算一律用「有效单位」：`result.unit ?? { divisor:provider.divisor, multiplier:provider.multiplier, symbol:provider.symbol, decimals:provider.decimals }`；`formatAmount`/`formatDetailValue`/`formatUsage` 接收有效单位对象。
- newapi 表单：新增 `autoUnit` toggle「自动识别站点货币（推荐）」，默认开；开启时隐藏「货币符号」「乘数」两个字段，关闭时显示（onChange 动作 `card`？→ `auto-unit`：翻 state.form.autoUnit 并 `patch+refresh`，视图重建显示/隐藏字段）。
- save 分支：`autoUnit` 落盘（表单没有该字段时用预设默认）。
- 旧配置（autoUnit 缺失）按 false 处理；真机验证后把他的 STA1N 配置 autoUnit 置 true。

## 18. v1.8：补 Kimi / 小米 MiMo 预设，one-api 单位兜底

> 调研结论（见 docs/research/*.md）：官方平台里可直接拿「余额」的国产/海外少，
> Kimi（Moonshot）和小米 MiMo 是官方文档干净、只需 API Key 的两家，先加为内置预设；
> one-api 的 `/api/status` 有 quota_per_unit + display_in_currency 但缺 quota_display_type，
> 按「display_in_currency=false → TOKENS，否则按 USD」兜底。

### 18.1 core

- `PRESETS` 增加两项（preset 枚举扩到 `custom|deepseek|newapi|kimi|mimo`）：
  - `kimi`（label「Kimi / Moonshot」）：`presetDraft('kimi', { region='cn', token })` →
    `region='cn'` → url `https://api.moonshot.cn/v1/users/me/balance`、symbol `¥`；
    `region='global'` → `https://api.moonshot.ai/v1/users/me/balance`、symbol `$`；
    bearer、`balancePath='data.available_balance'`、`currencyPath=''`、
    明细 `代金券=data.voucher_balance`、`现金=data.cash_balance`；divisor/multiplier=1、decimals=2、autoUnit=false。
  - `mimo`（label「小米 MiMo」）：url `https://api.xiaomimimo.com/v1/platform/balance`、bearer、
    `balancePath='balance_infos[0].total_available'`、`currencyPath='balance_infos[0].currency'`、
    明细 `现金=balance_infos[0].cash_balance`、`赠送=balance_infos[0].gift_balance`、`冻结=balance_infos[0].frozen_balance`；
    symbol `¥`、decimals=2、autoUnit=false。
  - `presetDraft` 的 region 参数放草稿字段 `region`（表单用，不落盘）。
- `resolveUnit`：`quota_display_type` 缺失或未知时不再直接 null——若 `display_in_currency === false` →
  `{1,1,'',0}`（TOKENS）；否则按 USD 兜底 `{divisor:qpu, multiplier:1, symbol:'$', decimals:2}`；status 请求失败仍 null。
- 测试：两个预设的 url/字段/symbol、region 切换、preset 枚举校验、resolveUnit 的新兜底分支。

### 18.2 ui

- 添加服务向导加两行：`Kimi / Moonshot`、`小米 MiMo`（副标题「只填 API Key」）。
- Kimi 模板表单：名称 + 区域 select（国内 .cn / 海外 .ai）+ API Key；保存按区域拼 url/symbol。
- MiMo 模板表单：名称 + API Key；保存固定 url/字段。
- `draftForm`/`save` 分支支持 kimi（region 参数）/mimo；其余保持。
- tests：向导行数/两套简表/保存分支/绑定路径/预算。

## 19. v1.9：OpenRouter / OpenAI·Claude 本月花费 / 中转站订阅额度

> 哥哥「都做吧」。需要给取数引擎补 4 个能力，再加 3 个预设 + newapi 订阅额度行。

### 19.1 core：引擎能力

1. **URL 占位符**（provider.url 与 usageUrl 都替换）：`{now}`、`{today}`、`{7d}`、`{month_start}`（本地时区 epoch 秒）；`{now_iso}`、`{today_iso}`、`{7d_iso}`、`{month_start_iso}`（RFC3339 UTC，如 `2026-11-01T00:00:00Z`）。本地时区用运行主机时区。
2. **嵌套数组求和**：内部 `sumPartsWithBudget(obj, parts)`（解析后的路径，见 `parseSumPath`）支持 `[]` 通配：`data[].results[].amount.value`，对命中的数值（含数字字符串）求和；对外统一走 `evalExpression`（单路径时等价）。`usageFields` 一律用 evalExpression 取值。路径解析结果按原文缓存（`cachedParse`，纯函数、数组冻结），一次刷新里同一批路径不再反复解析。
3. **同响应取用量**：`usageFields` 非空且 `usageUrl` 为空 → 直接从余额那次响应解析 usage（不额外请求）。`usageArrayPath` 为空时先对整份 JSON 用 evalExpression，取不到再回退旧版「自动找数组」逐项求和；非空时若解析为数组则逐项求和、对象则单对象取值。
4. **只用量的服务**：允许 `balancePath` 为空（必须至少 1 个 usageFields）：只发一次 `provider.url` 请求（鉴权照常），`Result.ok=true`、`balance=null`，usage 照常。
5. **可空余额**：Provider 新增 `balanceOptional: boolean`（默认 false）；`true` 时 `balancePath` 解析为 null 不视为失败（ok=true、balance=null），供 OpenRouter「未设限额」用。
6. `newapi` 预设的 detailPaths 增加 `{label:'订阅额度', path:'data.subscription_quota'}`（老站没该字段时该行会缺失，展示层过滤）。

### 19.2 core：三个预设

- `openrouter`（label「OpenRouter」）：url `https://openrouter.ai/api/v1/key`，bearer，`balancePath='data.limit_remaining'`、`balanceOptional=true`、`usageUrl=''`、`usageArrayPath=''`、`usageFields=[{label:'今日花费',path:'data.usage_daily'},{label:'本月花费',path:'data.usage_monthly'}]`、`usageScale=true`、divisor=1、multiplier=1、symbol=`'$'`、decimals=2、autoUnit=false。
- `openai-cost`（label「OpenAI 花费」）：url `https://api.openai.com/v1/organization/costs?start_time={month_start}&end_time={now}&bucket_width=1d&limit=31`，bearer（组织 Admin key），`balancePath=''`、`usageUrl=''`、`usageArrayPath=''`、`usageFields=[{label:'本月花费',path:'data[].results[].amount.value'}]`、`usageScale=true`、divisor=1、symbol=`'$'`、decimals=2。
- `anthropic-cost`（label「Claude 花费」）：url `https://api.anthropic.com/v1/organizations/cost_report?starting_at={month_start_iso}&bucket_width=1d`，authType=`header`、secretHeader=`x-api-key`、headersText=`{"anthropic-version":"2023-06-01"}`，`balancePath=''`、`usageUrl=''`、`usageFields=[{label:'本月花费',path:'data[].results[].amount'}]`、`usageScale=true`、divisor=100（金额是「分」）、symbol=`'$'`、decimals=2。
- preset 枚举扩到 `custom|deepseek|newapi|kimi|mimo|openrouter|openai-cost|anthropic-cost`；`balanceOptional` 校验/落盘。

### 19.3 ui

- 向导加三行：OpenRouter（「只填 API Key」）、OpenAI 花费（「需要组织 Admin key」）、Claude 花费（「需要 Admin key，金额为估算」）。
- 三个模板表单都只填名称 + 密钥 + 一行 caption（OpenAI/Claude 注明 Admin key 与「只显示本月花费，不是余额」）；保存走对应预设固定配置。
- 卡片：`balance=null` 时余额显示 `—`、状态正常（不显示错误）；用量 metric 照常。
- 菜单里追加**明细信息行**：`result.details` 里非空项作为不可点的 list 行（title=标签、trailing=值）放在编辑/删除上面，用于显示 newapi「订阅额度」；空/缺省过滤。
- 其余（菜单/确认/autoUnit/刷新/预算/4KiB）不变；tests 同步。


## 20. v2.0：单位与订阅修正、one-api 预设

### 20.1 单位/数据修正

- **DeepSeek**：`currencyPath` 返回的 ISO 币种代码（CNY/USD…）现在会决定显示符号（`¥`/`$`），国际账号不再错显 `¥`；站点自动单位优先。
- **小米 MiMo**：余额由 `total_available` 改为 `cash_balance + gift_balance`（`total_available` 含授信额度，不等于自己的钱），明细补 `授信可用`。
- **Claude 花费**：`cost_report` 默认只返回 7 个日桶，URL 补 `ending_at={now_iso}&limit=31`，否则本月花费只统计前 7 天。
- **one-api**：新增独立预设（旧站模板），余额同 new-api，用量改用 `/api/user/dashboard`（旧站没有 `/api/data/self`）。
- **new-api 订阅**：旧字段 `data.subscription_quota` 在现行 new-api 的 `/api/user/self` 里不存在；改为附加请求 `/api/subscription/self`，用表达式 `amount_total - amount_used` 算剩余。老配置在 `ensureReady` 时自动补该请求（只补缺，不改其它设置）。

### 20.2 新增引擎能力

- `lib/extract.js`：`isExpression` / `validateExpression` / `evalExpression`，支持「路径 ± 路径」与 `[]` 通配。
- Provider 新增 `extraUrl` + `extraFields`（≤ 4）；Result 新增 `extra`。
- `usageFields` / `balancePath` / `detailPaths` 均接受表达式。
- 结果回来后 `updateView()`，保证卡片上的订阅行等静态内容及时出现。

### 20.3 展示

- 卡片：有 `extra` 时多一行「订阅剩余 … · 订阅到期 …」；菜单信息行追加订阅总量/已用/到期。
- `formatDetailValue(provider, value, kind)` 支持 `money`/`count`/`text`/`date`。
- `unitOf` 在无站点单位时按 `currencyPath` 的币种代码映射符号。

### 20.4 测试

- 327 项 `node --test` 全绿；检查器 0 error。
- 真实接口验证：DeepSeek / STA1N 的余额与用量解析正确，`/api/subscription/self` 200 空订阅 → 订阅行不显示（不在公开仓库记录具体余额）。


## 21. v0.3.0：安全加固与「通用」补全

### 21.1 强制 https

- 新增 `lib/url.js`：`isSafeUrl(url)` = https，或 http + 本机回环（`localhost` / `127.0.0.1` / `::1` / `*.localhost`）。
- `validateProvider` 对 `url` / `loginUrl` / `usageUrl` / `extraUrl` 都走该检查；非本机明文 http 报「为了不让密钥明文上网，地址请用 https（本机 localhost 可用 http）」。
- `queryProvider` / `loginForToken` 在请求前再校验一次（防旧配置绕过校验）；用量/附加信息地址不安全时静默跳过，不发送密钥。

### 21.2 跳转防泄露

- `rawRequest` 改用 `redirect: 'manual'`，手动跟随最多 3 跳，且必须同源（协议+host+port 一致）。
- 跨域跳转 → `QueryError('接口跳转到其它域名，为防密钥泄露已停止')`，不会把 Authorization / 自定义头带到第三方。
- 301/302/303 按 fetch 语义改 GET 并丢 body；307/308 保留方法。

### 21.3 权限自愈

- `loadConfig` / `loadResults` 读成功后 best-effort `chmod 0600` 文件、`0700` 目录；`writeFileAtomic` 创建时也收紧目录权限。
- 单测覆盖：644/755 的文件和目录读取后变 600/700。

### 21.4 通用性补全

- 自定义服务的「高级」页签新增 **附加信息地址** 与 **附加信息字段**（每行 `标签=路径`，≤4 条），任意平台也能配订阅/额度类第二次请求；余额/明细/附加/用量路径都支持 `a + b`、`a - b` 与 `[]` 通配。
- 视图表单最坏提交仍 < 4 KiB（`FORM_LIMITS` 同步收紧）。

### 21.5 说明文档

- 新增 `SECURITY.md`：数据流向、强制约束、防不住的风险（主机被入侵、供应链、恶意地址、Cookie 鉴权）、给使用者和分发者的建议。
- `README*` 增加「安全与隐私」小节。

### 21.6 测试

- 327 项 `node --test` 全绿；检查器 0 error。
- 新增安全基线测试（`test/security.test.js`）：零依赖、无安装脚本、无遥测、清单无 wants；以及 https 限制、同源/跨域跳转、跳转次数、用量/附加不安全地址静默跳过、权限自愈、自定义附加信息落盘。


## 22. v0.4.0：编码 Agent 订阅类预设

### 22.1 引擎

- 表达式支持**数字常量**：`100 - usage.rolling.percent`、`cap - used` 这类写法可直接作为余额/用量/明细路径；单段仍必须是普通路径。
- `detailPaths` 支持 `kind`（`money`/`count`/`text`/`date`）并在 Result 里透传；`date` 的明细值可以是 epoch 秒/毫秒或 ISO 字符串（如 `resetsAt`），展示为 `YYYY-MM-DD`。
- `%` 符号后置：`formatAmount({symbol:'%'}, 48)` → `48%`，便于展示订阅窗口百分比。
- 舍入到零的值不带负号：`-0.001` 按 `decimals=2` 显示 `0` 而不是 `-0`；百分比在负方向补对称哨兵——`100 - used_percent` 在超额 0.04% 时是 `>-0.1`（正方向对应 `<0.1`），不会显示成 `-0%`。

### 22.2 新预设

| 预设 | 接口 | 凭证 | 显示 |
|---|---|---|---|
| `opencode-go` | `GET https://opencode.ai/zen/go/v1/usage` | Bearer API Key | 卡片 = 滚动窗口剩余 %（`100 - usage.rolling.percent`）；用量 = 本周/本月剩余 %；明细 = 5h/周/月重置日期 |
| `commandcode` | `GET https://api.commandcode.ai/alpha/billing/credits` | Bearer Provider API Key | 卡片 = `credits.monthlyCredits`（本月剩余 $）；用量 = 5h/周 `cap - used`（$）；明细 = 本月额度与 5h/周重置时间 |

- 两者都是「订阅额度」不是余额，单位分别是 % 与 USD；不参与任何汇总。
- Command Code 的 `/alpha/billing/*` 是官方 CLI 使用的 alpha 路由（无公开文档），站点改版可能失效；请求失败只影响该卡片，不显示错数。
- OpenDesign 需要网页 Cookie + 两步请求（先 workspace，再 quota），且推理 key 不能查账单，插件不做。

### 22.3 测试

- 327 项 `node --test` 全绿；新增：数字常量表达式、订阅响应解析、日期明细、百分比格式化、两个预设的保存流程。

## 23. v0.4.2：「添加服务」类型列表可收起

> 哥哥 2026-11-13 真机反馈：点「添加服务」展开服务类型后没有关闭入口，面板关掉再进还挂着一长列模板。

- 类型列表（`templatePickerView`）末尾新增一行 `actions`：`[{label:取消, icon:'clear', action:'form-cancel'}]`。
- `add` 动作改成开关：`pickTemplate=true` 时再点一次「添加服务」＝收起（统一走 `closeAddFlow()`）。
- 面板最后一个 data 订阅者离开（面板关闭）后 `pickTemplate` 自动置 false；重新打开直接看卡片。已打开的表单草稿不清。
- 单测新增：类型列表带取消出口、`add` 二次点击收起、面板关闭收起（多订阅时最后关才收）；328 项全绿，check 0 error。

## 24. v0.4.3：卡片名称加粗浅紫，菜单触发挪到状态行

> 哥哥 2026-11-13 真机反馈：每家服务商名称没特色，想要加粗 + 浅的亮紫色。

- App 的 `list` 行标题不能上色（只有 title/subtitle/trailing/icon/tone），所以名称改成独立 `text` 节点：`style={size:'subtitle',weight:'bold',color:'#8B5CF6'}`；App 按主题校正对比度（浅色约 `#7E53DF`、深色约 `#AB88F8`）。
- 菜单触发从标题行挪到状态行：状态行改为 `list` 单行（`title` 绑定 `data.cards<i>.status`，`action` 仍是 `card-menu`），右侧系统箭头保留；`formOpen===true` 时状态行不带 action、不可点。
- 卡片顺序：名称 → 状态行 → 余额 → 用量 metric → 附加行 / 错误 callout → 菜单（打开时）。
- 单测同步：名称文本与样式、状态行 action、表单态不可点、预算截断按名称取；328 项全绿，check 0 error。

## 25. v0.5.0：模板精简到 6 种主流平台

> 哥哥 2026-11-13：服务类型太多，只挑几个主流平台。

- 添加服务列表 11 → 6：DeepSeek 官方 / new-api·one-api 中转 / OpenRouter / OpenAI·Claude 花费 / OpenCode Go·Command Code / 自定义。
- 合并组在表单里加一个 `select` 绑定 `data.form.preset`（保存时随表单值提交，不需要 onChange）：中转组 new-api/one-api，花费组 OpenAI/Claude，订阅组 OpenCode/Command Code；`captions` 用组内通用文案。
- `PRESETS` 只保留这 5 组；Kimi / 小米 MiMo 不再列出，但 `presetDraft`、表单分支、保存分支全部保留，老配置照常编辑。
- 保存逻辑：`base.preset` 来自表单 select 值（`state.form.preset` 兜底），落到具体 preset；中转组在 autoUnit 开启且表单里切换过站点类型时，货币符号用目标模板默认值（one-api → `$`），避免沿用 new-api 草稿的 `¥`。
- 单测：列表 6 项、合并表单 select 选项、保存按所选平台落 preset（含 one-api dashboard 用量与 `$` 符号）；329 项全绿，check 0 error。

## 26. v0.6.0：用 key/令牌能拿到的信息尽量都显示

> 哥哥 2026-11-13：每项显示更全面，且只在用 key / 令牌的前提下。

- 卡片新增一行「最多 2 条明细」：先放附加请求（订阅等 `extra`），再补 `details`；完整列表仍在菜单。
- 预设补字段：
  - `newapi` / `oneapi`：`details` 增「累计请求」（`data.request_count`，count）、「用户组」（`data.group`，text）。
  - `openrouter`：`details` 增「本周花费」`usage_weekly`、「累计花费」`usage`、「消费限额」`limit`、「限额重置周期」`limit_reset`（text；字段是 daily/weekly/monthly 周期枚举，不是日期）。
  - `openai-cost`：`extraUrl` 指向 `/v1/organization/usage/completions`（`{month_start}`/`{now}`、`limit=31`），`extraFields` 为输入/输出 Token、请求数（count）。
  - `anthropic-cost`：`extraUrl` 指向 `/v1/organizations/usage_report/messages`（ISO 占位符、`limit=31`），`extraFields` 为输入/输出、缓存读/缓存写 Token（count）。
  - `commandcode`：`details` 增「5小时已用」「本周已用」（`windowLimits.*.used`）。
- `upgradeProvider` 增加迁移：老配置按预设补齐缺失的明细；OpenAI/Claude 花费在没配附加请求时自动补 token 用量请求。只补缺、不覆盖已有项。
- 全部数据仍来自同一 API key / 令牌，不引入 Cookie、网页登录态或新的凭证类型。
- 测试：330 项全绿，check 0 error（含 OpenAI/Claude 附加 token 请求、老配置迁移、卡片明细行）。

## 27. v0.7.0：审计修复批次

> 2026-11-13 两轮只读审计（安全 / 正确性）后的修复，用户要求全部改掉。

### 27.1 安全

- 响应体：`readBodyLimited` 流式读取，超过 256 KiB 立刻 `reader.cancel()` 并报「响应太大」；`Content-Length` 仅用于快速拒绝；3xx 跳转 body 用 `response.body.cancel()` 丢弃，不再 `.text()`；没有流式 body 的宿主退回 `text()` 并按字节数兜底。
- 单家服务多次请求共享总截止时间（`deadline` + `remaining()`），不再每段各拖满 timeout。
- 坏配置备份：rename 后 `chmod 0600` + 目录 `0700`；`loadResults` 坏 JSON 分支也 `hardenPermissions`。
- `validateProvider(draft, { existing, allowSecretReuse })`：`onSave` 比较新旧 `url/loginUrl/usageUrl/extraUrl` 的 origin 集合，目标变了且密钥留空 → 拒绝保存并提示「换了站点或平台，请重新填密钥」，并把 `secretSet` 重置为 false。
- 登录 token 缓存 key 加入 secret；保存/删除/`dispose` 调 `runner.clearTokenCache()`。
- 回环白名单只保留 `localhost` / `127.0.0.1` / `::1`。
- 表达式 `[]` 通配的访问预算 `MAX_WILDCARD_VISITS = 100000`，超了返回 null（报解析失败，不卡死）。

### 27.2 正确性

- `startBackgroundRefresh` 改为 `refreshInFlight` + `refreshAgain` + `configRevision`：配置在途变化时丢弃旧结果，收尾后按新配置再刷一次；零启用服务时直接返回 null（不再把状态卡在已完成的 promise 上）。保存后清掉该 provider 的旧 result。
- 删除确认：`event.value.id` 必须等于 `state.confirmDelete.id`，否则清确认态、不删。
- 禁用服务：卡片 balance `—`、error 空、usage 槽位不显示。
- v1 列表行去掉未注册的 `select` action。
- 自定义服务编辑保存：按 label 找回原 `detailPaths/extraFields` 的 `kind`，并保留 `balanceOptional`。
- `pickExtra`：`kind=text/date` 用普通路径取值，不再被数值表达式丢掉。
- 合并模板：`state.presetOrigin` 记录入口模板；切换平台后若名称/符号仍是入口默认值，保存时改用目标模板默认值。
- 合并表单平台下拉加 `onChange: 'preset-change'`，同步 `state.form.preset`（防中间 patch 回跳）。
- `providerForm` 预填值按 `FORM_LIMITS` 截断。
- 订阅 extraFields 顺序改为「剩余、到期、总量、已用」，卡片能显示到期；旧配置在 `upgradeProvider` 里按 label 重排。
- `panelData`：`state.v2 === true`（App 支持 form）时不再生成 v1 `rows`，24 家 patch 保持 <16 KiB。
- 格式化：`>=1e21` 用 `toExponential` 防 `undefined`；四舍五入为 0 时不带负号；`formatDay` 支持数字字符串 epoch。

### 27.3 死代码清理

- 删除 composer.strip 贡献与注册（状态条恒为空）、`stripData`/`formatStripText`/`STRIP_MAX_CHARS`。
- 删除 `test` 动作、`state.test`、rawPreview 预览链路、`redactPreview` 及相关文案。
- 已知限制：App 表单 4 KiB 硬上限对「整份表单都用中文填满」仍不成立；README/spec 已注明，并有常见中英混用预算测试。

## 28. v0.7.1：复审补丁

> 0.7.0 全量复审后的小补丁（功能性/资源边界），不改变对外功能。

- 手动刷新也捕获 `configRevision`：请求期间配置变化则丢弃结果并触发后台补刷（此前只有后台刷新有这个保护）。
- `Content-Length` 超限拒绝前先 `body.cancel()`，避免连接悬挂。
- 远端字符串收口：`currency` ≤16、自定义货币符号 ≤8、detail/extra 的 text/date 值 ≤200 字符（并去掉控制字符）；`usageArrayPath` 命中的数组最多处理 5000 行。
- 编辑预填超长值截断时 `form.clipped=true`，视图顶部提示 `formClipWarn`。
- 面板最后一个订阅者离开时同时清 `menuId`/`confirmDelete`；`ensureReady`/`panelFeed` 在 dispose 后不再 emit；删除 `stripEnabled` 配置残留与 format/view 未用符号。
- 测试：338 项全绿，check 0 error。

## 29. v0.7.2：第二轮复审修复

> 安全/正确性两轮独立审计后，修复剩余问题；历史章节里提到的 `strip` / `rawPreview` / `redactPreview` / 状态条 均为已删除功能，仅作历史记录。

### 29.1 安全

- `/api/status` 货币识别改为独立小预算（`UNIT_BUDGET_MS=1500`，且至少给余额预留 2s 或总预算 3/4），可选请求不会饿死余额。
- `upgradeProvider` 给 OpenAI/Claude 补 `extraUrl` 前校验 `new URL(url).origin === new URL(seed.extraUrl).origin`；preset 与地址不一致时只补明细，不发密钥到硬编码域名。
- `validateProvider` 的 `allowSecretReuse` 默认改为 `false`（调用方显式放行才复用）。
- 3xx 的跨域/跳转超限/缺 Location 分支都先 `discardBody` 再抛错；`redirected === true` 视为异常并中止；`target === null` 不再读 body。
- `readBodyLimited` 用 `Buffer.allocUnsafe(limit)` 预分配 + 逐块 copy，并与 abort 竞速；fallback `text()` 路径文档注明不受流式限流保护。
- `queryAll` 支持 `totalTimeoutMs`：手动刷新总预算 28s（低于宿主 30s pending）、后台 120s；每家仍受 `timeoutMs` 约束。
- `usageRows` 超过 5000 行时放弃本次用量解析（不再静默少算）。
- `loadResults/normalizeResults` 跳过 `__proto__`/`constructor`/`prototype` id；坏配置备份名加随机后缀。
- `evalExpression` 整条表达式共享一份 `[]` 访问预算。

### 29.2 正确性

- 保存后 `persistResults()` 立即落盘删除旧结果，重启且刷新失败也不会显示旧站余额。
- `state.v2` 改由 `view(scope, caps)` 用 `isEditableCaps()` 判定（宿主 data caps 只有 protocol/locale）；panelFeed 不再用 data caps 覆盖。
- `providerForm` 把被截断字段的原值放在不可枚举的 `clippedOriginals`，`openEditForm` 存入 `state.editClipped`；保存时未改动的字段还原原值并提示。
- 换站留空密钥失败分支写回 `{...base, secret:'', secretSet:false}`，保留用户刚填的名称/站点。
- 密钥复用判定改为「draft 的 origin 不得出现 existing 没有的」，删除可选地址放行。
- 停用服务卡片的 usage 指标槽位为 0。
- `updateView()` 统一 `broadcastPanels()`，多 scope 面板保存后同步数据。
- 后台/手动刷新共享 `refreshSeq/appliedSeq`，只有开始更晚的刷新结果允许落库；`dispose` 通过 `shutdownController` 中止在途手动请求。
- preset 表单补 `enabled` 开关；toggle 值支持 `1/'1'/'on'`；onChange 合并 `event.value.values` 并接受裸字符串 select 值。
- 自定义 `balancePath` 表单不再 required（只用量的服务可保存）。
- `upgradeProvider` 只迁移一次（`enriched` 落盘），保留用户自定义 extraFields、不复活删除的默认明细。
- 明细/用量/附加信息标签禁止 `=` 与换行（保证 `label=path` 表单往返）。
- `formatDay` 支持 YYYYMMDD、纯日期按本地日历、10/13 位数字字符串、2001 年前毫秒；count 不把布尔当数字。
- 删除未用的 `maskSecret`/`providerToDraft` 与测试里的 strip 残留设置。

### 29.3 测试

- 测试全绿、checker 0 error。新增：unit 饥饿、3xx 各错误分支 cancel、redirected、queryAll 总预算、1 字节 chunk、保存后重启、v2 判定、超长旧字段还原、换站保留输入、复用范围、停用 metric、多面板广播、双刷新取号、dispose 中止、preset 启用、onChange 合并、只用量的保存、迁移 origin、enriched 落盘、标签校验、`__proto__`、共享通配预算、formatDay/format count。

## 30. v0.7.3 审计补丁

审查范围：代码 / 功能 / 安全，含独立安全与功能双审。无 Critical/High；以下为确认问题与修法。

### 30.1 安全 / 数据

- **密钥不进 panelData**：`onChange` 的未提交值不再合并 `data.form.secret`（`mergeFormValues` 默认跳过，保存路径显式放行）；`panelData` 额外做一次防御性清空，`data.form.secret` 恒为空串。
- **保存/删除中止在途刷新**：配置版本号 +1 后立刻 abort 后台刷新与所有手动刷新控制器，删除服务后不会再被旧快照请求一次；新配置的刷新由保存流程重新发起。
- **保存/删除途中的结果删除强制落盘**：`persistResults({force:true})` 突破 dispose 守卫，避免「config 已删、results.json 还留旧结果」在重启后复活旧站余额（后台刷新仍遵守 dispose 后不写）。
- **请求头校验**：`secretHeader`/`tokenHeader` 必须是 RFC 7230 token 且不能是 Host/Content-Length/Transfer-Encoding/Connection 等自管头；`secret`/`tokenPrefix`/自定义头值拒绝 CR/LF/NUL；fetch 的 invalid header TypeError 映射成「请求头或令牌格式不合法」。
- **登录错误分类**：登录端点 401/403 才提示「登录失败，检查账号密码」；429/5xx 用真实 HTTP 原因；跳转/协议/响应过大等 QueryError 原样透出。
- **/api/status 反代成 200 空 JSON 时不猜 USD**：必须有 `quota_display_type` 之外的 `display_in_currency` 布尔或数字 `quota_per_unit` 才走兜底，否则返回 null 用模板单位，避免把站内 ¥/🍪 显示成 $。
- **文档**：README/SECURITY 补充 `.bad-*`/`.tmp` 残留与「https 不限制内网地址」；公开 spec 去掉真实余额快照。

### 30.2 功能 / 正确性

- **Claude 花费**：输入 token 字段改为官方的 `uncached_input_tokens`；缓存写改为 5m+1h 两档求和；老配置在 `enriched` 为 true 时也会迁移。
- **OpenRouter**：`limit_reset` 是 daily/weekly/monthly 周期枚举，明细改 `kind:'text'`、标签「限额重置周期」；老配置迁移。
- **截断提示**：`providerForm` 只对当前模板真正显示的字段报「已截断」；new-api/花费类模板的隐藏订阅字段超长不再吓用户。
- **卡片状态**：非当天结果显示日期（`MM-DD HH:mm`），不再把几天前的缓存显示成「今天 09:12」。
- **kind 稳定**：自定义明细/附加字段按 path 优先找回 kind，改标签不再把 date/count 变成 money。
- **旧用量配置兼容**：`usageArrayPath` 为空且普通路径取不到时，回退旧版自动找数组（顶层数组 → data 数组 → 第一个数组），v1.1 配置不静默丢用量。
- **刷新 toast**：成功/失败分开报（「已更新 N 家 · M 家失败」），不再把失败算成已更新。
- **刷新调度**：保存时若后台刷新在途，不再额外多刷一轮；删除服务中止在途手动刷新后，会为剩余服务补一轮。

### 30.3 测试

- 370 项全绿、checker 0 error；新增：junk status 单位回退、usage 自动数组、header 校验、非法 header 文案、登录 4xx/5xx/跨域、密钥不入 panelData、中止在途刷新、dispose 强制落盘、预设字段迁移、kind 保活、截断提示、卡片日期。

## 31. v0.7.4 代码清理（无行为变化）

- 删除死代码与测试垃圾，预设/鉴权白名单单源化，文档补历史标注。
- 370 项全绿、checker 0 error。

## 32. v0.7.5 审计修复（2026-11-14 全量审查）

### 32.1 安全 / 健壮性

- `resolveHome()` 不再直接依赖 `os.homedir()`：Android 本机引擎 uid 无 passwd 记录时 `os.homedir()` 会抛 `SystemError`；改为 `DSH_HOME` → `HOME/USERPROFILE` → `os.homedir()`（try/catch）→ cwd → tmpdir 逐级安全回落，并拒绝 `/` 与 `/proc`、`/sys`、`/dev` 下的假文件系统路径。
- `writeFileAtomic` 写入前拒绝假文件系统路径，避免 Node 递归 mkdir 在 `/proc` 等路径死循环卡死宿主。
- 地址校验新增 `urlSafetyError()`：拒绝含空白/控制字符（含 NBSP/全角空格）及内嵌 `user:pass@` 的 URL。WHATWG 解析会静默删掉 tab/换行（`https://a.com\n@evil.com` 实际连 `evil.com`）；保存前四个地址字段与运行时取数层双重拦截，防密钥发到错误域名。
- 远端 `/api/status` 的 `usd_exchange_rate` / `custom_currency_exchange_rate` 经 `positiveRate()`：0、负数、NaN、Infinity 一律回落 1，避免余额算成负数或错值。

### 32.2 测试

- 376 项全绿、checker 0 error；新增 resolveHome 无 passwd / 假文件系统、URL 伪装地址矩阵、运行时 0 请求、汇率非法值等用例。

## 33. v0.7.6 补丁（2026-11-18 夜间复检 A6）

### 33.1 修复

- `queryAll`：总预算（`totalTimeoutMs`）耗尽后不再对剩余 provider 发起请求，直接按「请求超时」结构收尾；此前 `timeoutMs` 被钳成 1ms，24 家最坏会白建 24 个「发起即取消」的连接。预算临界 5ms 内同样按超时收尾（这次请求必然在预算内超时，且避免到期瞬间再建一个 1ms 连接）。
- `onSave`：保存走 `saveQueue` 串行化，两个面板并发保存时后一次必须等前一次写完再读 `state.config`，不再 last-write-wins 丢新增/编辑。
- 面板数据侧（`panelFeed`）改用与视图同一套 `isEditableCaps(caps)`：宿主只报 `form` 而缺 `textField/tabs` 时视图渲染 V1，数据侧同步生成 `rows`，不再出现列表空白。

### 33.2 测试

- 379 项全绿、checker 0 error；新增：并发保存两家都落盘、只报 `form` 能力时 data 带 rows 且 V1 绑定可解析、总预算耗尽后只发起 3 个请求（默认并发 3）等用例。

### 33.3 发布包

- 0.7.5 发布包内 SECURITY.md 曾误带 11-14（v0.7.4）文案；0.7.6 起随包更新，并保留「tag == 发布内容」的 CI 校验。
