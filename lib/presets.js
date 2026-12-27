export const OPENCODE_LEGACY_URL = 'https://opencode.ai/zen/go/v1/usage'
export const OPENCODE_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'

function baseDraft (token) {
  return {
    preset: 'custom',
    name: '',
    url: '',
    method: 'GET',
    authType: 'bearer',
    secret: typeof token === 'string' ? token : '',
    username: '',
    loginUrl: '',
    tokenPath: 'data.token',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    secretHeader: 'X-API-Key',
    secretParam: 'key',
    headersText: '',
    bodyText: '',
    balancePath: '',
    currencyPath: '',
    detailPaths: [],
    usageUrl: '',
    usageMethod: 'GET',
    usageArrayPath: '',
    usageFields: [],
    usageScale: false,
    extraUrl: '',
    extraFields: [],
    divisor: 1,
    multiplier: 1,
    symbol: '¥',
    decimals: 2,
    enabled: true,
    autoUnit: false,
    balanceOptional: false,
    region: 'cn',
  }
}

function normalizeRate (rate) {
  const number = Number(rate)
  return Number.isFinite(number) && number > 0 ? number : 1
}

function newApiBase (base) {
  const text = typeof base === 'string' ? base.trim() : ''
  return text.replace(/\/+$/, '')
}

// new-api 订阅额度：独立接口 /api/subscription/self（不是 /api/user/self 的字段）。
// amount_total/amount_used 与 quota 同单位（quota），成交给展示层的 unit 换算。
const MAX_SUBSCRIPTIONS = 'data.subscriptions'
export function newapiSubscriptionFields (base) {
  const clean = newApiBase(base)
  if (clean === '') return { extraUrl: '', extraFields: [] }
  return {
    extraUrl: `${clean}/api/subscription/self`,
    // 顺序有讲究：卡片只显示前两条附加信息，到期放第二位才能出现在卡片上。
    extraFields: [
      {
        label: '订阅剩余',
        path: `${MAX_SUBSCRIPTIONS}[].subscription.amount_total - ${MAX_SUBSCRIPTIONS}[].subscription.amount_used`,
        // amount_total=0 是「无限制」，不是零额度；减法会算出负数，交给展示层识别。
        zeroIsUnlimited: true,
      },
      { label: '订阅到期', path: 'data.subscriptions[0].subscription.end_time', kind: 'datetime' },
      { label: '订阅总量', path: `${MAX_SUBSCRIPTIONS}[].subscription.amount_total` },
      { label: '订阅已用', path: `${MAX_SUBSCRIPTIONS}[].subscription.amount_used` },
    ],
  }
}

// 仅识别这两个精确地址，升级时不修改用户自定义的 URL 或查询参数。
export const ACE_LEGACY_URL = 'https://platform.acedata.cloud/api/v1/applications/?type=Usage&limit=100'
export const ACE_APPLICATIONS_URL = ACE_LEGACY_URL + '&user_id=me'
export const ACE_USAGE_URL = 'https://platform.acedata.cloud/api/v1/usage/apis/aggregate/?created_at_from={7d_iso}&created_at_to={now_iso}&timezone=Asia%2FShanghai'

