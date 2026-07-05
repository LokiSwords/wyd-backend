import { Hono }        from "hono"
import { eq, and, lt, count, sql } from "drizzle-orm"
import { spawn }        from "child_process"
import { join, dirname } from "path"
import { fileURLToPath } from "url"
import { db }           from "../../db"
import { activeSessions } from "../../db/schema"
import { authMiddleware }  from "../../middleware/auth"
import { tickRateLimiter } from "../../middleware/rateLimiter"
import { TickBodySchema, SESSION_TTL_MS } from "./types"
import { navStates, navStateLastSeen, processingTick, macroExecStates, startPointerOverrides } from "./state"
import { handleDragonFieldTick } from "./dragonField"
import { handleCustomMacroTick } from "./macroExecutor"

const agentDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../agent")

const app = new Hono()
app.use("*", authMiddleware)

// POST /agent/test-direction
app.post("/test-direction", async (c) => {
  const { pid, actions } = await c.req.json<{ pid: number; actions: object[] }>()

  return new Promise<Response>((resolve) => {
    let resolved = false
    const done = (ok: boolean, error?: string) => {
      if (resolved) return
      resolved = true
      resolve(c.json({ ok, error }) as unknown as Response)
    }

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn("py", ["test_direction.py", String(pid)], {
        cwd: agentDir,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
        windowsHide: true,
        shell: true,
      })
    } catch (e) {
      done(false, String(e)); return
    }

    let output = ""
    proc.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8") })
    proc.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8") })
    proc.on("error", (err) => done(false, err.message))
    proc.on("close", (code) => done(code === 0, output.trim() || undefined))

    proc.stdin?.write(JSON.stringify(actions))
    proc.stdin?.end()

    const timer = setTimeout(() => { proc.kill(); done(false, "timeout") }, 120000)
    proc.on("close", () => clearTimeout(timer))
  })
})

// GET /agent/config — reseta estado da instância
app.get("/config", async (c) => {
  const { instanceId } = c.get("auth")
  navStates.delete(instanceId)
  macroExecStates.delete(instanceId)
  return c.json({ ok: true })
})

// POST /agent/seek — jump execution to a specific step
app.post("/seek", async (c) => {
  const { instanceId } = c.get("auth")
  const { pointer } = await c.req.json<{ pointer: number }>()
  const exState = macroExecStates.get(instanceId)
  if (exState) { exState.pointer = pointer; exState.actionsEmitted = false }
  startPointerOverrides.set(instanceId, pointer)
  return c.json({ ok: true })
})

// GET /agent/exec-state — current pointer for UI polling
app.get("/exec-state", async (c) => {
  const { instanceId } = c.get("auth")
  const exState = macroExecStates.get(instanceId)
  return c.json({ pointer: exState?.pointer ?? null, macroId: exState?.macroId ?? null })
})

