export function storageKey(workflowAgentId, accountId) {
  return 'tradewind.todo.v1/' + encodeURIComponent(workflowAgentId) + '/' + encodeURIComponent(accountId)
}

// Persist each boundary before making the next network call. A dropped reply is
// recovered using the original operation ID, content and absolute due time.
export async function submitTask({ task, account, save, invoke }) {
  let pending = { ...task }
  if (!pending.ticket || Date.now() >= pending.refreshAt) {
    if (!account.code) throw Error(account.notification || 'account_permission_required')
    const prepared = await invoke('prepare', {
      accountId: account.accountId, code: account.code, consent: true, operationId: pending.operationId,
    })
    if (!prepared.requestId || !prepared.ticket ||
        (pending.requestId && prepared.requestId !== pending.requestId)) throw Error('workflow_mismatch')
    pending = { ...pending, requestId: prepared.requestId, ticket: prepared.ticket, refreshAt: Date.now() + 8 * 60000 }
    save(pending)
  }
  let result
  try {
    result = await invoke('schedule', { ticket: pending.ticket, content: pending.content, sendAt: pending.sendAt })
  } catch (error) {
    if (error.message === 'invalid_ticket') save({ ...pending, ticket: '', refreshAt: 0 })
    throw error
  }
  if (!result.id || result.requestId !== pending.requestId) throw Error('workflow_mismatch')
  const confirmed = { operationId: pending.operationId, content: pending.content, sendAt: pending.sendAt,
    reminderId: result.id, requestId: pending.requestId }
  save(confirmed)
  return confirmed
}

export function absoluteTime(query) {
  if (!query?.sendAt) return ''
  const text = String(query.sendAt)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(text) || !Number.isFinite(Date.parse(text))) {
    throw Error('请提供包含时区的提醒时间')
  }
  return new Date(Date.parse(text)).toISOString()
}
