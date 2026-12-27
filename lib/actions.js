import { presetDraft } from './presets.js'
import { draftForm, emptyForm, parseDetailText, sessionOf } from './view.js'

function defaultName (address) {
  // 不取用户信息、端口、路径和查询参数。无效地址留给统一的保存校验报错。
  try {
    const host = new URL(address).hostname
    return host.length <= 24 ? host : '…' + host.slice(-23)
  } catch {
    return 'API'
  }
}

// 自动入口限定为一个 GET 查询。表单中未展示的请求头、请求体和其他 URL
// 即使由旧客户端连同整份表单发回来，也不能覆盖这个约定。
export function autoDraft (form, existing) {
  const seed = presetDraft('auto')
  const edit = existing?.preset === 'auto'
  const name = typeof form.name === 'string' ? form.name.trim() : ''
  const url = typeof form.url === 'string' ? form.url : ''
  return {
    ...seed,
    name: name || defaultName(url),
    url,
    secret: typeof form.secret === 'string' ? form.secret : '',
    ...(edit ? {
      enabled: form.enabled !== false,
      balancePath: form.balancePath,
      currencyPath: form.currencyPath,
      detailPaths: parseDetailText(form.detailText),
      divisor: form.divisor,
      multiplier: form.multiplier,
      decimals: form.decimals,
      symbol: form.symbol,
    } : {}),
  }
}

// 仅作用于打开面板的这次会话。不写配置，也不触发上游查询。
export function displayActions ({ state, updateView, patchEffect, refreshEffect }) {
  function change (update) {
    return async (scope, event) => {
      const session = sessionOf(state, scope)
      if (!update(session)) return []
      session.menuId = ''
      session.confirmDelete = null
      session.confirmRefreshId = ''
      updateView()
      return [patchEffect(scope, event), refreshEffect()]
    }
  }

  function toggle (field) {
    return change((session) => {
      if (session.formOpen || session.pickTemplate) return false
      session[field] = session[field] !== true
      return true
    })
  }

  function useAutomatic (automatic) {
    return change((session) => {
      if (!session.pickTemplate || session.formOpen) return false
      session.quickStart = automatic
      session.presetOrigin = automatic ? 'auto' : ''
      session.form = automatic ? draftForm(presetDraft('auto')) : emptyForm()
      return true
    })
  }

  return {
    'other-templates': useAutomatic(false),
    'quick-start': useAutomatic(true),
    'display-settings': toggle('displaySettings'),
    'toggle-privacy': toggle('privateMode'),
    'toggle-compact': toggle('compact'),
    'toggle-tint': toggle('plainCards'),
  }
}
