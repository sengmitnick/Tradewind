// The workflow's End node returns text with a marker and serialized tool output.
function parseReply(candidate) {
  let value = candidate
  for (let depth = 0; depth < 5; depth++) {
    if (typeof value === 'string') {
      try { value = JSON.parse(value.trim().replace(/^TRADEWIND_RESULT\s*/, '')) }
      catch { return null }
    }
    if (!value || typeof value !== 'object') return null
    if (value.error || value.requestId) return value
    value = value.output ?? value.response_json ?? value.data
  }
  return null
}

export function invokeTool(api, botId, op, payload) {
  const question = JSON.stringify({ op, ...payload })
  return new Promise((resolve, reject) => {
    const stream = api.agent.invokeAgentApi({ body: {
      agent_id: botId,
      conversation_id: crypto.randomUUID().replace(/-/g, ''),
      question,
    } })
    if (!stream) { reject(new Error('workflow_disconnected')); return }
    let content = ''
    let snapshot = null
    let output = null
    let done = false
    let endTimer
    const timer = setTimeout(() => finish(null, 'workflow_timeout'), 20000)
    function finish(value, error) {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(endTimer)
      try { stream.close() } catch {}
      if (error) reject(new Error(error))
      else resolve(value)
    }
    function tryFinish() {
      for (const candidate of [content, snapshot, output]) {
        const reply = parseReply(candidate)
        if (!reply) continue
        if (reply.error) {
          finish(null, typeof reply.error === 'string' ? reply.error : reply.error.code || 'workflow_error')
          return
        }
        const valid = typeof reply.requestId === 'string' &&
          (op === 'prepare' ? typeof reply.ticket === 'string' && reply.ticket : typeof reply.id === 'string' && reply.id)
        if (valid) { finish(reply); return }
      }
    }
    stream.onmessage = event => {
      if (done) return
      let data
      try { data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data } catch {}
      const message = data?.message
      if (message && (!data.step || data.step === 'content')) {
        if (typeof message.content === 'string') content += message.content
        else if (message.content) snapshot = message.content
        if (message.final_answer) snapshot = message.final_answer
      }
      if (message?.metadata?.output) output = message.metadata.output
      if (event.type === 'error') { finish(null, 'workflow_error'); return }
      const end = (event.type === 'end' || event.type === 'done') &&
        !(data?.step === 'action' && data?.status !== 'finish')
      if (end || endTimer || data?.status === 'finish') tryFinish()
      if (end && !done && !endTimer) endTimer = setTimeout(() => finish(null, 'workflow_empty_reply'), 1500)
    }
    stream.onerror = () => { if (!endTimer) finish(null, 'workflow_disconnected') }
  })
}
