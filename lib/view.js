// 面板展示层：中英文案、视图 v2/v1、面板数据。纯函数。
import { AUTH_TYPES, PRESET_IDS } from './constants.js'
import { currentPeriod } from './billing-endpoints.js'
import { financialSummary, firstFigure, serviceName } from './summary.js'
import { requiresConfirmation } from './refresh-policy.js'
import { urlInputError, urlInputValue } from './url.js'
import {
  validCachedUnit,
  formatDateTime,
  formatUsage,
  sanitizeLabel,
  symbolForCurrency,
} from './format.js'

// 表单字段的视图上限（App 单次提交 ≤4 KiB，长文本字段收紧过，见报告）。
export const FORM_LIMITS = Object.freeze({
  url: 380,
  loginUrl: 260,
  secret: 600,
  username: 80,
  tokenPath: 80,
  tokenHeader: 48,
  tokenPrefix: 24,
  secretHeader: 48,
  secretParam: 48,
  balancePath: 100,
  currencyPath: 80,
  headersText: 180,
  bodyText: 180,
  detailText: 280,
  usageUrl: 280,
  usageArrayPath: 40,
  usageFieldsText: 120,
  extraUrl: 240,
  extraFieldsText: 100,
  siteBase: 300,
  name: 24,
  symbol: 8,
})

const MAX_DETAILS = 6
const MAX_ROWS = 24

const ZH = {
  title: 'API 余额',
  refresh: '刷新',
  formExpired: '表单已过期，请重新打开后保存',
  refreshOne: '刷新这张卡',
  refreshBusy: '这张卡正在刷新',
  manualOnly: '已跳过需确认的查询，点渠道名单独刷新',
  reset: '重置',
  confirmRequired: '只在单卡确认后查询',
  confirmRefresh: '确认查询一次',
  chargeWarning: '这次查询会发送 POST 请求，可能触发模型调用并扣费。',
  partial: '部分数据未更新',
  noRecords: '这段时间暂无记录',
  noCompleteDay: '本月尚无完整 UTC 日',
  noCompletePeriod: '本月计费周期刚开始',
  incomplete: { metrics: '账务明细', limits: '速率限制', unit: '计量单位', wallets: '钱包明细', applications: '应用清单', usage: '用量', extra: '附加信息' },
  autoTitle: '自动识别',
  autoHint: '填完整的 HTTPS 账务查询地址和密钥。默认用 Bearer 发起 GET。中转站需换算时会再查同站 /api/status，不附带密钥。',
  autoName: '名称可留空，默认用域名',
  autoDetails: '可选配置，仅需在自动识别漏掉字段时填写。',
  otherTemplates: '其他接入方式',
  display: '显示设置',
  hideAmounts: '隐藏金额和用量',
  revealAmounts: '显示金额和用量',
  compact: '切换到紧凑列表',
  fullCards: '切换到完整卡片',
  plainCards: '使用素色卡片',
  tintedCards: '使用彩色卡片',
  add: '添加服务',
  edit: '编辑',
  delete: '删除',
  save: '保存',
  cancel: '取消',
  emptyTitle: '还没有服务',
  emptyMessage: '添加一个接口地址和密钥，就能在这里看余额。',
  noServices: '还没有服务',
  noSelection: '先选一个服务',
  editConflict: '这个服务刚在别处被修改，请关掉表单重新打开',
  deleteConflict: '这个服务刚在别处被修改，本次没有删除',
  maskedUrl: '地址里的密钥参数被打了码，请把完整地址重新填一次',
  notFetched: '还没查过',
  disabled: '已停用',
  ok: '成功',
  fail: '失败',
  lastRefreshFailed: '刷新失败',
  lastSuccess: '上次成功',
  deleteConfirmQuestion: '确认删除？',
  untitled: '未命名服务',
  hiddenCards: (n) => `还有 ${n} 家服务未显示（面板空间有限）`,
  prevPage: '上一页',
  nextPage: '下一页',
  pageIndicator: (page, total) => `第 ${page}/${total} 页`,
  tabCommonLabel: '常用',
  tabAdvancedLabel: '高级',
  chooseTemplate: '选择服务类型',
  kimiCaption: '自动：/v1/users/me/balance · 区域决定国内 .cn / 海外 .ai',
  mimoCaption: '自动：/v1/platform/balance',
  openrouterCaption: '自动：/api/v1/key · 显示今日/本月花费',
  costCaption: '要组织 Admin key · 只显示本月花费，不是余额；选 OpenAI 或 Claude',
  codingCaption: '自动读订阅额度/剩余百分比和重置日期（编码 Agent 订阅，不是余额）',
  codexCaption: '只读 DSH 里已登录的 Codex 账号，不复制或另存令牌',
  deepseekCaption: '/user/balance · 自动读取各币种余额、充值和赠送明细',
  acedataCaption: '使用控制台邮箱和密码登录，按应用显示剩余量和近 7 天用量',
  acedataBearerCaption: '此服务使用 Ace 平台令牌。留空可沿用已保存的令牌。',
  acedataPassword: '控制台密码',
  acedataEmailLabel: '控制台邮箱',
  aihubmixCaption: '使用 Manage Key 查询账户余额、累计消费和请求数（不是 sk- API Key）。接口地址默认为项目作者部署的公共路由，可改成你自己的精确代理。',
  relayCaption: '填站点根地址或 OpenAI 接入地址（含 /v1 会自动去掉）；new-api 用 /api/data/self 看近 7 天用量，one-api 旧站用 /api/user/dashboard',
  relayKindLabel: '站点类型',
  presetLabel: '平台',
  relayNewapiLabel: 'new-api（推荐）',
  relayOneapiLabel: 'one-api（旧站）',
  costOpenaiLabel: 'OpenAI',
  costClaudeLabel: 'Claude',
  codingOpencodeLabel: 'OpenCode Go',
  codingCommandLabel: 'Command Code',
  siteRequired: '请填站点地址',
  siteInvalid: '站点地址要以 http:// 或 https:// 开头',
  balancePathHint: '点保存后可回来改；或按原始 JSON 对照',
  refreshFailed: '刷新失败，稍后再试',
  authNames: {
    bearer: 'Bearer 令牌',
    header: '自定义请求头',
    query: '查询参数',
    cookie: 'Cookie',
    basic: '账号密码（Basic）',
    login: '先登录取令牌',
  },
  presets: [
    { label: 'DeepSeek 官方', value: 'deepseek' },
    { label: 'Ace Data Cloud', value: 'acedata' },
    { label: 'new-api / one-api 中转', value: 'newapi' },
    { label: 'OpenRouter', value: 'openrouter' },
    { label: 'AIHubMix', value: 'aihubmix' },
    { label: 'OpenAI / Claude 花费', value: 'openai-cost' },
    { label: 'Codex 订阅额度', value: 'openai-codex' },
    { label: 'OpenCode Go / Command Code', value: 'opencode-go' },
    { label: '自定义', value: 'custom' },
  ],
  fields: {
    name: '名称',
    url: '接口地址',
    method: '请求方法',
    authType: '鉴权方式',
    secret: '密钥 / 令牌',
    secretHeader: '密钥请求头',
    secretParam: '密钥参数名',
    username: '用户名',
    loginUrl: '登录地址',
    tokenPath: '令牌字段路径',
    tokenHeader: '令牌请求头',
    tokenPrefix: '令牌前缀',
    balancePath: '余额字段路径',
    currencyPath: '币种字段路径',
    detailText: '明细字段（每行 标签=路径）',
    divisor: '除数',
    multiplier: '乘数',
    symbol: '货币符号',
    decimals: '小数位',
    headersText: '额外请求头（JSON）',
    bodyText: '请求体（JSON）',
    enabled: '启用',
    usageUrl: '用量接口地址（支持 {7d} / {now}）',
    usageArrayPath: '用量数组路径',
    usageFieldsText: '用量字段（每行 标签=路径）',
    usageScale: '用量按余额单位换算',
    extraUrl: '附加信息地址（可选，订阅等）',
    extraFieldsText: '附加信息字段（每行 标签=路径）',
    siteBase: '站点地址',
    region: '区域',
    autoUnit: '自动识别站点货币（推荐）',
  },
  secretPlaceholder: '已保存，留空不改',
  headersPlaceholder: '已保存，留空不改；JSON 对象，如 {"X-Api-Key":"…"}',
  bodyPlaceholder: '已保存，留空不改；JSON 请求体',
  clearExtraLabel: '清除已保存的请求头和请求体',
  secretPlaceholderNew: '填密钥或令牌',
  detailPlaceholder: '充值余额=balance_infos[0].topped_up_balance',
  usageUrlPlaceholder: 'https://…/api/data/self?start_timestamp={7d}&end_timestamp={now}',
  usageArrayPathPlaceholder: 'data',
  usageFieldsPlaceholder: '标签=路径，每行一条，最多 4 条',
  extraUrlPlaceholder: 'https://…/api/subscription/self',
  extraFieldsPlaceholder: '订阅剩余=a - b，每行一条，最多 4 条',
  siteBasePlaceholder: 'https://relay.example.com',
  upgradeHint: '当前 App 版本较旧，只能查看余额。升级 App 后可编辑服务。',
  pendingRefresh: '正在刷新',
  refreshed: (n, failed = 0) => (failed > 0 ? `已更新 ${n} 家 · ${failed} 家失败` : `已更新 ${n} 家`),
  saved: '已保存',
  deleted: '已删除',
  saveFailed: '保存失败，检查主机存储',
  // 启动时 config.json 读坏/版本不符（已备份成 .bad-*）：本次进程内不许拿空配置覆盖。
  configDamaged: '配置文件读不出来或版本不认识（已备份成 .bad-*），这次不写入；修好文件或重启后再试',
  secretRequired: '换了站点或平台，请重新填密钥',
  clearCredentials: '请求目标或方式改变，请先清空旧的额外请求头和请求体；保存后可重新填写',
  formClipWarn: '有旧字段超过表单长度上限，已截断显示；没改动的字段保存时仍用原值（要改长字段请直接改主机上的 config.json）。',
  tooMany: '最多 24 家服务',
  confirmDelete: (name) => `确定删除「${name || ''}」？`,
}