export function presetDraft (presetId, { base = '', token = '', rate = 1, region = 'cn' } = {}) {
  const draft = baseDraft(token)
  switch (presetId) {
    case 'auto':
      return { ...draft, preset: 'auto', symbol: '' }
    case 'deepseek':
      return {
        ...draft,
        preset: 'deepseek',
        name: 'DeepSeek',
        url: 'https://api.deepseek.com/user/balance',
        authType: 'bearer',
        balancePath: 'balance_infos[0].total_balance',
        currencyPath: 'balance_infos[0].currency',
        detailPaths: [
          { label: '充值余额', path: 'balance_infos[0].topped_up_balance' },
          { label: '赠送余额', path: 'balance_infos[0].granted_balance' },
        ],
        divisor: 1,
        multiplier: 1,
        symbol: '¥',
        decimals: 2,
      }
    case 'acedata':
      return {
        ...draft,
        preset: 'acedata',
        name: 'Ace Data Cloud',
        url: ACE_APPLICATIONS_URL,
        authType: 'login',
        loginUrl: 'https://auth.acedata.cloud/api/v1/auth/login/',
        // 控制台登录字段是 email，不是通用模板默认的 username。
        loginUserField: 'email',
        tokenPath: 'access_token',
        tokenHeader: 'Authorization',
        tokenPrefix: 'Bearer ',
        balancePath: 'items[].remaining_amount',
        currencyPath: '',
        detailPaths: [
          { label: '累计消耗', path: 'items[].used_amount' },
          { label: '应用数', path: 'count', kind: 'count' },
        ],
        usageUrl: ACE_USAGE_URL,
        usageMethod: 'GET',
        usageArrayPath: '',
        usageFields: [
          { label: '近7天调用', path: 'requests', kind: 'count' },
          { label: '近7天消耗', path: 'total', kind: 'amount', decimals: 2 },
        ],
        usageScale: false,
        divisor: 1,
        multiplier: 1,
        // 应用可能按积分、调用次数或 Token 计费，单位由响应确定。
        symbol: '',
        decimals: 2,
        autoUnit: false,
      }
    case 'newapi': {
      const clean = newApiBase(base)
      return {
        ...draft,
        preset: 'newapi',
        name: 'new-api 中转',
        url: clean === '' ? '' : `${clean}/api/user/self`,
        authType: 'bearer',
        balancePath: 'data.quota',
        currencyPath: '',
        detailPaths: [
          { label: '已用额度', path: 'data.used_quota' },
          { label: '累计请求', path: 'data.request_count', kind: 'count' },
          { label: '用户组', path: 'data.group', kind: 'text' },
        ],
        usageUrl: clean === ''
          ? ''
          : `${clean}/api/data/self?start_timestamp={7d}&end_timestamp={now}&default_time=day`,
        usageMethod: 'GET',
        usageArrayPath: 'data',
        usageFields: [
          { label: '近7天 Token', path: 'token_used' },
          { label: '近7天 请求', path: 'count' },
        ],
        usageScale: false,
        divisor: 500000,
        multiplier: normalizeRate(rate),
        symbol: '¥',
        decimals: 2,
        autoUnit: true,
        ...newapiSubscriptionFields(clean),
      }
    }
    case 'oneapi': {
      const clean = newApiBase(base)
      return {
        ...draft,
        preset: 'oneapi',
        name: 'one-api 中转',
        url: clean === '' ? '' : `${clean}/api/user/self`,
        authType: 'bearer',
        balancePath: 'data.quota',
        currencyPath: '',
        detailPaths: [
          { label: '已用额度', path: 'data.used_quota' },
          { label: '累计请求', path: 'data.request_count', kind: 'count' },
          { label: '用户组', path: 'data.group', kind: 'text' },
        ],
        // one-api 没有 /api/data/self；自带近 7 天 dashboard（固定窗口）。
        usageUrl: clean === '' ? '' : `${clean}/api/user/dashboard`,
        usageMethod: 'GET',
        usageArrayPath: 'data',
        usageFields: [
          { label: '近7天 Token', path: 'prompt_tokens + completion_tokens' },
          { label: '近7天 请求', path: 'request_count' },
        ],
        usageScale: false,
        divisor: 500000,
        multiplier: normalizeRate(rate),
        symbol: '$',
        decimals: 2,
        autoUnit: true,
      }
    }
    case 'kimi': {
      const global = region === 'global'
      return {
        ...draft,
        preset: 'kimi',
        region: global ? 'global' : 'cn',
        name: 'Kimi',
        url: global
          ? 'https://api.moonshot.ai/v1/users/me/balance'
          : 'https://api.moonshot.cn/v1/users/me/balance',
        authType: 'bearer',
        balancePath: 'data.available_balance',
        currencyPath: '',
        detailPaths: [
          { label: '代金券', path: 'data.voucher_balance' },
          { label: '现金', path: 'data.cash_balance' },
        ],
        divisor: 1,
        multiplier: 1,
        symbol: global ? '$' : '¥',
        decimals: 2,
        autoUnit: false,
      }
    }
    case 'mimo':
      return {
        ...draft,
        preset: 'mimo',
        name: '小米 MiMo',
        url: 'https://api.xiaomimimo.com/v1/platform/balance',
        authType: 'bearer',
        // total_available 含授信额度，不等于自己的钱；余额只算现金 + 赠送。
        balancePath: 'balance_infos[0].cash_balance + balance_infos[0].gift_balance',
        currencyPath: 'balance_infos[0].currency',
        detailPaths: [
          { label: '现金', path: 'balance_infos[0].cash_balance' },
          { label: '赠送', path: 'balance_infos[0].gift_balance' },
          { label: '冻结', path: 'balance_infos[0].frozen_balance' },
          { label: '授信可用', path: 'balance_infos[0].credit_available' },
        ],
        divisor: 1,
        multiplier: 1,
        symbol: '¥',
        decimals: 2,
        autoUnit: false,
      }
    case 'aihubmix':
      return {
        ...draft,
        preset: 'aihubmix',
        name: 'AIHubMix',
        url: 'https://miao233.top/aihubmix-balance/api/user/self',
        authType: 'bearer',
        balancePath: 'data.quota',
        currencyPath: '',
        detailPaths: [
          { label: '累计已用', path: 'data.used_quota' },
        ],
        usageFields: [
          { label: '累计请求', path: 'data.request_count' },
        ],
        usageScale: false,
        divisor: 500000,
        multiplier: 1,
        symbol: '$',
        decimals: 2,
        autoUnit: false,
      }
    case 'openrouter':
      return {
        ...draft,
        preset: 'openrouter',
        name: 'OpenRouter',
        url: 'https://openrouter.ai/api/v1/key',
        authType: 'bearer',
        balancePath: 'data.limit_remaining',
        balanceOptional: true,
        currencyPath: '',
        usageUrl: '',
        usageArrayPath: '',
        usageFields: [
          { label: '今日花费', path: 'data.usage_daily' },
          { label: '本月花费', path: 'data.usage_monthly' },
        ],
        detailPaths: [
          { label: '本周花费', path: 'data.usage_weekly' },
          { label: '累计花费', path: 'data.usage' },
          { label: '消费限额', path: 'data.limit' },
          // limit_reset 是 daily/weekly/monthly 周期枚举，不是时间戳。
          { label: '限额重置周期', path: 'data.limit_reset', kind: 'text' },
        ],
        usageScale: true,
        divisor: 1,
        multiplier: 1,
        symbol: '$',
        decimals: 2,
        autoUnit: false,
      }
    case 'openai-cost':
      return {
        ...draft,
        preset: 'openai-cost',
        name: 'OpenAI 花费',
        url: 'https://api.openai.com/v1/organization/costs?start_time={month_start}&end_time={now}&bucket_width=1d&limit=31',
        authType: 'bearer',
        balancePath: '',
        balanceOptional: false,
        usageUrl: '',
        usageArrayPath: '',
        usageFields: [{ label: '本月花费', path: 'data[].results[].amount.value' }],
        usageScale: true,
        // 同一个 Admin key 再查组织用量。附加查询失败不影响已有金额。
        extraUrl: 'https://api.openai.com/v1/organization/usage/completions?start_time={month_start}&end_time={now}&bucket_width=1d&limit=31',
        extraFields: [
          // 2026-11-27 全检 P2：OpenAI 的 input_tokens 含缓存命中（Anthropic 那边是
          // uncached_input_tokens），同一个标签口径不同，这里标清楚。
          { label: '本月输入 Token（含缓存）', path: 'data[].results[].input_tokens', kind: 'count' },
          { label: '本月输出 Token', path: 'data[].results[].output_tokens', kind: 'count' },
          { label: '本月请求数', path: 'data[].results[].num_model_requests', kind: 'count' },
        ],
        divisor: 1,
        multiplier: 1,
        symbol: '$',
        decimals: 2,
        autoUnit: false,
      }
    case 'anthropic-cost':
      return {
        ...draft,
        preset: 'anthropic-cost',
        name: 'Claude 花费',
        // cost_report 默认只返回 7 个日桶，必须 limit=31 才能覆盖整月。
        url: 'https://api.anthropic.com/v1/organizations/cost_report?starting_at={month_start_utc_iso}&ending_at={today_utc_iso}&bucket_width=1d&limit=31',
        authType: 'header',
        secretHeader: 'x-api-key',
        headersText: JSON.stringify({ 'anthropic-version': '2023-06-01' }),
        balancePath: '',
        balanceOptional: false,
        usageUrl: '',
        usageArrayPath: '',
        // 日桶只含已结束的整天：当天未完成的桶不在结果里，标签别冒充完整本月。
        usageFields: [{ label: '本月花费（不含今日）', path: 'data[].results[].amount' }],
        usageScale: true,
        // 同一个 Admin key 再查 usage_report/messages，补 token 与缓存用量。
        extraUrl: 'https://api.anthropic.com/v1/organizations/usage_report/messages?starting_at={month_start_utc_iso}&ending_at={today_utc_iso}&bucket_width=1d&limit=31',
        extraFields: [
          // 用量报告字段名是 uncached_input_tokens（缓存读写单独列在下面）。
          { label: '本月输入 Token', path: 'data[].results[].uncached_input_tokens', kind: 'count' },
          { label: '本月输出 Token', path: 'data[].results[].output_tokens', kind: 'count' },
          { label: '缓存读 Token', path: 'data[].results[].cache_read_input_tokens', kind: 'count' },
          {
            label: '缓存写 Token',
            path: 'data[].results[].cache_creation.ephemeral_5m_input_tokens + data[].results[].cache_creation.ephemeral_1h_input_tokens',
            kind: 'count',
          },
        ],
        divisor: 100,
        multiplier: 1,
        symbol: '$',
        decimals: 2,
        autoUnit: false,
      }
    case 'openai-codex':
      return {
        ...draft,
        preset: 'openai-codex',
        name: 'Codex',
        url: 'https://chatgpt.com/backend-api/wham/usage',
        method: 'GET',
        authType: 'bearer',
        secret: '',
        balancePath: '100 - rate_limit.primary_window.used_percent',
        // 2026-11-27：新账号/未启用 5h 窗口时 rate_limit.primary_window 可能是 null；
        // 没有余额字段不代表整张卡失败，两个窗口各自有值时仍要显示。
        balanceOptional: true,
        currencyPath: '',
        detailPaths: [
          { label: '套餐', path: 'plan_type', kind: 'text' },
          { label: '5小时重置', path: 'rate_limit.primary_window.reset_at', kind: 'datetime' },
          { label: '周重置', path: 'rate_limit.secondary_window.reset_at', kind: 'datetime' },
        ],
        usageFields: [
          { label: '5小时剩余%', path: '100 - rate_limit.primary_window.used_percent' },
          { label: '本周剩余%', path: '100 - rate_limit.secondary_window.used_percent' },
        ],
        usageScale: false,
        divisor: 1,
        multiplier: 1,
        symbol: '%',
        decimals: 0,
        autoUnit: false,
      }
    case 'opencode-go':
      return {
        ...draft,
        preset: 'opencode-go',
        name: 'OpenCode Go',
        url: OPENCODE_USAGE_URL,
        authType: 'bearer',
        // 接口给的是「已用百分比」，卡片显示滚动窗口的剩余百分比。
        balancePath: '100 - usage.rolling.percent',
        balanceOptional: true,
        currencyPath: '',
        detailPaths: [
          { label: '5小时重置', path: 'usage.rolling.resetsAt', kind: 'datetime' },
          { label: '本周重置', path: 'usage.weekly.resetsAt', kind: 'datetime' },
          { label: '本月重置', path: 'usage.monthly.resetsAt', kind: 'datetime' },
        ],
        usageFields: [
          { label: '本周剩余%', path: '100 - usage.weekly.percent' },
          { label: '本月剩余%', path: '100 - usage.monthly.percent' },
        ],
        usageScale: false,
        divisor: 1,
        multiplier: 1,
        symbol: '%',
        decimals: 0,
        autoUnit: false,
      }
    case 'commandcode':
      return {
        ...draft,
        preset: 'commandcode',
        name: 'Command Code',
        url: 'https://api.commandcode.ai/alpha/billing/credits',
        authType: 'bearer',
        balancePath: 'credits.monthlyCredits',
        balanceOptional: true,
        currencyPath: '',
        detailPaths: [
          { label: '本月额度', path: 'credits.monthlyCreditsGranted' },
          { label: '5小时已用', path: 'credits.windowLimits.fiveHour.used' },
          { label: '7天已用', path: 'credits.windowLimits.weekly.used' },
          { label: '5小时重置', path: 'credits.windowLimits.fiveHour.resetAt', kind: 'datetime' },
          { label: '7天重置', path: 'credits.windowLimits.weekly.resetAt', kind: 'datetime' },
        ],
        usageFields: [
          {
            label: '5小时剩余',
            path: 'credits.windowLimits.fiveHour.cap - credits.windowLimits.fiveHour.used',
          },
          {
            label: '7天剩余',
            path: 'credits.windowLimits.weekly.cap - credits.windowLimits.weekly.used',
          },
        ],
        usageScale: true,
        divisor: 1,
        multiplier: 1,
        symbol: '',
        decimals: 2,
        autoUnit: false,
      }
    case 'custom':
    default:
      return draft
  }
}