// POST /agent/tick
app.post("/tick", tickRateLimiter, async (c) => {
  const { license, instanceId } = c.get("auth")
  const st = (obj: object) => c.json(obj)

  let instanceExceeded = false

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${license.id}))`)

    const now = new Date()

    await tx.delete(activeSessions)
      .where(and(eq(activeSessions.licenseId, license.id), lt(activeSessions.expiresAt, now)))

    const [mySession] = await tx
      .select()
      .from(activeSessions)
      .where(and(eq(activeSessions.licenseId, license.id), eq(activeSessions.instanceId, instanceId)))
      .limit(1)

    if (!mySession) {
      const [{ total }] = await tx
        .select({ total: count() })
        .from(activeSessions)
        .where(eq(activeSessions.licenseId, license.id))

      if (total >= license.maxInstances) {
        instanceExceeded = true
        return
      }
    }

    const newExpiry = new Date(Date.now() + SESSION_TTL_MS)
    if (mySession) {
      await tx.update(activeSessions).set({ expiresAt: newExpiry }).where(eq(activeSessions.id, mySession.id))
    } else {
      await tx.insert(activeSessions).values({ licenseId: license.id, instanceId, expiresAt: newExpiry })
    }
  })

  if (instanceExceeded) return c.json({ error: "MAX_INSTANCES_EXCEEDED" }, 429)

  const rawBody = await c.req.json().catch(() => null)
  const parsed  = TickBodySchema.safeParse(rawBody)
  if (!parsed.success) return c.json({ error: "Body inválido.", details: parsed.error.flatten() }, 400)
  const body = parsed.data

  if (processingTick.has(instanceId)) {
    return st({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
  }
  processingTick.add(instanceId)
  navStateLastSeen.set(instanceId, Date.now())

  try {
    if (body.macroId) {
      console.log(`[tick:macro:${instanceId.slice(0,8)}] macroId=%s pos=(%d,%d) dead=%s char=%s clientConfig=%o`, body.macroId, body.position.x, body.position.y, body.isDead, body.characterType ?? "null", body.clientConfig ?? null)
      try {
        const result = await handleCustomMacroTick(instanceId, body.macroId, body.position, body.isDead, (body.templateResults ?? {}) as Record<string, boolean>, body.characterType, body.clientConfig as Record<string, unknown> | undefined, (body.ocrResults ?? {}) as Record<string, string>)
        console.log(`[tick:macro:${instanceId.slice(0,8)}] → %s (%s)`, result.objectiveType, result.objectiveId)
        return st(result)
      } catch (err) {
        console.error("[tick] ERRO em handleCustomMacroTick:", err)
        return st({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
      }
    }

    try {
      return await handleDragonFieldTick(instanceId, body, st as unknown as (obj: object) => Response)
    } catch (err) {
      console.error("[tick] ERRO em handleDragonFieldTick:", err)
      return st({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
    }
  } finally {
    processingTick.delete(instanceId)
  }
})

// POST /agent/step — step model: agent calls when ready for next action (no fixed interval)
app.post("/step", async (c) => {
  const { license, instanceId } = c.get("auth")
  const st = (obj: object) => c.json(obj)

  let instanceExceeded = false

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${license.id}))`)

    const now = new Date()

    await tx.delete(activeSessions)
      .where(and(eq(activeSessions.licenseId, license.id), lt(activeSessions.expiresAt, now)))

    const [mySession] = await tx
      .select()
      .from(activeSessions)
      .where(and(eq(activeSessions.licenseId, license.id), eq(activeSessions.instanceId, instanceId)))
      .limit(1)

    if (!mySession) {
      const [{ total }] = await tx
        .select({ total: count() })
        .from(activeSessions)
        .where(eq(activeSessions.licenseId, license.id))

      if (total >= license.maxInstances) {
        instanceExceeded = true
        return
      }
    }

    const newExpiry = new Date(Date.now() + SESSION_TTL_MS)
    if (mySession) {
      await tx.update(activeSessions).set({ expiresAt: newExpiry }).where(eq(activeSessions.id, mySession.id))
    } else {
      await tx.insert(activeSessions).values({ licenseId: license.id, instanceId, expiresAt: newExpiry })
    }
  })

  if (instanceExceeded) return c.json({ error: "MAX_INSTANCES_EXCEEDED" }, 429)

  const rawBody = await c.req.json().catch(() => null)
  const parsed  = TickBodySchema.safeParse(rawBody)
  if (!parsed.success) return c.json({ error: "Body inválido.", details: parsed.error.flatten() }, 400)
  const body = parsed.data

  if (processingTick.has(instanceId)) {
    return st({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
  }
  processingTick.add(instanceId)
  navStateLastSeen.set(instanceId, Date.now())

  try {
    if (body.macroId) {
      console.log(`[step:macro:${instanceId.slice(0,8)}] macroId=%s pos=(%d,%d) dead=%s`, body.macroId, body.position.x, body.position.y, body.isDead)
      try {
        const result = await handleCustomMacroTick(instanceId, body.macroId, body.position, body.isDead, (body.templateResults ?? {}) as Record<string, boolean>, body.characterType, body.clientConfig as Record<string, unknown> | undefined, (body.ocrResults ?? {}) as Record<string, string>)
        console.log(`[step:macro:${instanceId.slice(0,8)}] → %s (%s)`, result.objectiveType, result.objectiveId)
        return st(result)
      } catch (err) {
        console.error("[step] ERRO em handleCustomMacroTick:", err)
        return st({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
      }
    }

    try {
      return await handleDragonFieldTick(instanceId, body, st as unknown as (obj: object) => Response)
    } catch (err) {
      console.error("[step] ERRO em handleDragonFieldTick:", err)
      return st({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
    }
  } finally {
    processingTick.delete(instanceId)
  }
})

// POST /agent/error
app.post("/error", async (c) => {
  const { instanceId } = c.get("auth")
  const { error } = await c.req.json<{ error: string }>()
  console.error(`[agent:error] instance=${instanceId} error=${error}`)
  return c.json({ ok: true })
})

export default app
