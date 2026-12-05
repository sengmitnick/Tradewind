import { createHmac } from 'node:crypto'
import { AgoraClient, Area } from 'agora-agents'
import agoraToken from 'agora-token'

function httpsOrigin(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin
  } catch {}
  return null
}

export function readVoiceConfig(env) {
  const appId = env.AGORA_APP_ID?.trim()
  const certificate = env.AGORA_APP_CERTIFICATE?.trim()
  const pipelineId = env.AGORA_PIPELINE_ID?.trim()
  const area = env.AGORA_AREA || 'CN'
  const whip = httpsOrigin(env.AGORA_WHIP_BASE_URL || (area === 'CN' ? '' : 'https://ap-webrtc-whip.ap.sd-rtn.com'))
  if (!/^[a-f0-9]{32}$/i.test(appId || '') || !/^[a-f0-9]{32}$/i.test(certificate || '') ||
      !pipelineId || pipelineId.length > 256 || /\s/.test(pipelineId) ||
      !['CN', 'AP', 'US', 'EU'].includes(area) || !whip ||
      (env.AGORA_AGENTS_API_BASE_URL && !httpsOrigin(env.AGORA_AGENTS_API_BASE_URL))) return null
  const origin = httpsOrigin(env.PUBLIC_ORIGIN)
  const host = env.OMNI_HOST || ''
  const vision = origin && /^[a-zA-Z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(host) && env.DASHSCOPE_API_KEY ?
    { origin, endpoint: 'https://' + host + '/compatible-mode/v1/chat/completions', key: env.DASHSCOPE_API_KEY } : null
  return { appId, certificate, pipelineId, area, whip, vision }
}

// Wire protocol: yodaos-project/agora-aiui-sdk, examples/server/token.js.
// The duplex gateway accepts a channel publish/subscribe JWT. The agent uses a
// separate Agora AccessToken for its own string RTC account.
export function whipCredential(config, channel, until) {
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
  const exp = Math.floor(until / 1000)
  const claims = { version: '1.0', appID: config.appId, streamID: channel, exp, action: 'pub', enableSubAuth: true }
  const body = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims)
  const signature = createHmac('sha256', config.certificate).update(body).digest('base64url')
  return { token: body + '.' + signature, tokenExpiresAt: exp * 1000 }
}

export function createVoiceAgentFactory(config, fetchImpl) {
  // The SDK reads AGORA_AGENTS_API_BASE_URL and appends the correct regional API path.
  const client = new AgoraClient({ area: Area[config.area], appId: config.appId,
    appCertificate: config.certificate, fetch: fetchImpl, timeoutInSeconds: 10, maxRetries: 0, logging: { silent: true } })
  return ({ id, channel, uid, deadline, mode, modelToken }) => {
    const botUid = 'agent-' + id
    let providerId
    let reconcileUntil = 0
    function credential(seconds) {
      const result = agoraToken.ConvoAITokenBuilder.buildToken(config.appId, config.certificate, channel, botUid, seconds, seconds)
      if (!result) throw Error('RTC credential unavailable')
      return result
    }
    const authorization = token => ({ headers: { Authorization: 'agora token=' + token } })
    async function leave(agentId) {
      try {
        await client.agents.stop({ appid: config.appId, agentId }, authorization(credential(60)))
      } catch (error) {
        if (error.statusCode !== 404) throw error
      }
    }
    return {
      async start() {
        const rtc = credential(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))
        try {
          const result = await client.agents.start({
            appid: config.appId, name: 'glance-' + id, pipeline_id: config.pipelineId,
            properties: { channel, token: rtc, agent_rtc_uid: botUid, remote_rtc_uids: [uid],
              enable_string_uid: true, idle_timeout: 60,
              ...(mode === 'camera' ? { llm: {
                vendor: 'custom', style: 'openai', url: config.vision.origin + '/v1/glance/voice/sessions/' + id + '/llm/chat/completions',
                api_key: modelToken, input_modalities: ['text'], params: { model: 'qwen3.6-plus' },
                system_messages: [{ role: 'system', content: '你正在和戴眼镜的人通话。用一两句自然的中文回答，只有本轮收到画面时才描述眼前环境。' }],
              } } : {}),
              ...(mode === 'video' ? { llm: {
                input_modalities: ['text', 'image'],
                params: { model: 'qwen3.6-plus', enable_thinking: false },
                system_messages: [{ role: 'system', content: '你在和戴眼镜的人视频通话。根据当前画面和问题，用一句自然的中文回答。看不清或没有画面就直接说明。' }],
              } } : {}) },
          }, authorization(rtc))
          if (!result?.agent_id) throw Error('Missing cloud agent ID')
          providerId = result.agent_id
        } catch (error) {
          // A dropped or failed response can follow a successful remote join.
          // A definitive client rejection means no agent was created.
          if (!(error.statusCode >= 400 && error.statusCode < 500 && ![408, 409, 429].includes(error.statusCode))) {
            reconcileUntil = Date.now() + 60_000
          }
          throw error
        }
      },
      async stop() {
        if (providerId) {
          await leave(providerId)
          providerId = null
        } else if (reconcileUntil) {
          const found = await client.agents.list({ appid: config.appId, channel, state: '0,1,2,3', limit: 100 },
            authorization(credential(60)))
          for await (const agent of found) {
            if (agent.agent_id && (!agent.channel || agent.channel === channel)) await leave(agent.agent_id)
          }
          if (Date.now() < reconcileUntil) throw Error('Cloud join reconciliation pending')
          reconcileUntil = 0
        }
      },
    }
  }
}
