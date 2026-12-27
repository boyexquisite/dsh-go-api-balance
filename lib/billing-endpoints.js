// 只有在已知的官方 HTTPS 端点上才自动切换鉴权。代理站照用户配置发一次，
// 不依次尝试多种密钥或路径，不把自动模式变成跨域探测器。
const organizations = new Map([
  ['/v1/organization/costs', ['openai', 'cost']],
  ['/v1/organization/usage/completions', ['openai', 'usage']],
  ['/v1/organizations/cost_report', ['anthropic', 'cost']],
  ['/v1/organizations/usage_report/messages', ['anthropic', 'usage']],
])

export function automaticAuth (provider, url) {
  if (provider.preset !== 'auto' || provider.method === 'POST' || (provider.authType && provider.authType !== 'bearer') ||
      provider.headersText?.trim()) return provider
  const { origin, pathname } = new URL(url)
  const path = pathname.replace(/\/$/, '')
  if (origin === 'https://api.anthropic.com' && organizations.get(path)?.[0] === 'anthropic') {
    return { ...provider, authType: 'header', secretHeader: 'x-api-key', headersText: '{"anthropic-version":"2023-06-01"}' }
  }
  if (['https://open.bigmodel.cn', 'https://api.z.ai'].includes(origin) && path === '/api/monitor/usage/quota/limit') {
    return { ...provider, authType: 'header', secretHeader: 'Authorization' }
  }
  return provider
}

export function organizationEndpoint (provider, url, automatic) {
  const address = new URL(url)
  const kind = organizations.get(address.pathname.replace(/\/$/, ''))
  if (!kind || provider.method === 'POST') return null
  const [vendor, type] = kind
  const preset = provider.preset === vendor + '-cost' && type === 'cost' && !provider.balancePath
  if (!preset && !automatic) return null
  const claude = vendor === 'anthropic'
  const start = address.searchParams.get(claude ? 'starting_at' : 'start_time')
  const end = address.searchParams.get(claude ? 'ending_at' : 'end_time')
  const monthly = preset && provider.url.includes(claude ? '{month_start_utc_iso}' : '{month_start}') &&
    provider.url.includes(claude ? '{today_utc_iso}' : '{now}')
  return { vendor, type, monthly, emptyRange: monthly && start && start === end }
}

// 不把上个月失败后沿用的旧缓存标成“本月”。Claude 的完整日桶以 UTC 为界。
export function currentPeriod (provider, result, now) {
  if (provider.preset !== 'openai-cost' && provider.preset !== 'anthropic-cost') return true
  if (!result?.ok || !Number.isFinite(result.fetchedAt) || result.fetchedAt <= 0 || result.monthly === false) return true
  const a = new Date(result.fetchedAt)
  const b = new Date(now)
  return provider.preset === 'anthropic-cost'
    ? a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth()
    : a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()
}
