// 从独立的 ICU 日历取得宿主时区的日期与分钟。纯日期、上海自然日和 UTC 账期仍用固定断言。
export function calendarAt (ms, time = false) {
  const fmt = new Intl.DateTimeFormat('en', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const fields = Object.fromEntries(fmt.formatToParts(ms).map(item => [item.type, item.value]))
  const date = [fields.year, fields.month, fields.day].join('-')
  return time ? date + ' ' + fields.hour + ':' + fields.minute : date
}
