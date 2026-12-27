// 自定义 POST 可能是一次真正的模型调用。只有用户点开对应服务并确认后才能发送。
// 登录流程内部使用 POST 获取 token，不改变余额请求本身的刷新策略。
export function requiresConfirmation (provider) {
  if (!provider || typeof provider !== 'object') return false
  const isPost = (method) => typeof method === 'string' && method.trim().toUpperCase() === 'POST'
  if (isPost(provider.method)) return true
  // 用量地址也能单独配置请求方法，不能借主地址为 GET 绕开确认。
  return isPost(provider.usageMethod) && typeof provider.usageUrl === 'string' &&
    provider.usageUrl.trim() !== '' && Array.isArray(provider.usageFields) && provider.usageFields.length > 0
}
