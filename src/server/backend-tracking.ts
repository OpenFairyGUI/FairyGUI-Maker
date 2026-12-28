import { basename } from "node:path"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"

import type { BackendActivity, BackendSession } from "./host-types"
import { hostBackendFailure, type HostSaveGrants } from "./save-grants"

const DEFAULT_TRACKED_METHODS = [
  "getCapabilities",
  "openSession",
  "openProjectSession",
  "getSession",
  "getProjectOutline",
  "queryEntity",
  "queryEntities",
  "queryDisplayNodes",
  "searchDisplayNodes",
  "queryResourceReferences",
  "readSessionState",
  "readResourceBytes",
  "validateSession",
  "preflightTransaction",
  "applyTransaction",
  "saveSession",
  "materializeSession",
  "closeSession",
] as const

export function publicBackendSession(session: BackendSession) {
  return {
    id: session.id,
    projectName: session.projectName,
    revision: session.revision,
    lastSavedRevision: session.lastSavedRevision,
    dirty: session.dirty,
    lockHeld: session.lockHeld,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    lastMethod: session.lastMethod,
    lastError: session.lastError,
  }
}

export function recordBackendActivity(
  activity: BackendActivity[],
  entry: { method: string; sessionId?: string | null; errorCode?: string | null; at?: string },
) {
  activity.push({
    method: entry.method,
    sessionId: entry.sessionId ?? null,
    at: entry.at ?? new Date().toISOString(),
    errorCode: entry.errorCode ? String(entry.errorCode).slice(0, 128) : null,
  })
  if (activity.length > 100) activity.shift()
}

export function trackBackendResult(
  sessions: Map<string, BackendSession>,
  activity: BackendActivity[],
  method: string,
  input: any,
  result: any,
  options?: { skipActivity?: boolean },
) {
  const sessionId = result?.data?.sessionId ?? input?.sessionId
  const now = new Date().toISOString()
  const errorCode = result?.ok === false ? String(result.error?.code ?? "backend_error").slice(0, 128) : null
  if (!options?.skipActivity) {
    recordBackendActivity(activity, { method, sessionId: sessionId ?? null, at: now, errorCode })
  }
  // Backend also closes clean idle sessions on its own, without calling closeSession; forget them once a call reports them gone.
  if (sessionId && ((method === "closeSession" && result?.ok) || errorCode === "session_not_found")) {
    sessions.delete(sessionId)
    return
  }
  // Failed calls with invented IDs are activity, not new long-lived project sessions.
  if (!sessionId || (!sessions.has(sessionId) && !result?.ok)) return
  const current: BackendSession = sessions.get(sessionId) ?? {
    id: sessionId,
    projectName: "In-memory project",
    createdAt: now,
  }
  const snapshot = result?.ok && typeof result.data?.revision === "number" ? result.data : undefined
  sessions.set(sessionId, {
    ...current,
    projectName: snapshot?.canonicalProjectPath ? basename(snapshot.canonicalProjectPath) : current.projectName,
    revision: snapshot?.revision ?? current.revision,
    lastSavedRevision: snapshot?.lastSavedRevision ?? current.lastSavedRevision,
    dirty: snapshot?.dirty ?? current.dirty,
    lockHeld: snapshot?.lockHeld ?? current.lockHeld,
    lastActivityAt: now,
    lastMethod: method,
    lastError: errorCode,
  })
}

export function createTrackedRuntime(
  runtime: OpenFairyGuiBackendRuntime,
  sessions: Map<string, BackendSession>,
  activity: BackendActivity[],
  saveGrants: HostSaveGrants,
  onResult: (method: string, input: any, result: any) => void,
  options?: { observeViaNativeHook?: boolean },
) {
  const observeViaNativeHook = options?.observeViaNativeHook === true
  const trackedMethods = new Set<string>(DEFAULT_TRACKED_METHODS)
  try {
    const caps = runtime.getCapabilities()
    if (caps?.ok && Array.isArray(caps.data?.methods)) {
      for (const method of caps.data.methods) trackedMethods.add(method)
    }
  } catch {
    // Fall back to default method list for partial test doubles.
  }
  return new Proxy(runtime, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== "function") return value
      if (typeof property !== "string" || !trackedMethods.has(property)) return value.bind(target)
      return (...args: any[]) => {
        const closingId = !observeViaNativeHook && property === "closeSession" ? args[0]?.sessionId as string : undefined
        if (closingId) saveGrants.beginClose(closingId)
        const finish = (result: any, isUnhandledFailure = false) => {
          trackBackendResult(sessions, activity, property, args[0], result, {
            skipActivity: observeViaNativeHook && !isUnhandledFailure,
          })
          if (result?.ok && (property === "openSession" || property === "openProjectSession")) saveGrants.invalidateSession(result.data.sessionId)
          onResult(property, args[0], result)
          return result
        }
        const fail = () => finish(hostBackendFailure("backend_unhandled_error", "Backend tool execution failed."), true)
        try {
          const result = value.apply(target, args)
          if (result && typeof result.then === "function") return result.then((res: any) => finish(res), fail).finally(() => { if (closingId) saveGrants.endClose(closingId) })
          if (closingId) saveGrants.endClose(closingId)
          return finish(result)
        } catch {
          if (closingId) saveGrants.endClose(closingId)
          return fail()
        }
      }
    },
  })
}
