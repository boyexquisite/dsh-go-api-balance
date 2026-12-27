# dsh-go-api-balance

DSH Go 的原生「API 余额」面板。每个服务一张卡，显示余额、用量、限额和重置时间。本文对应本地源码版 0.8.7，已发布的 npm 包可能有不同的功能。

## 添加服务

1. 打开 **API 余额 → 添加服务**，填服务商提供的完整 HTTPS 账务查询地址和密钥。名称可留空，默认用域名。
2. 保存后，自动识别会用 Bearer 令牌发起 GET 请求，读取这份 JSON 里能确认的账务字段。无需选择平台。请填余额或用量查询接口，只有模型接入根地址时无法推断查询路径。
3. 如果有未识别的字段，点卡片标题，进入 **编辑 → 高级** 补充路径、币种或除数。已明确映射的单一数字字段优先使用你的设置。
4. 需要指定请求头、Cookie、Basic、查询参数、POST、登录换令牌或第二个接口时，打开 **其他接入方式**，选相应模板或「自定义」。

自动模式支持常见的嵌套对象、货币字典、账户列表、时间窗口和中英文字段名。以下模拟响应会显示 ¥128.60、充值与赠送分项以及 0 次请求。未返回的花费和重置时间不会占位。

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

## 查看和刷新

- 点卡片标题展开其余明细、单卡刷新、编辑或删除。每页 8 家，最多 24 家。「显示设置」可切换紧凑列表、素色卡片及隐藏金额和用量。显示偏好按面板会话保存，客户端负责亮暗主题。
- 缺失字段直接隐藏，真实的 0、负数和不可用状态保留。未知单位不猜汇率。充值或现金与赠金属于同一币种、同一钱包，且非负分项之和与正余额吻合时，才显示比例。
- 自动识别最多保留 24 条指标，跳过用途不明的字段。账户或币种分列，不做跨账户总计。只有已用比例时会标「已用」。有完整且合计相符的七天消费明细时，Ace 的消耗项才带趋势。
- 打开面板时，符合自动刷新条件的服务会在缓存缺失或超过 60 秒后刷新。刷新失败会标明失败和上次成功时间。部分接口失败时保留其余有效字段，展开可查看缺失项。
- **余额或用量请求使用 POST 的服务需单卡确认。** 打开面板、保存配置和批量刷新都会跳过它们。用于获取令牌的登录请求可在只读查询前自动执行。

## 其他接入方式

| 类型 | 可显示的数据 | 凭证 |
|---|---|---|
| DeepSeek | 分币种余额、充值、赠送、可用状态 | API Key |
| Ace Data Cloud | 各应用剩余量、已用量、近 7 天调用及可核对的积分消耗 | 控制台邮箱和密码 |
| new-api / one-api | 余额、近 7 天用量、适用的订阅额度 | 系统访问令牌 |
| OpenRouter | 当前密钥剩余限额、今日和本月花费 | API Key |
| AIHubMix | 美元余额、累计消费和请求数 | Manage Key |
| OpenAI / Claude 花费 | 本月花费及 Token 用量 | 组织 Admin key |
| Codex | 各窗口剩余比例和重置时间 | DSH 已登录的 `openai-codex` |
| OpenCode Go / Command Code | 订阅剩余额度、百分比、重置时间 | API Key |

**AIHubMix** 默认使用项目作者部署在 `miao233.top` 的公共代理。保存后，查询会向该代理发送 Manage Key。可以先将地址替换成自己的精确路由。普通模型 API Key 不适用。

**Ace** 默认只查本人有效的 Usage 应用。首批最多 100 条，卡片最多保留 24 个有效应用。范围不完整时跳过聚合。多应用仅聚合调用次数。单个积分应用按上海时区的当天和此前六个自然日核对消耗。

**自定义字段** 支持 `data.quota`、`balance_infos[0].total_balance`、`items[].amount` 和 `a + b`、`a - b`。余额可以用 `@header:x-xxx` 读取响应头。这个模式会取消正文，同一响应中的 JSON 明细不可用。

### OpenKodo

使用 Bearer API Key，POST 地址填 `https://api.openkodo.dev/v1/chat/completions`。余额字段填 `@header:x-openkodo-credits-remaining-micros`，除数填 `1000000`，货币符号填 `$`。将[示例请求](examples/openkodo-balance-request.json)粘贴到「高级 → 请求体（JSON）」。

**点标题 → 刷新这张卡 → 确认查询一次** 会发送真实的模型请求，可能扣费。`max_tokens: 1` 只限制输出。遇到 HTTP 403 时，请核对当前密钥有权使用的模型，在高级页修改请求体，留空密钥即可保留它。保存后仍需单卡确认，以新的成功时间为准。

## 配置与开发

主机在 `$DSH_HOME/cache/dsh-go-api-balance/` 下保存 `config.json` 与 `results.json`，文件权限 `0600`。编辑时不会回填密钥、自定义请求头和请求体。旧备份可能仍有凭证，详见 [安全说明](SECURITY.md)。

安装已发布的版本可运行 `dsh plugin --profile web add dsh-go-api-balance`。本地源码版在仓库里运行以下检查。`check:panels` 使用官方插件开发套件和模拟请求，套件路径可用 `DSH_GO_PLUGIN_KIT` 指定。

```sh
npm test
npm run check:panels
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" . --load
```

MIT
