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
  const file = path.join(home, 'logs', 'active-run.json')
  if (!fs.existsSync(file)) return { active: false, pid: null }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const pid = Number(data?.pid)
    if (!Number.isInteger(pid) || pid <= 0) return { active: false, pid: null }
    try {
      process.kill(pid, 0)
      return { active: true, pid }
    } catch {
      return { active: false, pid }
    }
  } catch {
    return { active: false, pid: null }
  }
}

export async function pluginCall(endpoint, body, timeoutMs = 30_000) {
  const origin = String(endpoint.origin).replace(/\/+$/, '')
  const route = endpoint.route || DEFAULT_ROUTE
  const url = `${origin}${route}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [ROUTE_HEADER]: '1',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`${url} 返回了非 JSON (HTTP ${res.status}): ${text.slice(0, 200) || '(空)'}`)
    }
    return { httpStatus: res.status, url, ...parsed }
  } finally {
    clearTimeout(timer)
  }
}

export async function resolvePluginEndpoint(home, explicitBase, explicitRoute) {
  const route = explicitRoute || DEFAULT_ROUTE
  if (typeof explicitBase === 'string' && explicitBase.trim() !== '') {
    const endpoint = { origin: explicitBase.trim().replace(/\/+$/, ''), route, source: 'arg' }
    try {
      const status = await pluginCall(endpoint, { op: 'status' }, 5_000)
      if (status?.ok === true) return { ok: true, endpoint, status }
      return { ok: false, reason: status?.error || '插件返回非 ok', endpoint }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error), endpoint }
    }
  }

  const marker = readEndpointMarker(home)
  if (!marker) {
    return { ok: false, reason: `未找到插件端点文件 ${endpointMarkerPath(home)}（可能尚未加载插件或尚未重启 DSH）` }
  }
  if (marker.alive === false) {
    return { ok: false, reason: '插件端点文件标记为已停止 (alive=false)' }
  }
  const endpoint = { origin: marker.origin.replace(/\/+$/, ''), route: marker.route || route, source: 'marker' }
  try {
    const status = await pluginCall(endpoint, { op: 'status' }, 5_000)
    if (status?.ok === true) return { ok: true, endpoint, status }
    return { ok: false, reason: status?.error || '插件状态探测失败', endpoint }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), endpoint }
  }
}
