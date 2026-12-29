import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_ROUTE = '/subagent-cleanup/catalog'
export const ROUTE_HEADER = 'x-subagent-cleanup'

export function resolveHome(explicitHome) {
  if (typeof explicitHome === 'string' && explicitHome.trim() !== '') {
    return path.resolve(explicitHome.trim())
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') {
    return path.resolve(process.env.DSH_HOME.trim())
  }
  return path.join(os.homedir(), '.dsh')
}

export function endpointMarkerPath(home) {
  return path.join(home, 'tmp', 'subagent-cleanup-endpoint.json')
}

export function readEndpointMarker(home) {
  const file = endpointMarkerPath(home)
  if (!fs.existsSync(file)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && typeof parsed.origin === 'string' && parsed.origin !== '') {
      return parsed
    }
  } catch { /* ignore corrupt marker */ }
  return null
}

export function isDshActiveRun(home) {
  const marker = readEndpointMarker(home)
  const pids = []
  if (marker?.alive === true) pids.push(marker.pid)
  try { pids.push(JSON.parse(fs.readFileSync(path.join(home, 'logs', 'active-run.json'), 'utf8')).pid) }
  catch { /* marker is sufficient on recent Web hosts */ }
  for (const value of pids) {
    const pid = Number(value)
    if (!Number.isInteger(pid) || pid <= 0) continue
    try {
      process.kill(pid, 0)
      return { active: true, pid }
    } catch (error) {
      if (error.code === 'EPERM') return { active: true, pid }
    }
  }
  return { active: false, pid: null }
}

// The Web host requires a signed browser session. Only consume a user-supplied
// login URL on stdin, never argv, marker files, logs, or an existing browser.
// Scope the ephemeral cookie to this exact endpoint and refuse redirects.
const sessions = new WeakMap()
async function signIn(endpoint) {
  if (process.stdin.isTTY) throw new Error('--login-stdin 需要管道输入 DSH Web 启动链接')
  let url
  try { url = new URL(fs.readFileSync(0, 'utf8').trim()) } catch { throw new Error('DSH Web 启动链接无效') }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    || url.origin !== endpoint.origin || url.username || url.password || url.pathname !== '/'
    || url.hash || !url.searchParams.get('token') || url.searchParams.getAll('token').length !== 1) {
    throw new Error('需要与本机插件端点同源的 DSH Web 启动链接')
  }
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  await res.body?.cancel()
  const cookies = res.headers.getSetCookie().map(v => v.split(';', 1)[0]).filter(v => !v.endsWith('='))
  if (res.status !== 303 || !cookies.length) throw new Error(`DSH Web 登录未成功 (HTTP ${res.status})`)
  sessions.set(endpoint, { origin: url.origin, cookie: cookies.join('; ') })
}

export async function pluginCall(endpoint, body, timeoutMs = 30_000) {
  const origin = String(endpoint.origin).replace(/\/+$/, '')
  const route = endpoint.route || DEFAULT_ROUTE
  let url
  try {
    const base = new URL(origin)
    if (base.origin !== origin || !['http:', 'https:'].includes(base.protocol)
        || !route.startsWith('/') || /[?#\\]/.test(route)) throw new Error()
    const dest = new URL(route, base)
    if (dest.origin !== base.origin || dest.username || dest.password) throw new Error()
    url = dest.href
  } catch { throw new Error('端点必须是纯 HTTP(S) 源地址与同源路径，不可包含登录信息') }
  const session = sessions.get(endpoint)
  if (session && session.origin !== origin) throw new Error('端点已变化，请重新登录')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...(session ? { cookie: session.cookie, origin } : {}),
        'content-type': 'application/json',
        [ROUTE_HEADER]: '1',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    if ([401, 403, 503].includes(res.status) && !res.headers.get('content-type')?.includes('application/json')) {
      throw new Error(`DSH 宿主未授权本次 CLI 请求 (HTTP ${res.status})，请使用已登录的设置页或 --login-stdin`)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`DSH 端点返回了非 JSON (HTTP ${res.status})`)
    }
    return { httpStatus: res.status, url, ...parsed }
  } finally {
    clearTimeout(timer)
  }
}

export async function resolvePluginEndpoint(home, explicitBase, explicitRoute, loginStdin = false) {
  const route = explicitRoute || DEFAULT_ROUTE
  let endpoint
  if (typeof explicitBase === 'string' && explicitBase.trim() !== '') {
    endpoint = { origin: explicitBase.trim().replace(/\/+$/, ''), route, source: 'arg' }
  } else {
    const marker = readEndpointMarker(home)
    if (!marker) return { ok: false, reason: `未找到插件端点文件 ${endpointMarkerPath(home)}（可能尚未加载插件或尚未重启 DSH）` }
    if (marker.alive === false) return { ok: false, reason: '插件端点文件标记为已停止 (alive=false)' }
    endpoint = { origin: marker.origin.replace(/\/+$/, ''), route: marker.route || route, source: 'marker' }
  }
  try {
    if (loginStdin) await signIn(endpoint)
    const status = await pluginCall(endpoint, { op: 'status' }, 5_000)
    if (status?.ok === true) return { ok: true, endpoint, status }
    return { ok: false, reason: status?.error || '插件状态探测失败' }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