const EN = {
  title: 'API balance',
  refresh: 'Refresh',
  formExpired: 'Form expired. Reopen it to save.',
  refreshOne: 'Refresh this card',
  refreshBusy: 'Already refreshing this card',
  manualOnly: 'Tap the service name to confirm skipped requests',
  reset: 'Resets',
  confirmRequired: 'Manual confirmation required',
  confirmRefresh: 'Confirm one request',
  chargeWarning: 'This POST request may run a model and incur a charge.',
  partial: 'Some data unavailable',
  noRecords: 'No records in this period',
  noCompleteDay: 'No complete UTC day this month',
  noCompletePeriod: 'Monthly period just started',
  incomplete: { metrics: 'Billing details', limits: 'Rate limits', unit: 'Unit', wallets: 'Wallets', applications: 'Applications', usage: 'Usage', extra: 'Details' },
  autoTitle: 'Detect automatically',
  autoHint: 'Enter the full HTTPS billing URL and key. GET uses Bearer by default. For raw relay quotas, the same site’s /api/status may be read without a key.',
  autoName: 'Optional, defaults to the hostname',
  autoDetails: 'Only map fields here if automatic detection missed them.',
  otherTemplates: 'More connection options',
  display: 'Display settings',
  hideAmounts: 'Hide balances and usage',
  revealAmounts: 'Show balances and usage',
  compact: 'Use compact list',
  fullCards: 'Use full cards',
  plainCards: 'Use plain cards',
  tintedCards: 'Use tinted cards',
  add: 'Add service',
  edit: 'Edit',
  delete: 'Delete',
  save: 'Save',
  cancel: 'Cancel',
  emptyTitle: 'No services yet',
  emptyMessage: 'Add an endpoint and a key to see balances here.',
  noServices: 'No services yet',
  noSelection: 'Pick a service first',
  editConflict: 'This service was just changed elsewhere — reopen the form',
  deleteConflict: 'This service was just changed elsewhere — nothing was deleted',
  maskedUrl: 'The URL contains a masked key parameter — enter the full URL again',
  notFetched: 'Not fetched',
  disabled: 'Disabled',
  ok: 'OK',
  fail: 'Failed',
  lastRefreshFailed: 'Refresh failed',
  lastSuccess: 'Last success',
  deleteConfirmQuestion: 'Delete?',
  untitled: 'Untitled service',
  hiddenCards: (n) => `${n} more services hidden (panel space limit)`,
  prevPage: 'Previous',
  nextPage: 'Next',
  pageIndicator: (page, total) => `Page ${page}/${total}`,
  tabCommonLabel: 'Common',
  tabAdvancedLabel: 'Advanced',
  chooseTemplate: 'Choose a service type',
  kimiCaption: 'Automatic: /v1/users/me/balance · region picks .cn or .ai',
  mimoCaption: 'Automatic: /v1/platform/balance',
  openrouterCaption: 'Automatic: /api/v1/key · today and month spend',
  costCaption: 'Organization Admin key needed · monthly spend only, not a balance; pick OpenAI or Claude',
  codingCaption: 'Reads subscription quota/remaining percentages and reset dates (coding-agent subscription, not a balance)',
  codexCaption: 'Reads the signed-in Codex account from DSH; the token is not copied or stored here',
  deepseekCaption: 'Reads available balances and funding sources by currency',
  acedataCaption: 'Use your console email and password for application balances and 7-day usage',
  acedataBearerCaption: 'This service uses an Ace platform token. Leave it blank to keep the saved token.',
  acedataPassword: 'Console password',
  acedataEmailLabel: 'Console email',
  aihubmixCaption: 'Manage Key reads account balance, cumulative spend and requests (not an sk- API key). The default URL is the project author\'s public route; replace it with your own proxy if you prefer.',
  relayCaption: 'Site root or OpenAI base URL (/v1 is removed automatically); new-api usage comes from /api/data/self, older one-api from /api/user/dashboard',
  relayKindLabel: 'Site type',
  presetLabel: 'Platform',
  relayNewapiLabel: 'new-api (recommended)',
  relayOneapiLabel: 'one-api (legacy)',
  costOpenaiLabel: 'OpenAI',
  costClaudeLabel: 'Claude',
  codingOpencodeLabel: 'OpenCode Go',
  codingCommandLabel: 'Command Code',
  siteRequired: 'Enter the site URL',
  siteInvalid: 'Site URL must start with http:// or https://',
  balancePathHint: 'You can come back after saving, or compare with the raw JSON',
  refreshFailed: 'Refresh failed, try again later',
  authNames: {
    bearer: 'Bearer token',
    header: 'Custom header',
    query: 'Query parameter',
    cookie: 'Cookie',
    basic: 'Username / password (Basic)',
    login: 'Login for a token',
  },
  presets: [
    { label: 'DeepSeek official', value: 'deepseek' },
    { label: 'Ace Data Cloud', value: 'acedata' },
    { label: 'new-api / one-api relay', value: 'newapi' },
    { label: 'OpenRouter', value: 'openrouter' },
    { label: 'AIHubMix', value: 'aihubmix' },
    { label: 'OpenAI / Claude spend', value: 'openai-cost' },
    { label: 'Codex subscription quota', value: 'openai-codex' },
    { label: 'OpenCode Go / Command Code', value: 'opencode-go' },
    { label: 'Custom', value: 'custom' },
  ],
  fields: {
    name: 'Name',
    url: 'Endpoint URL',
    method: 'Method',
    authType: 'Auth',
    secret: 'Key / token',
    secretHeader: 'Key header',
    secretParam: 'Key parameter',
    username: 'Username',
    loginUrl: 'Login URL',
    tokenPath: 'Token path',
    tokenHeader: 'Token header',
    tokenPrefix: 'Token prefix',
    balancePath: 'Balance path',
    currencyPath: 'Currency path',
    detailText: 'Detail fields (label=path per line)',
    divisor: 'Divisor',
    multiplier: 'Multiplier',
    symbol: 'Currency symbol',
    decimals: 'Decimals',
    headersText: 'Extra headers (JSON)',
    bodyText: 'Request body (JSON)',
    enabled: 'Enabled',
    usageUrl: 'Usage URL (supports {7d} / {now})',
    usageArrayPath: 'Usage array path',
    usageFieldsText: 'Usage fields (label=path per line)',
    usageScale: 'Usage uses balance units',
    extraUrl: 'Extra info URL (optional, e.g. subscription)',
    extraFieldsText: 'Extra info fields (label=path per line)',
    siteBase: 'Site URL',
    region: 'Region',
    autoUnit: 'Detect site currency (recommended)',
  },
  secretPlaceholder: 'Saved, leave blank to keep',
  headersPlaceholder: 'Saved, leave blank to keep; JSON object, e.g. {"X-Api-Key":"…"}',
  bodyPlaceholder: 'Saved, leave blank to keep; JSON body',
  clearExtraLabel: 'Clear saved headers and body',
  secretPlaceholderNew: 'Enter key or token',
  detailPlaceholder: 'topped_up=balance_infos[0].topped_up_balance',
  usageUrlPlaceholder: 'https://…/api/data/self?start_timestamp={7d}&end_timestamp={now}',
  usageArrayPathPlaceholder: 'data',
  usageFieldsPlaceholder: 'label=path, one per line, at most 4',
  extraUrlPlaceholder: 'https://…/api/subscription/self',
  extraFieldsPlaceholder: 'remaining=a - b, one per line, at most 4',
  siteBasePlaceholder: 'https://relay.example.com',
  upgradeHint: 'This app is older and can only show balances. Update the app to edit services.',
  pendingRefresh: 'Refreshing',
  refreshed: (n, failed = 0) => (failed > 0 ? `Updated ${n} services · ${failed} failed` : `Updated ${n} services`),
  saved: 'Saved',
  deleted: 'Deleted',
  saveFailed: 'Save failed, check host storage',
  configDamaged: 'config.json could not be read or has an unknown version (backed up as .bad-*); nothing was written — fix the file or restart',
  secretRequired: 'Site or platform changed — enter the key again',
  clearCredentials: 'Request target or method changed — clear old extra headers and body first; you can add new ones after saving',
  formClipWarn: 'Some existing values exceeded the form limits and are shown truncated; fields you do not edit keep their original value on save (edit config.json on the host to change long values).',
  tooMany: 'At most 24 services',
  confirmDelete: (name) => `Delete "${name || ''}"?`,
}

export function words (locale) {
  return String(locale || 'zh').toLowerCase().startsWith('en') ? EN : ZH
}

export function hasComponent (caps, name) {
  return Boolean(caps && Array.isArray(caps.components) && caps.components.includes(name))
}

// 现代 App 才有的可编辑能力；view 与 data 两边用它判断 v1/v2，避免两边判定不一致。
export function isEditableCaps (caps) {
  return hasComponent(caps, 'form') && hasComponent(caps, 'textField') && hasComponent(caps, 'tabs')
}

