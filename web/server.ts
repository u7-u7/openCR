import { assertLoopbackHost, createOpenCRWebServer } from './app.ts'

const rawHost = process.env.OPENCR_WEB_HOST ?? '127.0.0.1'
const host = assertLoopbackHost(rawHost)

const rawPort = process.env.OPENCR_WEB_PORT ?? '4173'
const port = Number(rawPort)
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
  console.error('OPENCR_WEB_PORT 必须为 0 到 65535 之间的整数')
  process.exit(1)
}

const { server, killAll } = createOpenCRWebServer()

server.listen(port, host, () => {
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const displayHost = host === '::1' ? '[::1]' : host
  console.log(`openCR Web 已启动：http://${displayHost}:${actualPort}（仅本机回环访问）`)
})

function shutdown() {
  killAll()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
