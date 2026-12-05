import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'

const env = { ...process.env }
const enabled = env.GLANCE_RELAY_ENABLED === 'true'
const internalSecret = enabled ? env.OMNI_INTERNAL_SECRET || randomBytes(32).toString('hex') : ''
const workerEnv = {
  PATH: env.PATH, LANG: env.LANG || 'C.UTF-8', PYTHONUNBUFFERED: '1',
  OMNI_INTERNAL_SECRET: internalSecret, OMNI_HOST: env.OMNI_HOST || '',
  GLANCE_CONTROL_ORIGIN: 'http://127.0.0.1:' + (env.PORT || '4387'),
  DASHSCOPE_API_KEY: env.DASHSCOPE_API_KEY || '',
}
// The Node camera-call handler submits each complete MP4 to the workspace model.
// The legacy realtime media worker also needs these two provider settings.
env.OMNI_INTERNAL_SECRET = internalSecret

let worker
let restartTimer
let exitTimer
let stopping = false
const server = spawn(process.execPath, ['server.mjs'], { env, stdio: 'inherit' })

function startWorker() {
  worker = spawn('/opt/glance-venv/bin/python', ['-m', 'omni_sidecar.server'], {
    env: workerEnv, stdio: 'inherit',
  })
  worker.on('error', () => console.error('Glance media service failed to start'))
  worker.once('close', () => {
    worker = undefined
    if (!stopping) {
      console.error('Glance media service stopped, retrying in 3 seconds')
      restartTimer = setTimeout(startWorker, 3000)
    }
  })
}

function stop(signal) {
  if (stopping) return
  stopping = true
  clearTimeout(restartTimer)
  server.kill(signal)
  worker?.kill(signal)
  exitTimer = setTimeout(() => {
    server.kill('SIGKILL')
    worker?.kill('SIGKILL')
  }, 8000)
  exitTimer.unref()
}
process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))
server.on('error', () => console.error('Tradewind failed to start'))
server.once('close', (code, signal) => {
  process.exitCode = code ?? (stopping || signal === 'SIGTERM' ? 0 : 1)
  stop('SIGTERM')
})
if (enabled) startWorker()