export function emptyForm () {
  return {
    preset: 'custom',
    name: '',
    url: '',
    method: 'GET',
    authType: 'bearer',
    secret: '',
    secretSet: false,
    secretHeader: 'X-API-Key',
    secretParam: 'key',
    username: '',
    loginUserField: 'username',
    loginUrl: '',
    tokenPath: 'data.token',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    headersText: '',
    bodyText: '',
    // 「清掉已保存的自定义请求头/请求体」开关：表单不再回显旧值，留空=沿用，
    // 所以要有一个显式入口让用户表达「删除」。
    clearExtra: false,
    balancePath: '',
    currencyPath: '',
    detailText: '',
    divisor: 1,
    multiplier: 1,
    symbol: '¥',
    decimals: 2,
    enabled: true,
    usageUrl: '',
    usageMethod: 'GET',
    usageArrayPath: '',
    usageFieldsText: '',
    usageScale: false,
    extraUrl: '',
    extraFieldsText: '',
    siteBase: '',
    region: 'cn',
    autoUnit: true,
    // 编辑时若有旧值超过表单上限被截断，置 true 让视图给出提示。
    clipped: false,
  }
}

function text (value) {
  return typeof value === 'string' ? sanitizeLabel(value) : ''
}

function detailTextOf (rows) {
  if (!Array.isArray(rows)) return ''
  return rows
    .slice(0, MAX_DETAILS)
    .filter((row) => row && typeof row === 'object')
    .map((row) => `${text(row.label)}=${text(row.path)}`)
    .join('\n')
}

// '标签=路径' 多行文本 -> detailPaths（交给 core 校验，这里只拆分）。
export function parseDetailText (value) {
  if (typeof value !== 'string') return []
  const rows = []
  for (const raw of value.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const index = line.indexOf('=')
    if (index < 0) {
      rows.push({ label: '', path: line })
      continue
    }
    rows.push({ label: line.slice(0, index).trim(), path: line.slice(index + 1).trim() })
  }
  return rows
}

// 某个预设的表单是否真的显示该文本字段（用于截断提示与敏感字段收口）。
function formFieldVisible (preset, field) {
  // 自定义表单不显示 siteBase（它只是从 url 反推的中间值）。
  if (preset === 'custom') return field !== 'siteBase'
  if (preset === 'auto') return ['name', 'url', 'balancePath', 'currencyPath', 'detailText', 'symbol'].includes(field)
  if (preset === 'acedata') return field === 'name' || field === 'username'
  if (preset === 'aihubmix') return field === 'name' || field === 'url'
  if (preset === 'newapi' || preset === 'oneapi') return field === 'name' || field === 'siteBase'
  return field === 'name'
}

// 已保存的 provider -> 表单草稿：密钥一律不带出，只标记 secretSet。
export function providerForm (provider) {
  const source = provider && typeof provider === 'object' ? provider : {}
  const form = emptyForm()
  for (const key of Object.keys(form)) {
    if (key === 'secret' || key === 'secretSet' || key === 'detailText') continue
    // 自定义头/请求体可能直接写着凭据：表单里不带出旧值，保存时留空即沿用。
    if (key === 'headersText' || key === 'bodyText') continue
    if (source[key] !== undefined && source[key] !== null) form[key] = source[key]
  }
  form.preset = PRESET_IDS.includes(source.preset) ? source.preset : 'custom'
  form.secret = ''
  form.secretSet = true
  form.detailText = detailTextOf(source.detailPaths)
  form.usageFieldsText = detailTextOf(source.usageFields)
  form.extraFieldsText = detailTextOf(source.extraFields)
  form.siteBase = siteBaseOf(source.url)
  form.region = typeof source.url === 'string' && source.url.includes('moonshot.ai') ? 'global' : 'cn'
  form.autoUnit = source.autoUnit === true
  form.enabled = source.enabled !== false
  // 老配置里的值可能超过当前 maxLength：预填时按上限截断，避免 App 拒提交/静默截断。
  form.clipped = false
  const clippedOriginals = {}
  for (const [key, max] of Object.entries(FORM_LIMITS)) {
    if (typeof form[key] === 'string' && [...form[key]].length > max) {
      const original = form[key]
      const clipped = [...original].slice(0, max).join('')
      form[key] = clipped
      clippedOriginals[key] = { original, clipped }
    }
  }
  // 只对当前模板真正显示的字段提示截断：预设服务的隐藏字段由模板管理，
  // 它们超长（如订阅表达式）时不该吓用户「有字段被截断」。
  form.clipped = Object.keys(clippedOriginals).some((key) => formFieldVisible(form.preset, key))
  // 原值不放进 panelData（不可枚举），保存时若字段没被改过就用回原值。
  Object.defineProperty(form, 'clippedOriginals', { value: clippedOriginals, enumerable: false })
  return form
}

const SITE_SUFFIXES = ['/api/user/self', '/api/data/self']

// new-api 站点地址归一化：剥掉已知后台路径与 OpenAI 接入地址的 /v1，保留反代子路径。
export function normalizeSiteBase (input) {
  // 归一化会 new URL()，而 WHATWG 解析会静默删掉换行/制表符：
  // `https://a.com\n@evil.com/v1` 会变成 `https://a.com@evil.com`，真正连的是 evil.com。
  // 所以先按**原始输入**校验，任何变形都只能在原始输入安全之后发生；不安全就返回空，
  // 由调用方按“地址无效”处理（不能把非法输入洗成合法地址）。
  // 2026-11-28（审查「原始输入先校验」）：trim 也属于「变形」，必须先校验原文——
  // 否则「 https://a.com 」会被洗成合法地址，与严格原文校验的承诺不符。
  const raw = typeof input === 'string' ? input : ''
  if (raw === '') return ''
  // 原始输入先校验（控制字符在 trim 之前就拒），只容忍首尾普通空格。
  if (urlInputError(raw) !== '') return ''
  let value = urlInputValue(raw)
  value = value.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(value)) return value
  let url
  try {
    url = new URL(value)
  } catch {
    return value
  }
  let path = url.pathname.replace(/\/+$/, '')
  const stripSuffix = () => {
    const lower = path.toLowerCase()
    for (const suffix of SITE_SUFFIXES) {
      if (lower.endsWith(suffix)) {
        path = path.slice(0, -suffix.length).replace(/\/+$/, '')
        return true
      }
    }
    return false
  }
  stripSuffix()
  path = path.replace(/\/v1(?:\/.*)?$/i, '')
  path = path.replace(/\/+$/, '')
  stripSuffix()
  return `${url.protocol}//${url.host}${path}`
}

// 编辑反推：先剥已知后台后缀，再走归一化（旧数据里带 /v1 的地址也能修回根地址）。
function siteBaseOf (url) {
  let value = typeof url === 'string' ? url.trim() : ''
  if (value === '') return ''
  const lower = value.toLowerCase()
  for (const suffix of SITE_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      value = value.slice(0, -suffix.length)
      break
    }
  }
  return normalizeSiteBase(value)
}

// 模板草稿（presetDraft 的输出）-> 表单值：数组拼文本、siteBase 留空等用户填。
export function draftForm (draft) {
  const source = draft && typeof draft === 'object' ? draft : {}
  const form = emptyForm()
  for (const key of Object.keys(form)) {
    if (key === 'secret' || key === 'secretSet' || key === 'detailText' || key === 'usageFieldsText' || key === 'extraFieldsText' || key === 'siteBase') continue
    if (source[key] !== undefined && source[key] !== null) form[key] = source[key]
  }
  form.preset = PRESET_IDS.includes(source.preset) ? source.preset : 'custom'
  form.secret = typeof source.secret === 'string' ? source.secret : ''
  form.secretSet = false
  form.detailText = detailTextOf(source.detailPaths)
  form.usageFieldsText = detailTextOf(source.usageFields)
  form.extraFieldsText = detailTextOf(source.extraFields)
  form.siteBase = ''
  form.region = source.region === 'global' ? 'global' : 'cn'
  form.autoUnit = source.autoUnit === true
  return form
}

// 每个面板会话一份编辑态：宿主给 view/data 的 scope 带 sessionId（features 面板为空）。
// 不同会话不能共用一份表单——A 面板填的草稿会出现在 B 面板，排队保存时还会写到
// 另一家服务上（审查 P1-1/P1-2）。没有 sessionId 时仍用 state 本身，
// 保持旧路径（单测、features 面板、旧宿主）行为不变。
const MAX_SESSIONS = 32
const DISPLAY_DEFAULTS = {
  quickStart: false,
  displaySettings: false,
  compact: false,
  privateMode: false,
  plainCards: false,
  confirmRefreshId: '',
  v2: false,
}

export function sessionKeyOf (scope) {
  const id = scope && typeof scope === 'object' ? scope.sessionId : undefined
  return typeof id === 'string' && id !== '' ? id : ''
}

export function sessionOf (state, scope) {
  const current = state && typeof state === 'object' ? state : createState()
  const key = sessionKeyOf(scope)
  if (key === '') return current
  if (!(current.sessions instanceof Map)) current.sessions = new Map()
  let session = current.sessions.get(key)
  if (!session) {
    session = {
      ...DISPLAY_DEFAULTS,
      formOpen: false,
      pickTemplate: false,
      editingId: '',
      presetOrigin: '',
      editGeneration: '',
      form: emptyForm(),
      editClipped: {},
      // 卡片菜单 / 删除确认 / 页码也是「这个面板正在干什么」的临时态，必须按会话分开：
      // 手机+平板同时开面板时，A 点「添加/编辑」曾把 B 的「删除→确认」清掉，B 再点确认
      // 就静默取消；分页也互相顶（2026-12-01 复审，留到这一轮修的其实同一类问题）。
      menuId: '',
      confirmDelete: null,
      page: 0,
      // 面板里打码过的 URL 原文（见 emittedForm）：保存时把打码值还原回去。
      masks: new Map(),
    }
    current.sessions.set(key, session)
    // 会话表不能无限长（复审 P3-4）：超过上限就丢最早的那条（表单草稿是可重建的临时态）。
    while (current.sessions.size > MAX_SESSIONS) {
      const oldest = current.sessions.keys().next()
      if (oldest.done) break
      current.sessions.delete(oldest.value)
    }
  }
  return session
}

// 视图/数据层读 state.formXxx：非默认会话用原型链代理，其余字段（config/results/page…）
// 仍走 state，避免把整份状态复制一遍。
export function stateForSession (state, scope) {
  const current = state && typeof state === 'object' ? state : createState()
  const session = sessionOf(current, scope)
  if (session === current) return current
  const facade = Object.create(current)
  for (const key of Object.keys(DISPLAY_DEFAULTS)) facade[key] = session[key] ?? DISPLAY_DEFAULTS[key]
  facade.formOpen = session.formOpen
  facade.form = session.form
  facade.pickTemplate = session.pickTemplate
  facade.editingId = session.editingId
  facade.presetOrigin = session.presetOrigin
  facade.editClipped = session.editClipped
  // 卡片菜单/删除确认/页码：读会话自己那一份，别的面板点开菜单不会画到本面板上。
  facade.menuId = session.menuId
  facade.confirmDelete = session.confirmDelete
  facade.page = session.page
  // 同一个 Map 实例：emittedForm 往里写、mergeFormValues 从里读，必须落在会话身上。
  facade.masks = session.masks instanceof Map ? session.masks : (session.masks = new Map())
  return facade
}

export function createState (overrides = {}) {
  const state = {
    config: {
      v: 1,
      providers: [],
      settings: { refreshOnOpen: true, timeoutMs: 12000 },
    },
    results: {},
    // 每个面板会话一份编辑态（sessionOf 懒建；这里显式给空表，类型与运行时形状一致）
    sessions: new Map(),
    formOpen: false,
    pickTemplate: false,
    editingId: '',
    // 打开表单时的模板（切换平台下拉时不变），保存时用来判断默认名/符号要不要跟着换。
    presetOrigin: '',
    form: emptyForm(),
    // 没有 sessionId 的宿主（旧 App / features 面板 / 单测）仍读写这三个字段；
    // 有 sessionId 时由 sessionOf 的会话记录接管（见 stateForSession 的 facade）。
    menuId: '',
    confirmDelete: null,
    locale: 'zh-CN',
    // 卡片分页：节点预算装不下的服务原来直接消失（连编辑/删除入口都没有）。
    page: 0,
    now: null,
    // 编辑时被截断的旧字段原值（不随 panelData 下发）。
    editClipped: {},
    // 启动时配置读坏/版本不符：本次进程内禁止「自动创建空配置」（审计 2026-12-12 P1-3）。
    configDamaged: false,
    viewServed: false,
    ...DISPLAY_DEFAULTS,
    ...(overrides && typeof overrides === 'object' ? overrides : {}),
  }
  return state
}

function bind (path) {
  return { $: `data.${path}` }
}

function providerList (state) {
  const providers = state && state.config && Array.isArray(state.config.providers) ? state.config.providers : []
  return providers.slice(0, MAX_ROWS)
}

function resultOf (state, provider) {
  if (!state || !state.results || typeof state.results !== 'object') return null
  const result = state.results[provider.id]
  if (!result || typeof result !== 'object') return null
  if (!currentPeriod(provider, result, clockNow(state))) return null
  // 2026-11-28（复审 ab-test P1-2）：缓存结果必须和当前配置同 generation。
  // 别的实例改过这家服务、本实例又保存了别家时，内存里的旧结果会被合并进来的新配置
  // 「认领」，卡片就显示旧站余额——只在 ensureReady 校验是不够的，取值口必须再挡一次。
  const generation = typeof provider.generation === 'string' ? provider.generation : ''
  const resultGeneration = typeof result.generation === 'string' ? result.generation : ''
  if (generation !== '' && resultGeneration !== generation) return null
  if (!validCachedUnit(result.unit)) {
    const partial = Array.isArray(result.partial) ? result.partial : []
    return { ...result, unit: null, partial: ['unit', ...partial.slice(0, 7)] }
  }
  return result
}

function clockNow (state) {
  const now = state && state.now
  if (typeof now === 'function') {
    const value = now()
    return Number.isFinite(Number(value)) ? Number(value) : Date.now()
  }
  return Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now()
}

// 有效单位：自动识别的 result.unit 优先，否则用 provider 自己的换算/符号/小数位。
export function unitOf (provider, result) {
  const source = provider && typeof provider === 'object' ? provider : {}
  if (source.preset === 'commandcode') return { divisor: 1, multiplier: 1, symbol: '', decimals: 2, usageScale: true }
  if (['newapi', 'oneapi'].includes(source.preset) && Array.isArray(result?.partial) && result.partial.includes('unit')) {
    return { divisor: 1, multiplier: 1, symbol: '', decimals: 0, usageScale: source.usageScale === true }
  }
  const unit = result && result.unit && typeof result.unit === 'object' ? result.unit : null
  const pick = (key) => (unit && unit[key] !== undefined && unit[key] !== null ? unit[key] : source[key])
  // 配了 currencyPath 的服务按接口返回的币种代码选符号（DeepSeek 国际账号 USD 等）。
  const currencySymbol = source.currencyPath && result && typeof result.currency === 'string'
    ? symbolForCurrency(result.currency)
    : ''
  const symbol = unit && unit.symbol !== undefined && unit.symbol !== null
    ? unit.symbol
    : (currencySymbol || source.symbol)
  return {
    divisor: pick('divisor'),
    multiplier: pick('multiplier'),
    symbol,
    decimals: pick('decimals'),
    usageScale: source.usageScale === true,
  }
}

// 同一份内容模型提供 v1 行、v2 卡片和菜单。未返回的指标不创建视图节点。
function clipSubtitle (value) {
  const chars = [...value]
  if (chars.length <= 60) return value
  return `${chars.slice(0, 59).join('')}…`
}

function cachedRefreshError (result) {
  return result?.ok === true ? text(result.lastError) || text(result.error) : ''
}

function resultStatus (result, w, now) {
  const at = (stamp) => {
    const value = formatDateTime(stamp, now)
    return value === '—' ? '' : ' · ' + value
  }
  if (cachedRefreshError(result) !== '') {
    return w.lastRefreshFailed + at(result.lastErrorAt) + ' · ' + w.lastSuccess + at(result.fetchedAt).replace(' · ', ' ')
  }
  const partial = Array.isArray(result.partial) && result.partial.length > 0
  if (result.ok && !partial && result.notice === 'no-records') return w.noRecords + at(result.fetchedAt)
  if (result.ok && !partial && result.notice === 'period-not-started') {
    return (result.ledger === 'anthropic' ? w.noCompleteDay : w.noCompletePeriod) + at(result.fetchedAt)
  }
  return (result.ok === true ? partial ? w.partial : w.ok : w.fail) + at(result.fetchedAt)
}

function resultError (result, w) {
  if (!result) return ''
  return sanitizeLabel(result.ok === false ? text(result.error) || w.fail : cachedRefreshError(result), 120)
}

function unavailableParts (result, w) {
  if (!Array.isArray(result?.partial)) return ''
  const labels = new Set()
  for (const field of result.partial.slice(0, 8)) {
    if (typeof field === 'string' && Object.hasOwn(w.incomplete, field)) labels.add(w.incomplete[field])
  }
  return [...labels].join(w === EN ? ', ' : '、')
}

function quotaTone (value) {
  if (value === null || !Number.isFinite(value)) return 'info'
  if (value >= 50) return 'good'
  if (value >= 20) return 'warn'
  return 'bad'
}

function serviceModel (provider, state, w, now, locale) {
  const enabled = provider.enabled !== false
  const masked = state.privateMode === true
  const result = enabled ? resultOf(state, provider) : null
  const unit = unitOf(provider, result)
  const summary = financialSummary(provider, masked ? null : result, unit, locale)
  // 主请求失败时独立用量仍可见，但不能把它提升为成功余额。
  const first = result?.ok === true ? firstFigure(summary) : null
  const name = serviceName(provider, w.untitled)
  let status = !enabled ? w.disabled : result ? resultStatus(result, w, now) : w.notFetched
  if (enabled && requiresConfirmation(provider) && !result) status = w.confirmRequired
  const error = masked ? '' : resultError(result, w)
  const english = w === EN
  if (summary.available !== undefined) {
    const flag = english ? summary.available ? 'Available' : 'Unavailable' : summary.available ? '可用' : '不可用'
    status = status.startsWith(w.ok) ? flag + status.slice(w.ok.length) : flag + ' · ' + status
  }
  const balance = masked && enabled ? '••••' : first?.value || ''
  const slots = []
  if (result && !masked && Array.isArray(result.usage)) {
    for (const item of result.usage.slice(0, 4)) {
      if (!item || typeof item.label !== 'string') continue
      const value = formatUsage(unit, item, locale)
      if (value === '—') continue
      slots.push({ label: sanitizeLabel(item.label, 32), value })
      if (slots.length === 2) break
    }
  }
  const quota = summary.windows.slice(0, 2).map((row) => ({
    label: row.label, value: row.value, tone: quotaTone(row.progress),
  }))
  const card = {
    name,
    // 兼容早期 App 读取 data.cards。新版仅在有主指标时绑定 balance。
    balance: !masked && provider.preset !== 'auto' && result?.balance == null &&
      !Array.isArray(result?.windows) && !result?.ledger ? '—' : balance || '—',
    usage0: slots[0] || null, usage1: slots[1] || null,
    ...(provider.preset === 'openai-codex' ? { quota } : {}),
    status,
    error,
  }
  let subtitle = status
  if (result && !masked) {
    const figures = slots.filter((slot) => slot.label !== first?.label || slot.value !== first?.value)
      .map((slot) => (slot.label + ' ' + slot.value).trim())
    const contextual = result.balance == null || result.wallets?.length > 1 ||
      ['auto', 'acedata', 'openrouter', 'openai-cost', 'anthropic-cost', 'commandcode', 'opencode-go', 'openai-codex'].includes(provider.preset)
    const label = first && contextual ? first.label : ''
    const suffix = cachedRefreshError(result) || [label, ...figures].filter(Boolean).join(' · ')
    if (suffix) subtitle += ' · ' + suffix
  }
  const tone = !result ? 'muted' : error || summary.available === false ? 'bad'
    : Array.isArray(result.partial) && result.partial.length ? 'warn' : 'good'
  const row = { title: name, subtitle: clipSubtitle(subtitle), ...(balance ? { trailing: balance } : {}), tone }
  return { card, row, summary, result }
}

// 面板数据里绝对不能出现的东西（2026-11-28 复审 P1-2 / 宿主 recon.md:719-725）：
// 请求头/请求体全文、URL 里的凭据类 query 参数。这层打码对**所有**订阅者生效——
// 连产生草稿的那个会话也只拿到打码后的值，明文只留在插件状态的会话里。
const MASK = '***'
const SENSITIVE_QUERY_RE = /(token|secret|password|passwd|pwd|key|apikey|api[-_]key|auth|authorization|signature|sig|credential|jwt|session|ticket|code)/i
// 只有单个字母/两个字母的短参数名（`?k=` 这种）按全名精确匹配，避免把 task/look 误伤。
const SENSITIVE_SHORT_NAMES = new Set(['k', 't', 'sk', 'ak', 'sig'])
const MASKED_URL_FIELDS = ['url', 'siteBase', 'loginUrl', 'usageUrl', 'extraUrl']

function isSensitiveParam (name) {
  const lower = String(name).toLowerCase()
  return SENSITIVE_SHORT_NAMES.has(lower) || SENSITIVE_QUERY_RE.test(lower)
}

function safeDecode (value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function isSensitiveName (name) {
  if (isSensitiveParam(name)) return true
  const decoded = safeDecode(name)
  return decoded !== name && isSensitiveParam(decoded)
}

// 解析不了的草稿（相对地址等）用原文正则打码：只在参数名命中时才替换值。
// 同时覆盖 query 与 fragment（`#token=...`），并且不改写不敏感参数的原始编码。
function maskRawQuery (text) {
  let masked = false
  const out = text.replace(/([?&#]([^=&#?\s]+))=([^&#\s]*)/g, (match, pair, name, value) => {
    if (value === '' || !isSensitiveName(name)) return match
    masked = true
    return `${pair}=${MASK}`
  })
  return { value: out, masked }
}

/** URL 里的凭据类 query 参数 / userinfo 打码；返回 { value, masked }。 */
export function maskUrlQuery (value) {
  if (typeof value !== 'string' || value === '') return { value, masked: false }
  if (!/[?&#@]/.test(value)) return { value, masked: false }
  let masked = false
  let out = value
  // userinfo（user:pass@）也是凭据，一并抹掉。直接在原串上替换，保留路径/参数的原始编码。
  const authority = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/.exec(out)
  if (authority) {
    const [, scheme, hostPart, rest] = authority
    const at = hostPart.lastIndexOf('@')
    if (at !== -1) {
      const cred = hostPart.slice(0, at)
      const host = hostPart.slice(at + 1)
      const maskedCred = cred.includes(':') ? `${MASK}:${MASK}` : MASK
      out = `${scheme}${maskedCred}@${host}${rest}`
      masked = true
    }
  }
  // 2026-12-18 审计 P3-1：fragment 里的 token/access_token 以前不参与 searchParams，
  // 会原样进 panelData；这里用原文正则同时处理 query 与 fragment。
  const raw = maskRawQuery(out)
  if (raw.masked) {
    out = raw.value
    masked = true
  }
  return masked ? { value: out, masked } : { value, masked: false }
}

/**
 * 保存时把面板里打码过的 URL 还原成原文。
 * 2026-11-28 第三轮复审 R3-2：不能靠「整串相等」——用户改了路径/别的参数就还原不上，
 * `***` 会被当值写进配置（真实 token 静默丢失）。改成**按参数**还原：
 *   - 只认同一 origin、且新路径是旧路径的前缀（`/balance` → `/balance/v2` 可以）；
 *   - 值仍是 `***` 的参数用原文里的同名参数填回；
 *   - 换了 origin / 路径前缀对不上 / 找不到原文 → unresolved=true，由调用方拒绝保存。
 */
export function resolveMaskedUrl (incoming, original) {
  if (typeof incoming !== 'string' || !incoming.includes(MASK)) return { value: incoming, unresolved: false }
  if (typeof original !== 'string' || original === '') return { value: incoming, unresolved: true }
  let next, prev
  try {
    next = new URL(incoming)
    prev = new URL(original)
  } catch {
    return { value: incoming, unresolved: true }
  }
  const prevPath = prev.pathname.replace(/\/+$/, '')
  const samePlace = next.origin === prev.origin &&
    (next.pathname === prev.pathname || prevPath === '' || next.pathname.startsWith(`${prevPath}/`))
  if (!samePlace) return { value: incoming, unresolved: true }
  // 2026-12-18 审计 P3-1：不再经 URLSearchParams 取值再 encodeURIComponent 回填
  // （会把 `+` 改写成 `%20`、弄坏原始凭据）。直接从原文按参数名找 raw 值，原样填回。
  const rawValues = new Map()
  const paramRe = /([?&#])([^=&#?\s]+)=([^&#\s]*)/g
  let found
  while ((found = paramRe.exec(original)) !== null) {
    const [, , name, rawValue] = found
    if (rawValue === '' || !isSensitiveName(name)) continue
    rawValues.set(name, rawValue)
    const decoded = safeDecode(name)
    if (decoded !== name) rawValues.set(decoded, rawValue)
  }
  let unresolved = false
  const out = incoming.replace(/([?&#])([^=&#?\s]+)=\*\*\*(?=&|#|$)/g, (match, sep, name) => {
    const rawValue = rawValues.get(name) ?? rawValues.get(safeDecode(name))
    if (rawValue === undefined) {
      unresolved = true
      return match
    }
    return `${sep}${name}=${rawValue}`
  })
  // 还剩 `***`：说明有个参数在原文里找不到对应值，不能猜。
  if (unresolved || out.includes(MASK)) return { value: incoming, unresolved: true }
  return { value: out, unresolved: false }
}

/**
 * 下发用表单：secret / headersText / bodyText 一律清空，URL 里的凭据参数打码。
 * 打码后的值记进会话的 `masks`，保存时按参数还原（见 resolveMaskedUrl）。
 */
function emittedForm (session, form) {
  const source = form && typeof form === 'object' ? form : emptyForm()
  const out = { ...source, secret: '' }
  if (typeof source.headersText === 'string' && source.headersText !== '') out.headersText = ''
  if (typeof source.bodyText === 'string' && source.bodyText !== '') out.bodyText = ''
  const masks = session && typeof session === 'object' ? session : null
  let maskTable = null
  if (masks !== null) {
    // 只清空、不换实例：stateForSession 的 facade 和会话共用同一个 Map。
    if (!(masks.masks instanceof Map)) masks.masks = new Map()
    maskTable = masks.masks
    maskTable.clear()
  }
  for (const field of MASKED_URL_FIELDS) {
    if (typeof source[field] !== 'string' || source[field] === '') continue
    const { value, masked } = maskUrlQuery(source[field])
    out[field] = value
    if (masked && maskTable !== null) maskTable.set(field, { value, original: source[field] })
  }
  return out
}

// 面板数据模型：cards 与 providers 同序；密钥永不出现。
// opts.rows 显式指定要不要生成 v1 用的 rows（多订阅者场景：老 App 和新 App 同时在线，
// 不能因为最后一次 view 请求把 state.v2 置真就让老面板收不到 rows）。
export function panelData (state, caps = {}, opts = {}) {
  // opts.scope：只下发这个面板自己的表单草稿（见 sessionOf）；别的会话的草稿不会跟着广播。
  const current = stateForSession(state, opts && opts.scope)
  const w = words(caps && caps.locale ? caps.locale : current.locale)
  const locale = caps && caps.locale ? caps.locale : current.locale
  const now = clockNow(current)
  const providers = providerList(current)
  const form = current.form && typeof current.form === 'object' ? current.form : emptyForm()
  const entries = providers.map((provider) => serviceModel(provider, current, w, now, locale))
  const data = {
    cards: entries.map((entry) => entry.card),
    formOpen: current.formOpen === true,
    // 防御纵深：secret/请求头/请求体/URL 凭据参数都不随 panelData 下发（见 emittedForm）。
    form: emittedForm(current, form),
  }
  // 同一订阅可能有多个版本的客户端。完整快照在桥接层按 32 KiB 校验。
  const wantRows = opts && typeof opts.rows === 'boolean' ? opts.rows : current.v2 !== true
  if (wantRows) data.rows = entries.map((entry) => entry.row)
  if (Buffer.byteLength(JSON.stringify(data)) > 32000) {
    // 只精简旧客户端的冗余字段，保留所有名称、状态、主指标及稳定的索引。
    for (const card of data.cards) {
      card.usage0 = card.usage1 = null
      if (card.quota) card.quota = []
      card.error = sanitizeLabel(card.error, 40)
    }
    for (const row of data.rows || []) row.subtitle = sanitizeLabel(row.subtitle, 32)
  }
  return data
}

function textField (w, key, maxLength, extra = {}) {
  return {
    type: 'textField',
    label: w.fields[key],
    bind: `data.form.${key}`,
    maxLength,
    ...extra,
  }
}

function selectField (w, key, options, extra = {}) {
  return {
    type: 'select',
    label: w.fields[key],
    bind: `data.form.${key}`,
    options,
    ...extra,
  }
}

function numberField (w, key, extra = {}) {
  return {
    type: 'number',
    label: w.fields[key],
    bind: `data.form.${key}`,
    min: 0.000001,
    max: 1e12,
    ...extra,
  }
}

function authChoices (w) {
  return AUTH_TYPES.map((value) => ({ label: w.authNames[value], value }))
}

function secretField (w, form) {
  const acePassword = form.preset === 'acedata' && form.authType === 'login'
  return textField(w, 'secret', FORM_LIMITS.secret, {
    ...(acePassword ? { label: w.acedataPassword } : {}),
    required: form.secretSet !== true,
    placeholder: form.secretSet === true ? w.secretPlaceholder : acePassword ? w.acedataPassword : w.secretPlaceholderNew,
  })
}

function nameField (w, required) {
  return textField(w, 'name', FORM_LIMITS.name, { required })
}

function formNode (w, fields) {
  return { type: 'form', submit: 'save', submitLabel: w.save, children: fields }
}

function enabledToggle (w) {
  return { type: 'toggle', label: w.fields.enabled, bind: 'data.form.enabled' }
}

// 自定义服务：常用 / 高级两个页签。
function customFieldTabs (w, form) {
  const commonFields = [
    nameField(w, true),
    textField(w, 'url', FORM_LIMITS.url, { required: true }),
    selectField(w, 'method', ['GET', 'POST']),
    selectField(w, 'authType', authChoices(w)),
    secretField(w, form),
    textField(w, 'secretHeader', FORM_LIMITS.secretHeader),
    textField(w, 'secretParam', FORM_LIMITS.secretParam),
    textField(w, 'username', FORM_LIMITS.username),
    textField(w, 'loginUrl', FORM_LIMITS.loginUrl),
    textField(w, 'balancePath', FORM_LIMITS.balancePath, {
      placeholder: w.balancePathHint,
    }),
    textField(w, 'symbol', FORM_LIMITS.symbol),
  ]
  const advancedFields = [
    textField(w, 'tokenPath', FORM_LIMITS.tokenPath),
    textField(w, 'tokenHeader', FORM_LIMITS.tokenHeader),
    textField(w, 'tokenPrefix', FORM_LIMITS.tokenPrefix),
    textField(w, 'currencyPath', FORM_LIMITS.currencyPath),
    textField(w, 'detailText', FORM_LIMITS.detailText, {
      multiline: true,
      maxLines: 6,
      placeholder: w.detailPlaceholder,
    }),
    numberField(w, 'divisor'),
    numberField(w, 'multiplier'),
    { type: 'stepper', label: w.fields.decimals, bind: 'data.form.decimals', min: 0, max: 4, step: 1 },
    // 自定义头/请求体里常带凭据（Authorization、X-API-Key…），编辑时不再把旧值下发，
    // 只在保存时按“留空=保留原值”沿用（与 secret 同一套语义）。
    textField(w, 'headersText', FORM_LIMITS.headersText, {
      multiline: true, maxLines: 4, placeholder: w.headersPlaceholder,
    }),
    textField(w, 'bodyText', FORM_LIMITS.bodyText, {
      multiline: true, maxLines: 4, placeholder: w.bodyPlaceholder,
    }),
    ...(form.secretSet === true
      ? [{ type: 'toggle', label: w.clearExtraLabel, bind: 'data.form.clearExtra' }]
      : []),
    textField(w, 'usageUrl', FORM_LIMITS.usageUrl, { placeholder: w.usageUrlPlaceholder }),
    textField(w, 'usageArrayPath', FORM_LIMITS.usageArrayPath, { placeholder: w.usageArrayPathPlaceholder }),
    textField(w, 'usageFieldsText', FORM_LIMITS.usageFieldsText, {
      multiline: true,
      maxLines: 4,
      placeholder: w.usageFieldsPlaceholder,
    }),
    { type: 'toggle', label: w.fields.usageScale, bind: 'data.form.usageScale' },
    textField(w, 'extraUrl', FORM_LIMITS.extraUrl, { placeholder: w.extraUrlPlaceholder }),
    textField(w, 'extraFieldsText', FORM_LIMITS.extraFieldsText, {
      multiline: true,
      maxLines: 4,
      placeholder: w.extraFieldsPlaceholder,
    }),
    { type: 'toggle', label: w.fields.enabled, bind: 'data.form.enabled' },
  ]
  return [{
    type: 'tabs',
    items: [
      { label: w.tabCommonLabel, children: commonFields },
      { label: w.tabAdvancedLabel, children: advancedFields },
    ],
  }]
}

// 模板上方那行说明文字（样式统一，7 个模板共用）。
function captionNode (value) {
  return { type: 'text', text: value, style: { size: 'caption', color: 'gray' } }
}

// 只填名称/密钥的模板（DeepSeek / MiMo / OpenRouter）表单完全同构，只是说明不同。
function simpleForm (w, form, caption) {
  return [captionNode(caption), formNode(w, [nameField(w, false), secretField(w, form), enabledToggle(w)])]
}

function automaticForm (w, form, editing) {
  const fields = [
    textField(w, 'url', FORM_LIMITS.url, { required: true, placeholder: 'https://api.example.com/balance' }),
    secretField(w, form),
    textField(w, 'name', FORM_LIMITS.name, { placeholder: w.autoName }),
  ]
  if (editing) {
    return formNode(w, [{
      type: 'tabs',
      items: [
        { label: w.tabCommonLabel, children: [...fields, enabledToggle(w)] },
        { label: w.tabAdvancedLabel, children: [
          captionNode(w.autoDetails),
          textField(w, 'balancePath', FORM_LIMITS.balancePath),
          textField(w, 'currencyPath', FORM_LIMITS.currencyPath),
          textField(w, 'detailText', FORM_LIMITS.detailText, {
            multiline: true, maxLines: 6, placeholder: w.detailPlaceholder,
          }),
          textField(w, 'symbol', FORM_LIMITS.symbol),
          numberField(w, 'divisor'), numberField(w, 'multiplier'),
          { type: 'stepper', label: w.fields.decimals, bind: 'data.form.decimals', min: 0, max: 4, step: 1 },
        ] },
      ],
    }])
  }
  return formNode(w, fields)
}

// 按 preset 只显示关键字段；模板上方给一行 caption 说明自动化了什么。
function formViews (state, w) {
  const form = state.form && typeof state.form === 'object' ? state.form : emptyForm()
  switch (form.preset) {
    case 'auto':
      return [captionNode(w.autoHint), automaticForm(w, form, Boolean(state.editingId))]
    case 'deepseek':
      return simpleForm(w, form, w.deepseekCaption)
    case 'acedata':
      if (state.editingId && form.authType === 'bearer') return simpleForm(w, form, w.acedataBearerCaption)
      return [
        captionNode(w.acedataCaption),
        formNode(w, [
          nameField(w, false),
          {
            type: 'textField',
            label: w.acedataEmailLabel,
            bind: 'data.form.username',
            maxLength: FORM_LIMITS.username,
            required: true,
          },
          secretField(w, form),
          enabledToggle(w),
        ]),
      ]
    case 'kimi':
      return [
        captionNode(w.kimiCaption),
        formNode(w, [
          nameField(w, false),
          selectField(w, 'region', [
            { label: '国内 (.cn)', value: 'cn' },
            { label: '海外 (.ai)', value: 'global' },
          ]),
          secretField(w, form),
          enabledToggle(w),
        ]),
      ]
    case 'mimo':
      return simpleForm(w, form, w.mimoCaption)
    case 'aihubmix':
      return [
        captionNode(w.aihubmixCaption),
        formNode(w, [
          nameField(w, false),
          textField(w, 'url', FORM_LIMITS.url, {
            required: true,
            placeholder: 'https://your-proxy.example/aihubmix-balance/api/user/self',
          }),
          secretField(w, form),
          enabledToggle(w),
        ]),
      ]
    case 'openrouter':
      return simpleForm(w, form, w.openrouterCaption)
    case 'openai-cost':
    case 'anthropic-cost':
      return [
        captionNode(w.costCaption),
        formNode(w, [
          nameField(w, false),
          selectField(w, 'preset', [
            { label: w.costOpenaiLabel, value: 'openai-cost' },
            { label: w.costClaudeLabel, value: 'anthropic-cost' },
          ], { label: w.presetLabel, onChange: 'preset-change' }),
          secretField(w, form),
          enabledToggle(w),
        ]),
      ]
    case 'openai-codex':
      return [
        captionNode(w.codexCaption),
        formNode(w, [nameField(w, false), enabledToggle(w)]),
      ]
    case 'opencode-go':
    case 'commandcode':
      return [
        captionNode(w.codingCaption),
        formNode(w, [
          nameField(w, false),
          selectField(w, 'preset', [
            { label: w.codingOpencodeLabel, value: 'opencode-go' },
            { label: w.codingCommandLabel, value: 'commandcode' },
          ], { label: w.presetLabel, onChange: 'preset-change' }),
          secretField(w, form),
          enabledToggle(w),
        ]),
      ]
    case 'newapi':
    case 'oneapi': {
      const fields = [
        nameField(w, false),
        selectField(w, 'preset', [
          { label: w.relayNewapiLabel, value: 'newapi' },
          { label: w.relayOneapiLabel, value: 'oneapi' },
        ], { label: w.relayKindLabel, onChange: 'preset-change' }),
        textField(w, 'siteBase', FORM_LIMITS.siteBase, {
          required: true,
          placeholder: w.siteBasePlaceholder,
        }),
        secretField(w, form),
        {
          type: 'toggle',
          label: w.fields.autoUnit,
          bind: 'data.form.autoUnit',
          onChange: 'auto-unit',
        },
        enabledToggle(w),
      ]
      // 自动识别货币时不需要手填；关掉后符号/除数/乘数都可改（站点改过 quota_per_unit 也能对）。
      if (form.autoUnit !== true) {
        fields.push(textField(w, 'symbol', FORM_LIMITS.symbol))
        fields.push(numberField(w, 'divisor'))
        fields.push(numberField(w, 'multiplier'))
      }
      return [
        captionNode(w.relayCaption),
        formNode(w, fields),
      ]
    }
    default:
      return [formNode(w, customFieldTabs(w, form))]
  }
}

// 新增时直接给出自动识别入口，特殊认证与手动映射由其他接入方式提供。
function templatePickerView (state, w) {
  if (state.pickTemplate !== true) return []
  if (state.quickStart) {
    return [
      { type: 'text', text: w.autoTitle, style: { size: 'title', weight: 'semibold' } },
      captionNode(w.autoHint),
      automaticForm(w, state.form, false),
      { type: 'actions', items: [
        { label: w.otherTemplates, icon: 'list', action: 'other-templates' },
        { label: w.cancel, icon: 'clear', action: 'form-cancel' },
      ] },
    ]
  }
  // 只有需要其他接入方式时才到这里。具体凭据和说明在所选表单中展示。
  const choices = []
  for (let index = 0; index < w.presets.length; index += 3) {
    choices.push({
      type: 'actions',
      items: w.presets.slice(index, index + 3).map((preset) => ({
        label: preset.label, action: { id: 'choose-template', args: { preset: preset.value } },
      })),
    })
  }
  return [
    { type: 'text', text: w.chooseTemplate, style: { size: 'title', weight: 'semibold' } },
    ...choices,
    { type: 'actions', items: [
      { label: w.autoTitle, icon: 'sparkle', action: 'quick-start' },
      { label: w.cancel, icon: 'clear', action: 'form-cancel' },
    ] },
  ]
}

// 手机侧栏的卡片内容区只有约 192 dp。渠道名用原生折叠标题，给右侧箭头留位。
// 颜色按账务含义区分；App 负责在深浅主题上校正对比度。
const CARD_THEME = {
  wallet: { background: '#3285EE', ink: '#67B2FF' },
  points: { background: '#0AAFA4', ink: '#4CDFC8' },
  limit: { background: '#8663F4', ink: '#C2A4FF' },
  window: { background: '#448BE9', ink: '#81AEFF' },
  spend: { background: '#218EAD', ink: '#59CEE7' },
}

function columns (children) {
  return children.length === 1 ? children[0] : { type: 'row', style: { columns: 'equal', gap: 'M' }, children }
}

function displayWidth (value) {
  return [...value].reduce((sum, ch) => sum + (/[^\x00-\xff]/.test(ch) ? 2 : 1), 0)
}

function amountSize (value) {
  const width = displayWidth(value)
  return width <= 5 ? 'title' : width <= 9 ? 'subtitle' : 'body'
}

function figureNode (field, caps, main = null) {
  const value = main?.value ?? field.value
  const style = main
    ? { size: amountSize(field.value), weight: 'bold', ...(main.color ? { color: main.color } : {}) }
    : { size: 'body', weight: 'semibold' }
  if (!hasComponent(caps, 'metric')) {
    return { type: 'stack', style: { gap: 'S' }, children: [
      captionNode(field.label), { type: 'text', text: value, style },
    ] }
  }
  return {
    type: 'metric', label: field.label, value, style,
    ...(field.trend ? { trend: field.trend } : {}),
  }
}

function detailLine (field, w) {
  return field.label + '  ' + field.value + (field.reset ? ' · ' + w.reset + ' ' + field.reset : '')
}

function windowNode (field, caps, w) {
  // 进度条右侧不限制宽度，会挤掉左侧，甚至挤出整张卡。只给短百分比画条，
  // 窗口名称和重置时间另起可折行的一行。绝对量、特殊单位均保留原始文案。
  const parts = /^(.*?)(?:\s*·\s*|\s+)?(剩余(?:比例)?|已用(?:比例)?|Remaining|Used|left)$/i.exec(field.label)
  if (field.progress === null || !hasComponent(caps, 'progress') || !parts ||
      !/^[<>]?\d{1,3}(?:\.\d+)?%$/.test(field.value) || field.value.length > 7) {
    return { type: 'text', text: detailLine(field, w), style: { weight: 'semibold' } }
  }
  const remaining = field.used ? 100 - field.progress : field.progress
  // 160 dp 宽、两倍字号下，99.99% 和「剩余」不能并排。较长的值独占一行。
  const separate = field.value.length > 4
  const title = [separate ? field.label : parts[1], field.reset && w.reset + ' ' + field.reset].filter(Boolean).join(' · ')
  const bar = {
    type: 'progress',
    ...(!separate ? { label: parts[2].replace('比例', '').replace(/^Remaining$/i, 'Left') } : {}),
    value: field.progress, max: 100, caption: field.value,
    tone: remaining < 20 ? 'bad' : remaining < 50 ? 'warn' : 'info',
  }
  return title ? { type: 'stack', style: { gap: 'S' }, children: [captionNode(title), bar] } : bar
}

function cardMenu (provider, state, w) {
  const id = provider.id
  const button = (label, name, icon) => ({ label, ...(icon ? { icon } : {}), action: { id: name, args: { id } } })
  if (state.confirmDelete?.id === id) {
    return [{ type: 'actions', items: [
      button(w.deleteConfirmQuestion, 'card-delete-confirm', 'delete'),
      button(w.cancel, 'card-delete-cancel'),
    ] }]
  }
  if (state.confirmRefreshId === id && requiresConfirmation(provider)) {
    return [
      { type: 'callout', tone: 'warn', text: w.chargeWarning },
      { type: 'actions', items: [
        button(w.confirmRefresh, 'card-refresh-confirm'), button(w.cancel, 'card-refresh-cancel'),
      ] },
    ]
  }
  const enabled = provider.enabled !== false
  return [
    ...(enabled && requiresConfirmation(provider) ? [{ type: 'callout', tone: 'warn', text: w.chargeWarning }] : []),
    { type: 'actions', items: [
      ...(enabled ? [button(w.refreshOne, 'card-refresh', 'refresh')] : []),
      button(w.edit, 'card-edit', 'edit'), button(w.delete, 'card-delete', 'delete'),
    ] },
  ]
}

// keyValue 平分宽度，放大字体后可能把小数拆成两行。用原生富文本给数字留整行，
// 短中文标签按半个汉字补齐间距。正文保留同样的值，供不支持 spans 的客户端读取。
function fieldNodes (fields, caps, w) {
  if (!fields.length) return []
  if (fields.length > 12) return detailBlocks(fields, w)
  if (!hasComponent(caps, 'text')) {
    const rows = []
    for (let i = 0; i < fields.length; i += 2) {
      rows.push(columns(fields.slice(i, i + 2).map(item => figureNode(item, caps))))
    }
    return rows
  }
  const align = fields.filter(item => /^[\u3400-\u9fff\d]+$/.test(item.label) && displayWidth(item.label) <= 10)
  const width = Math.max(0, ...align.map(item => displayWidth(item.label)))
  return fields.map(item => {
    if (item.trend || displayWidth(item.label) > 16 || displayWidth(item.value) > 12) return figureNode(item, caps)
    const padding = align.includes(item) ? Math.min(4, width - displayWidth(item.label)) : 0
    const gap = '\u2002'.repeat(2 + padding)
    const value = item.value.replace(/ (?=(次|积分|Token|tokens|calls|pts|quota|配额|分)$)/, '\u00a0')
    return {
      type: 'text', text: detailLine(item, w), style: { size: 'caption' },
      spans: [{ text: item.label + gap, color: 'gray' }, { text: value, weight: 'semibold' }],
    }
  })
}

function figuresOf (summary) {
  return [...(summary.main ? [summary.main] : []), ...summary.windows, ...summary.fields]
}

// 一条账目保持完整。每个 text 的协议上限为 2,000 字符。
function detailBlocks (fields, w) {
  const blocks = []
  for (const item of fields) {
    const line = detailLine(item, w)
    const last = blocks.at(-1)
    if (last && last.text.length + 1 + line.length <= 1900) last.text += '\n' + line
    else blocks.push({ type: 'text', text: line })
  }
  return blocks
}

function cardHeader (name, id, menu, open, fold) {
  if (fold) return { type: 'collapsible', label: name, ...(open ? { expanded: true } : {}), children: menu }
  // 不支持折叠容器的旧版面板沿用服务端开关。按钮允许长名称换行。
  const label = name + (open ? '\u00a0⌃' : '\u00a0›')
  return { type: 'actions', items: [{ label, action: { id: 'card-menu', args: { id } } }] }
}

function cardView (provider, index, model, state, w, caps, packed = false) {
  const { card, summary, result } = model
  const path = 'cards[' + index + ']'
  const confirming = state.confirmDelete?.id === provider.id || state.confirmRefreshId === provider.id
  const open = state.menuId === provider.id
  const fold = hasComponent(caps, 'collapsible')
  const small = state.compact && !confirming
  const masked = state.privateMode && provider.enabled !== false
  const surface = state.plainCards || !result || provider.enabled === false
  const theme = CARD_THEME[summary.theme]
  const first = firstFigure(summary)
  /** @type {Array<{type: string, [property: string]: unknown}>} */
  const children = []
  const menu = []
  const exceptional = !result?.ok || cachedRefreshError(result) || result.notice ||
    result.partial?.length || summary.available === false || (!masked && !first)
  if (exceptional) children.push(captionNode(bind(path + '.status')))
  else if (!confirming) menu.push(captionNode(bind(path + '.status')))
  if (masked) {
    children.push({ type: 'text', text: '••••', style: { size: 'title', weight: 'bold' } })
  } else if (result) {
    if (small || packed) {
      // 紧凑模式或大账本只压缩行距和组件数，不改变可见字段。
      children.push(...detailBlocks(figuresOf(summary), w))
    } else {
      if (summary.main) {
        const value = card.balance === '—' ? summary.main.value : bind(path + '.balance')
        children.push(figureNode(summary.main, caps, { value, color: surface ? null : theme.ink }))
      }
      const { windows, fields } = summary
      if (windows.length) {
        children.push(columns(windows.slice(0, 2).map((item) => windowNode(item, caps, w))))
        if (windows.length >= 3) children.push(windowNode(windows[2], caps, w))
        children.push(...detailBlocks(windows.slice(3), w))
      }
      children.push(...fieldNodes(fields, caps, w))
    }
    if (card.error) children.push({ type: 'callout', tone: 'bad', text: bind(path + '.error') })
    const incomplete = unavailableParts(result, w)
    if (incomplete && !masked) children.push({ type: 'callout', tone: 'warn', text: w.partial + ' · ' + incomplete })
  }
  const style = small ? { gap: 'S' } : {
    ...(surface ? { card: 'surface' } : { card: 'tinted', background: theme.background }),
    padding: 'S', gap: 'S',
  }
  // 确认态独立显示，点收起或翻页不能留下藏在折叠区中的扣费或删除按钮。
  if (confirming) return {
    type: 'stack', style, children: [
      { type: 'text', text: card.name, style: { weight: 'semibold' } },
      ...children, ...cardMenu(provider, state, w),
    ],
  }
  if (fold || open) menu.push(...cardMenu(provider, state, w))
  const header = cardHeader(card.name, provider.id, menu, open, fold)
  const body = { type: 'stack', style: { padding: 'M', gap: 'S' }, children }
  return { type: 'stack', style, children: [header, body, ...(!fold && open ? menu : [])] }
}

function countNodes (value) {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countNodes(item), 0)
  if (!value || typeof value !== 'object') return 0
  let count = typeof value.type === 'string' ? 1 : 0
  for (const item of Object.values(value)) count += countNodes(item)
  return count
}

function emptyView (w, caps) {
  if (hasComponent(caps, 'emptyState')) {
    return {
      type: 'emptyState',
      title: w.emptyTitle,
      message: w.emptyMessage,
      icon: 'wallet',
      action: { label: w.add, icon: 'add', action: 'add' },
    }
  }
  return { type: 'callout', tone: 'info', text: w.emptyMessage }
}

// 视图节点预算（App 上限 120，留出 tabs 等解析余量）。
const VIEW_NODE_BUDGET = 112
// 普通页面放八家。大账本按服务分页，给标题、管理操作和错误提示预留一半空间。
export const CARD_PAGE_SIZE = 8
const PAGE_DETAIL_BYTES = 16000

export function servicePages (state, locale) {
  const now = clockNow(state)
  const w = words(locale)
  const pages = [[]]
  let bytes = 0
  for (const [index, provider] of providerList(state).entries()) {
    const model = serviceModel(provider, state, w, now, locale)
    const figures = figuresOf(model.summary)
    // v1 列表每项还有独立的 title/subtitle 字段，给大量短项目留出相应余量。
    const rows = figures.length + model.summary.windows.filter(item => item.reset).length
    const cost = Math.max(rows * 32, Buffer.byteLength(JSON.stringify(detailBlocks(figures, w))))
    const current = pages.at(-1)
    if (current.length === CARD_PAGE_SIZE || (current.length && bytes + cost > PAGE_DETAIL_BYTES)) {
      pages.push([])
      bytes = 0
    }
    pages.at(-1).push({ provider, index, model })
    bytes += cost
  }
  return pages
}

function currentPage (state, w) {
  const pages = servicePages(state, w === EN ? 'en' : 'zh')
  const page = Math.min(Math.max(0, Number.isInteger(state.page) ? state.page : 0), pages.length - 1)
  const navigation = []
  if (pages.length > 1) {
    navigation.push(captionNode(w.pageIndicator(page + 1, pages.length)), {
      type: 'actions',
      items: [
        ...(page > 0 ? [{ label: w.prevPage, icon: 'collapse', action: 'page-prev' }] : []),
        ...(page < pages.length - 1 ? [{ label: w.nextPage, icon: 'expand', action: 'page-next' }] : []),
      ],
    })
  }
  return { entries: pages[page], navigation }
}

function displayOptions (state, w) {
  return {
    type: 'actions', items: [
      { label: state.privateMode ? w.revealAmounts : w.hideAmounts, icon: 'account', action: 'toggle-privacy' },
      { label: state.compact ? w.fullCards : w.compact, icon: 'list', action: 'toggle-compact' },
      { label: state.plainCards ? w.tintedCards : w.plainCards, icon: 'palette', action: 'toggle-tint' },
    ],
  }
}

function panelViewV2 (state, w, caps) {
  const providers = providerList(state)
  const frame = (children) => ({ v: 2, accent: 'app', type: 'stack', style: { gap: 'M' }, children })
  // 表单独占面板。24 家时从第一屏就能填，不在下面再堆一组刷新和添加按钮。
  if (state.formOpen === true) {
    return frame([
      ...(state.form?.clipped === true ? [captionNode(w.formClipWarn)] : []),
      ...formViews(state, w),
      { type: 'actions', items: [{ label: w.cancel, icon: 'clear', action: 'form-cancel' }] },
    ])
  }
  if (state.pickTemplate === true) return frame(templatePickerView(state, w))
  const actions = {
    type: 'actions', items: [
      { label: w.refresh, icon: 'refresh', action: 'refresh' },
      { label: w.add, icon: 'add', action: 'add' },
      ...(providers.length ? [{ label: w.display, icon: 'settings', action: 'display-settings' }] : []),
    ],
  }
  if (!providers.length) return frame([emptyView(w, caps), actions])
  const { entries, navigation: tail } = currentPage(state, w)
  if (state.displaySettings) tail.push(displayOptions(state, w))
  tail.push(actions)
  const render = ({ provider, index, model }, packed) => cardView(provider, index, model, state, w, caps, packed)
  const cards = entries.map(entry => render(entry, false))
  // 优先把节点最多的卡换成多行账目。页码和全局绑定保持不变。
  let view = frame([...cards, ...tail])
  if (countNodes(view) <= VIEW_NODE_BUDGET && Buffer.byteLength(JSON.stringify(view)) <= 32000) return view
  const cost = (card) => countNodes(card) + Buffer.byteLength(JSON.stringify(card)) / 256
  const order = cards.map((card, i) => ({ i, cost: cost(card) })).sort((a, b) => b.cost - a.cost)
  for (const { i } of order) {
    cards[i] = render(entries[i], true)
    view = frame([...cards, ...tail])
    if (countNodes(view) <= VIEW_NODE_BUDGET && Buffer.byteLength(JSON.stringify(view)) <= 32000) break
  }
  return view
}

// 老 App（缺 form/textField/tabs）退成 v1 只读列表摘要 + 升级提示。
function panelViewV1 (state, w, caps) {
  const providers = providerList(state)
  /** @type {Array<{type: string, [property: string]: unknown}>} */
  const children = [{
    type: 'actions',
    items: [{ label: w.refresh, icon: 'refresh', action: 'refresh' }],
  }]
  if (providers.length === 0) {
    children.push({ type: 'callout', tone: 'info', text: w.emptyMessage })
  } else if (hasComponent(caps, 'text')) {
    // 支持正文的旧版面板也给出所有账目，并保留实时主值和状态绑定。
    const { entries, navigation } = currentPage(state, w)
    for (const { index, model: { row, summary, card } } of entries) {
      const line = (path) => ({ type: 'text', text: bind(path) })
      const first = row.trailing ? firstFigure(summary) : null
      const other = [...summary.windows, ...summary.fields].filter(item => item !== first)
      children.push({ type: 'stack', children: [
        line('rows[' + index + '].title'),
        line('cards[' + index + '].status'),
        ...(first ? [{ type: 'text', text: first.label + (first.reset ? ' · ' + w.reset + ' ' + first.reset : '') }] : []),
        ...(row.trailing ? [line('rows[' + index + '].trailing')] : []),
        ...detailBlocks(other, w),
        ...(card.error ? [line('cards[' + index + '].error')] : []),
      ] })
    }
    children.push(...navigation)
  } else if (hasComponent(caps, 'list')) {
    // 只支持列表的客户端按项目分行。金额放在副标题独占一行，不和名称争抢行尾。
    const { entries, navigation } = currentPage(state, w)
    for (const { index, model: { card, summary, row } } of entries) {
      /** @type {Array<{title: string | {$: string}, subtitle?: string | {$: string}, tone?: string}>} */
      const items = [{ title: bind('rows[' + index + '].title'), subtitle: bind('cards[' + index + '].status'), tone: row.tone }]
      if (card.error) items.push({ title: bind('cards[' + index + '].error'), tone: 'bad' })
      const first = row.trailing ? firstFigure(summary) : null
      if (state.privateMode && row.trailing) items.push({ title: bind('rows[' + index + '].trailing') })
      for (const field of figuresOf(summary)) {
        items.push({
          title: field.label,
          subtitle: field === first ? bind('rows[' + index + '].trailing') : field.value,
        })
        if (field.reset) items.push({ title: w.reset, subtitle: field.reset })
      }
      for (let i = 0; i < items.length; i += 50) {
        children.push({ type: 'list', items: items.slice(i, i + 50) })
      }
    }
    children.push(...navigation)
  } else {
    // 未报告原生能力的早期桥接只识别整份 rows 绑定。
    children.push({ type: 'list', items: bind('rows') })
  }
  children.push({ type: 'callout', tone: 'info', text: w.upgradeHint })
  return { type: 'stack', children }
}

export function panelView (state, caps = {}, scope = undefined) {
  const current = stateForSession(state, scope)
  const w = words(caps && caps.locale ? caps.locale : current.locale)
  return isEditableCaps(caps) ? panelViewV2(current, w, caps) : panelViewV1(current, w, caps)
}
