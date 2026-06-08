import { Hono }                from "hono"
import { eq, and, lt, count, sql } from "drizzle-orm"
import { spawn }               from "child_process"
import { join, dirname }       from "path"
import { fileURLToPath }       from "url"
import { z }                   from "zod"
import { db }                  from "../db"
import { macros, activeSessions } from "../db/schema"
import { authMiddleware }      from "../middleware/auth"
import { tickRateLimiter }     from "../middleware/rateLimiter"

const TickBodySchema = z.object({
  position:        z.object({ x: z.number().finite(), y: z.number().finite() }),
  isDead:          z.boolean(),
  macroId:         z.string().min(1).max(100).optional(),
  templateResults: z.record(z.string(), z.boolean()).optional(),
  characterType:   z.enum(["FISICO", "MAGO"]).optional(),
  clientConfig:    z.record(z.string(), z.unknown()).optional(),
})

const SESSION_TTL_MS = 60_000

const agentDir = join(dirname(fileURLToPath(import.meta.url)), "../../../agent")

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

    const timer = setTimeout(() => { proc.kill(); done(false, "timeout") }, 15000)
    proc.on("close", () => clearTimeout(timer))
  })
})

const DEST_THRESHOLD = 0

interface ClickPoint { x: number; y: number }

type DirectionActionType = "MOVE_MOUSE" | "MOVE_MOUSE_BY" | "MIDDLE_DOWN" | "MIDDLE_UP" | "PRESS_KEY" | "WAIT" | "CLICK_UNTIL_IMAGE" | "WAIT_FOR_IMAGE" | "SPOT_FINAL"
interface DirectionAction {
  type:          DirectionActionType
  x?:            number
  y?:            number
  dx?:           number
  dy?:           number
  key?:          string
  ms?:           number
  templateName?:  string
  templateNames?: string[]  // templates alternativos — CLICK_UNTIL_IMAGE para assim que QUALQUER um deles aparecer
  region?:       { x: number; y: number; w: number; h: number }
  timeoutMs?:    number
  moveAfterX?:   number
  moveAfterY?:   number
}

interface DirectionalClicks {
  xPlus: ClickPoint; xMinus: ClickPoint
  yPlus: ClickPoint; yMinus: ClickPoint
}
interface DirectionalActions {
  xPlus: DirectionAction[]; xMinus: DirectionAction[]
  yPlus: DirectionAction[]; yMinus: DirectionAction[]
}
interface WaypointStep {
  type?: "waypoint"
  axis: "X" | "Y"; target: number
  hasTolerance: boolean; tolerance: number
  direction?: "xPlus" | "xMinus" | "yPlus" | "yMinus"
}
interface ActionRouteStep {
  type: "action"
  actions: DirectionAction[]
}
type RouteWaypoint = WaypointStep | ActionRouteStep
interface DragonFieldRoute {
  directionalClicks:  DirectionalClicks
  directionalActions: DirectionalActions
  waypoints:          RouteWaypoint[]
  ligarMacro?:        DirectionAction[]
  desligarMacro?:     DirectionAction[]
  startupActions?:    DirectionAction[]
}
interface DragonFieldConfig { destX: number; destY: number }

interface NavRunning {
  axis:       "X" | "Y"
  target:     number
  tolerance:  number
  advance:    "waypoint" | "destPhase"
  lastVal:    number | null
  stuckTicks: number
  runActions: DirectionAction[]
}
interface NavState {
  waypointIndex: number
  destPhase?:    0 | 1 | 2 | 3
  startupDone?:  boolean
  navigating?:   NavRunning
}
const navStates        = new Map<string, NavState>()
const navStateLastSeen = new Map<string, number>()
const processingTick   = new Set<string>()

type ExitConditionType = "NONE" | "SPOT_FINAL" | "COORDINATES_EXACT" | "COORDINATES_TOLERANCE" | "TEMPLATE_FOUND" | "TEMPLATE_NOT_FOUND"

interface ExitCondition {
  id:            string
  type:          ExitConditionType
  x?:            number
  y?:            number
  tolerance?:    number
  templateName?: string
  region?:       { x: number; y: number; w: number; h: number }
  nextBlockIds:  string[]
  clearOthers?:  boolean  // se true: remove todos os outros blocos ativos ao transicionar
  // decisão por tipo de personagem (opcional — substitui nextBlockIds quando ativa)
  splitByCharacterType?: boolean
  nextBlockIdsFisico?:   string[]
  nextBlockIdsMago?:     string[]
  // decisão pelo resultado lógico da própria condição (opcional — substitui nextBlockIds quando ativa):
  // sempre transiciona ao ser avaliada, escolhendo o destino conforme o resultado for verdadeiro ou falso
  branchOnResult?:     boolean
  nextBlockIdsTrue?:   string[]
  nextBlockIdsFalse?:  string[]
  // combinação dos dois critérios acima — usada quando branchOnResult E splitByCharacterType
  // estão ativos ao mesmo tempo (4 combinações: verdadeiro/falso × físico/mago)
  nextBlockIdsTrueFisico?:  string[]
  nextBlockIdsTrueMago?:    string[]
  nextBlockIdsFalseFisico?: string[]
  nextBlockIdsFalseMago?:   string[]
}

interface DirectionalCfgEntry { clickPoint: { x: number; y: number }; actions: DirectionAction[] }
type GlobalBlock = { id: string; type: "directional"; config: { xPlus: DirectionalCfgEntry; xMinus: DirectionalCfgEntry; yPlus: DirectionalCfgEntry; yMinus: DirectionalCfgEntry } }

type ExecSection =
  | { id: string; type: "startup";       actions: DirectionAction[] }
  | { id: string; type: "route";         waypoints: RouteWaypoint[] }
  | { id: string; type: "actions";       actions: DirectionAction[] }
  | { id: string; type: "macro-control"; ligarMacro: DirectionAction[]; desligarMacro: DirectionAction[] }

interface ExecBlock {
  id:             string
  name:           string
  characterType?: "FISICO" | "MAGO" | null  // restringe quando o bloco pode ser ativado pelo fluxo principal
  sections:       ExecSection[]
  exitConditions: ExitCondition[]
}

interface ParallelBlock {
  id:             string
  name:           string
  characterType?: "FISICO" | "MAGO" | null  // restringe quando o bloco pode disparar
  trigger:        ExitCondition
  sections:       ExecSection[]
  onComplete?:    { clearMainFlow?: boolean; startBlockId?: string }
}

interface CustomMacro {
  id:              string
  name:            string
  globalBlocks:    GlobalBlock[]
  execBlocks:      ExecBlock[]
  parallelBlocks?: ParallelBlock[]
}

interface BlockExecState {
  sectionIndex:        number
  waypointIndex:       number
  actionsEmitted:      boolean
  destPhase?:          0 | 1 | 2 | 3
  monitorTriggered?:   boolean
  navigating?:         NavRunning
  lastMonitorCheckAt?: number
}

interface ParallelBlockState {
  triggered:       boolean
  sectionIndex:    number
  actionsEmitted:  boolean
  onCompleteDone?: boolean
  lastCheckedAt?:  number
}

interface MacroExecState {
  macroId:             string
  startupDone:         boolean
  activeBlocks:        Map<string, BlockExecState>
  parallelBlockStates: Map<string, ParallelBlockState>
}
const macroExecStates = new Map<string, MacroExecState>()

// Limpa estado de instâncias inativas há mais de 24h
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60_000
  for (const [id, ts] of navStateLastSeen) {
    if (ts < cutoff) {
      navStates.delete(id)
      macroExecStates.delete(id)
      navStateLastSeen.delete(id)
    }
  }
}, 60 * 60_000).unref()

function clickForDirection(dirs: DirectionalClicks, axis: "X" | "Y", current: number, target: number): ClickPoint {
  if (axis === "X") return current < target ? dirs.xPlus : dirs.xMinus
  return current < target ? dirs.yPlus : dirs.yMinus
}

function actionsForDirection(dirsActions: DirectionalActions, axis: "X" | "Y", current: number, target: number): DirectionAction[] {
  if (axis === "X") return current < target ? (dirsActions.xPlus ?? []) : (dirsActions.xMinus ?? [])
  return current < target ? (dirsActions.yPlus ?? []) : (dirsActions.yMinus ?? [])
}

function unstuckActions(nav: NavRunning, dirsActions: DirectionalActions): DirectionAction[] {
  const perpActions = nav.axis === "X"
    ? (Math.random() < 0.5 ? dirsActions.yPlus : dirsActions.yMinus)
    : (Math.random() < 0.5 ? dirsActions.xPlus : dirsActions.xMinus)
  return [...perpActions, { type: "WAIT", ms: 400 }, ...nav.runActions]
}

const STOP_RUN_ACTIONS: DirectionAction[] = [
  { type: "PRESS_KEY", key: "]" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
]

// GET /agent/config — reseta estado da instância
app.get("/config", async (c) => {
  const { instanceId } = c.get("auth")
  navStates.delete(instanceId)
  macroExecStates.delete(instanceId)
  return c.json({ ok: true })
})

// POST /agent/tick
app.post("/tick", tickRateLimiter, async (c) => {
  const { license, instanceId } = c.get("auth")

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
    return c.json({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
  }
  processingTick.add(instanceId)
  navStateLastSeen.set(instanceId, Date.now())

  try {
    if (body.macroId) {
      console.log(`[tick:macro:${instanceId.slice(0,8)}] macroId=%s pos=(%d,%d) dead=%s char=%s clientConfig=%o`, body.macroId, body.position.x, body.position.y, body.isDead, body.characterType ?? "null", body.clientConfig ?? null)
      try {
        const result = await handleCustomMacroTick(instanceId, body.macroId, body.position, body.isDead, (body.templateResults ?? {}) as Record<string, boolean>, body.characterType, body.clientConfig as Record<string, unknown> | undefined)
        console.log(`[tick:macro:${instanceId.slice(0,8)}] → %s (%s)`, result.objectiveType, result.objectiveId)
        return c.json(result)
      } catch (err) {
        console.error("[tick] ERRO em handleCustomMacroTick:", err)
        return c.json({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
      }
    }

    // ── Dragon Field (modo legado sem macroId) ────────────────────────────────
    const tag = `[tick:legacy:${instanceId.slice(0, 8)}]`
    console.log(tag, "pos=(%d,%d) dead=%s clientConfig=%o", body.position.x, body.position.y, body.isDead, body.clientConfig ?? null)

    const routeRow = await db.query.macros.findFirst({ where: eq(macros.screen, "DRAGON_FIELD_ROUTE") })

    if (body.isDead) {
      navStates.delete(instanceId)
      macroExecStates.delete(instanceId)
      const desligarMacro = (routeRow?.config as DragonFieldRoute | undefined)?.desligarMacro ?? []
      console.log(tag, "→ RESPAWN")
      return c.json({ objectiveId: "respawn", objectiveType: "RESPAWN", payload: { desligarMacro } })
    }

    if (!routeRow) {
      console.log(tag, "→ IDLE (DRAGON_FIELD_ROUTE não encontrado no banco)")
      return c.json({ objectiveId: "", objectiveType: "IDLE", payload: {} })
    }

    const route       = routeRow.config as DragonFieldRoute
    const cfg         = (body.clientConfig ?? {}) as { destX?: number; destY?: number }
    const dirs        = route.directionalClicks
    const dirsActions = route.directionalActions ?? { xPlus: [], xMinus: [], yPlus: [], yMinus: [] }

    console.log(tag, "route ok | waypoints=%d destX=%s destY=%s dirs=%s", (route.waypoints ?? []).length, cfg.destX ?? "null", cfg.destY ?? "null", dirs ? "ok" : "ausente")

    if (!dirs?.xPlus || !dirs?.xMinus || !dirs?.yPlus || !dirs?.yMinus) {
      console.log(tag, "→ IDLE (directionalClicks incompleto: %o)", dirs)
      return c.json({ objectiveId: "", objectiveType: "IDLE", payload: {} })
    }

    const { x: curX, y: curY } = body.position
    const state: NavState = navStates.get(instanceId) ?? { waypointIndex: 0 }
    const waypoints       = route.waypoints ?? []

    if (state.navigating) {
      const nav = state.navigating
      const curVal = nav.axis === "X" ? curX : curY
      if (Math.abs(curVal - nav.target) <= nav.tolerance) {
        state.navigating = undefined
        if (nav.advance === "waypoint") state.waypointIndex++
        else state.destPhase = ((state.destPhase ?? 0) + 1) as 0 | 1 | 2 | 3
        navStates.set(instanceId, state)
        return c.json({ objectiveId: "stop-run", objectiveType: "EXECUTE_ACTIONS", payload: { actions: STOP_RUN_ACTIONS } })
      }
      if (curVal === nav.lastVal) {
        nav.stuckTicks++
        if (nav.stuckTicks >= 10) {
          nav.stuckTicks = 0
          navStates.set(instanceId, state)
          return c.json({ objectiveId: "unstuck", objectiveType: "EXECUTE_ACTIONS", payload: { actions: unstuckActions(nav, dirsActions) } })
        }
      } else { nav.stuckTicks = 0; nav.lastVal = curVal }
      navStates.set(instanceId, state)
      return c.json({ objectiveId: "running", objectiveType: "IDLE", payload: {} })
    }

    if (!state.startupDone) {
      state.startupDone = true
      navStates.set(instanceId, state)
      const startupActions = route.startupActions ?? []
      if (startupActions.length > 0) {
        return c.json({ objectiveId: "startup", objectiveType: "EXECUTE_ACTIONS", payload: { actions: startupActions } })
      }
    }

    if (state.waypointIndex < waypoints.length) {
      const wp = waypoints[state.waypointIndex]
      if (wp.type === "action") {
        state.waypointIndex++
        navStates.set(instanceId, state)
        return c.json({ objectiveId: `action-${state.waypointIndex - 1}`, objectiveType: "EXECUTE_ACTIONS", payload: { actions: wp.actions } })
      }

      const curVal = wp.axis === "X" ? curX : curY
      const tol    = wp.hasTolerance ? wp.tolerance : 0
      const label  = `wp-${state.waypointIndex}(${wp.axis}=${wp.target})`

      if (Math.abs(curVal - wp.target) <= tol) {
        state.waypointIndex++
        navStates.set(instanceId, state)
        return c.json({ objectiveId: label, objectiveType: "IDLE", payload: {} })
      }

      if (wp.hasTolerance) {
        const actions = wp.direction ? (dirsActions[wp.direction] ?? []) : actionsForDirection(dirsActions, wp.axis, curVal, wp.target)
        state.navigating = { axis: wp.axis, target: wp.target, tolerance: wp.tolerance, advance: "waypoint", lastVal: null, stuckTicks: 0, runActions: actions }
        navStates.set(instanceId, state)
        return c.json({ objectiveId: label, objectiveType: "NAVIGATE_RUN", payload: { actions, axis: wp.axis, target: wp.target, tolerance: wp.tolerance } })
      }

      navStates.set(instanceId, state)
      const clickPos = clickForDirection(dirs, wp.axis, curVal, wp.target)
      return c.json({ objectiveId: label, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })
    }

    if (!cfg.destX || !cfg.destY) {
      console.log(tag, "→ IDLE (destX/destY não recebidos no clientConfig)")
      return c.json({ objectiveId: "", objectiveType: "IDLE", payload: {} })
    }
    const destX = cfg.destX
    const destY = cfg.destY

    const destPhase = state.destPhase ?? 0

    if (destPhase === 0) {
      const runActions = actionsForDirection(dirsActions, "X", curX, destX)
      if (runActions.length > 0) {
        state.navigating = { axis: "X", target: destX, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions }
        navStates.set(instanceId, state)
        return c.json({ objectiveId: "dest-run-x", objectiveType: "NAVIGATE_RUN", payload: { actions: runActions, axis: "X", target: destX, tolerance: 3 } })
      }
      state.destPhase = 1; navStates.set(instanceId, state)
      return c.json({ objectiveId: "dest-run-x-skip", objectiveType: "IDLE", payload: {} })
    }

    if (destPhase === 1) {
      const runActions = actionsForDirection(dirsActions, "Y", curY, destY)
      if (runActions.length > 0) {
        state.navigating = { axis: "Y", target: destY, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions }
        navStates.set(instanceId, state)
        return c.json({ objectiveId: "dest-run-y", objectiveType: "NAVIGATE_RUN", payload: { actions: runActions, axis: "Y", target: destY, tolerance: 3 } })
      }
      state.destPhase = 2; navStates.set(instanceId, state)
      return c.json({ objectiveId: "dest-run-y-skip", objectiveType: "IDLE", payload: {} })
    }

    if (destPhase === 3) return c.json({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })

    const atExact = curX === destX && curY === destY
    if (atExact) {
      const ligarMacro = route.ligarMacro ?? []
      if (ligarMacro.length > 0) {
        state.destPhase = 3; navStates.set(instanceId, state)
        return c.json({ objectiveId: "ligar-macro", objectiveType: "EXECUTE_ACTIONS", payload: { actions: ligarMacro } })
      }
      return c.json({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
    }

    const atDestX  = curX === destX
    const clickPos = atDestX ? clickForDirection(dirs, "Y", curY, destY) : clickForDirection(dirs, "X", curX, destX)
    return c.json({ objectiveId: atDestX ? `dest(Y=${destY})` : `dest(X=${destX})`, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })

  } finally {
    processingTick.delete(instanceId)
  }
})

// ── Handler de macro customizado ─────────────────────────────────────────────

interface CheckTemplate { name: string; region?: { x: number; y: number; w: number; h: number } }
type Objective = { objectiveId: string; objectiveType: string; payload: object; checkTemplates?: CheckTemplate[] }

async function handleCustomMacroTick(
  instanceId:      string,
  macroId:         string,
  position:        { x: number; y: number },
  isDead:          boolean,
  templateResults: Record<string, boolean>,
  characterType?:  "FISICO" | "MAGO",
  clientConfig?:   Record<string, unknown>,
): Promise<Objective> {
  const ct: CheckTemplate[] = []
  const idle = (): Objective => ({ objectiveId: "idle", objectiveType: "IDLE", payload: {}, checkTemplates: ct })
  const obj  = (objectiveId: string, objectiveType: string, payload: object): Objective => ({ objectiveId, objectiveType, payload, checkTemplates: ct })

  const macroRow = await db.query.macros.findFirst({ where: eq(macros.id, macroId) })

  if (!macroRow) return idle()
  const macro    = macroRow.config as CustomMacro
  const dfConfig = (clientConfig ?? {}) as { destX?: number; destY?: number }

  if (!macro.execBlocks?.length) return idle()

  const dirGlobal = macro.globalBlocks?.find((b): b is GlobalBlock => b.type === "directional")
  const dirs: DirectionalClicks = dirGlobal
    ? { xPlus: dirGlobal.config.xPlus.clickPoint, xMinus: dirGlobal.config.xMinus.clickPoint, yPlus: dirGlobal.config.yPlus.clickPoint, yMinus: dirGlobal.config.yMinus.clickPoint }
    : { xPlus: {x:0,y:0}, xMinus: {x:0,y:0}, yPlus: {x:0,y:0}, yMinus: {x:0,y:0} }
  const dirsActions: DirectionalActions = dirGlobal
    ? { xPlus: dirGlobal.config.xPlus.actions, xMinus: dirGlobal.config.xMinus.actions, yPlus: dirGlobal.config.yPlus.actions, yMinus: dirGlobal.config.yMinus.actions }
    : { xPlus: [], xMinus: [], yPlus: [], yMinus: [] }

  let exState = macroExecStates.get(instanceId)
  if (!exState || exState.macroId !== macroId) {
    exState = { macroId, startupDone: false, activeBlocks: new Map(), parallelBlockStates: new Map() }
    exState.activeBlocks.set(macro.execBlocks[0].id, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
    macroExecStates.set(instanceId, exState)
  }
  if (!exState.parallelBlockStates) exState.parallelBlockStates = new Map()

  const { x: curX, y: curY } = position

  const evalCond = (cond: ExitCondition): boolean => {
    if (cond.type === "NONE")              return false
    if (cond.type === "SPOT_FINAL") {
      if (!dfConfig?.destX || !dfConfig?.destY) return false
      return curX === dfConfig.destX && curY === dfConfig.destY
    }
    if (cond.type === "COORDINATES_EXACT")     return curX === (cond.x ?? 0) && curY === (cond.y ?? 0)
    if (cond.type === "COORDINATES_TOLERANCE") {
      const tol = cond.tolerance ?? 0
      return Math.abs(curX - (cond.x ?? 0)) <= tol && Math.abs(curY - (cond.y ?? 0)) <= tol
    }
    if (cond.type === "TEMPLATE_FOUND")     return templateResults[cond.templateName ?? ""] === true
    if (cond.type === "TEMPLATE_NOT_FOUND") return templateResults[cond.templateName ?? ""] === false
    return false
  }

  // Um bloco sem characterType ativa para qualquer tipo; com characterType, só ativa quando bate com o tipo da sessão
  const matchesCharacterType = (b: { characterType?: "FISICO" | "MAGO" | null }): boolean =>
    !b.characterType || b.characterType === characterType

  // Resolve a lista de próximos blocos, considerando a decisão por tipo de personagem
  const resolveNextBlockIds = (cond: ExitCondition): string[] => {
    if (cond.splitByCharacterType) {
      if (characterType === "FISICO") return cond.nextBlockIdsFisico ?? []
      if (characterType === "MAGO")   return cond.nextBlockIdsMago ?? []
      return []
    }
    return cond.nextBlockIds
  }

  // Coleta templates a verificar (popula ct para idle/obj)
  for (const eb of macro.execBlocks) {
    if (!exState.activeBlocks.has(eb.id)) continue
    for (const cond of eb.exitConditions) {
      if ((cond.type === "TEMPLATE_FOUND" || cond.type === "TEMPLATE_NOT_FOUND") && cond.templateName) {
        if (!ct.find((t) => t.name === cond.templateName)) ct.push({ name: cond.templateName, region: cond.region })
      }
    }
  }
  for (const pb of (macro.parallelBlocks ?? [])) {
    if ((pb.trigger.type === "TEMPLATE_FOUND" || pb.trigger.type === "TEMPLATE_NOT_FOUND") && pb.trigger.templateName) {
      if (!ct.find((t) => t.name === pb.trigger.templateName)) ct.push({ name: pb.trigger.templateName, region: pb.trigger.region })
    }
  }

  // ── Parallel blocks ───────────────────────────────────────────────────────
  for (const pb of (macro.parallelBlocks ?? [])) {
    let pbs = exState.parallelBlockStates.get(pb.id)
    if (!pbs) { pbs = { triggered: false, sectionIndex: 0, actionsEmitted: false }; exState.parallelBlockStates.set(pb.id, pbs) }

    const condResult = evalCond(pb.trigger)
    if (pbs.onCompleteDone && !condResult) pbs.onCompleteDone = false

    if (!pbs.triggered && !pbs.onCompleteDone && condResult && matchesCharacterType(pb)) {
      pbs.triggered = true; pbs.sectionIndex = 0; pbs.actionsEmitted = false
      macroExecStates.set(instanceId, exState)
    }

    if (!pbs.triggered) continue

    const pbSections = (pb.sections ?? []).filter((s) => s.type === "actions") as Extract<ExecSection, {type:"actions"}>[]

    if (pbs.sectionIndex < pbSections.length) {
      const sec = pbSections[pbs.sectionIndex]
      if (!pbs.actionsEmitted && sec.actions.length > 0) {
        pbs.actionsEmitted = true; macroExecStates.set(instanceId, exState)
        return obj(`parallel-${pb.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: sec.actions })
      }
      pbs.sectionIndex++; pbs.actionsEmitted = false; macroExecStates.set(instanceId, exState)
      if (pbs.sectionIndex < pbSections.length) return idle()
    }

    if (pbs.sectionIndex >= pbSections.length && pbs.triggered) {
      if (pb.onComplete?.clearMainFlow) exState.activeBlocks.clear()
      if (pb.onComplete?.startBlockId) {
        const nb = macro.execBlocks.find((b) => b.id === pb.onComplete!.startBlockId)
        if (nb && !exState.activeBlocks.has(pb.onComplete.startBlockId)) {
          exState.activeBlocks.set(pb.onComplete.startBlockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
          exState.startupDone = true
        }
      }
      pbs.triggered = false; pbs.sectionIndex = 0; pbs.actionsEmitted = false; pbs.onCompleteDone = true
      macroExecStates.set(instanceId, exState)
    }
  }

  if (isDead) { macroExecStates.set(instanceId, exState); return idle() }

  // ── Blocos principais ─────────────────────────────────────────────────────
  blockLoop: for (const [blockId, bst] of exState.activeBlocks) {
    const block = macro.execBlocks.find((b) => b.id === blockId)
    if (!block) { exState.activeBlocks.delete(blockId); continue }

    if (bst.navigating) {
      const nav    = bst.navigating
      const curVal = nav.axis === "X" ? curX : curY
      if (Math.abs(curVal - nav.target) <= nav.tolerance) {
        bst.navigating = undefined
        if (nav.advance === "waypoint") bst.waypointIndex++
        else bst.destPhase = ((bst.destPhase ?? 0) + 1) as 0 | 1 | 2 | 3
        macroExecStates.set(instanceId, exState)
        return obj("stop-run", "EXECUTE_ACTIONS", { actions: STOP_RUN_ACTIONS })
      }
      if (curVal === nav.lastVal) {
        nav.stuckTicks++
        if (nav.stuckTicks >= 10) {
          nav.stuckTicks = 0; macroExecStates.set(instanceId, exState)
          return obj("unstuck", "EXECUTE_ACTIONS", { actions: unstuckActions(nav, dirsActions) })
        }
      } else { nav.stuckTicks = 0; nav.lastVal = curVal }
      macroExecStates.set(instanceId, exState)
      return idle()
    }

    const exitConds  = block.exitConditions ?? []
    const LOOP_SENTINEL = "__loop__"

    for (const cond of exitConds) {
      if (cond.type === "NONE") continue

      // branchOnResult: a condição sempre "dispara" ao ser avaliada — só muda o destino
      // conforme o resultado for verdadeiro ou falso (substitui resolveNextBlockIds).
      // Quando combinado com splitByCharacterType, o destino vem do cruzamento das duas decisões
      // (4 combinações: verdadeiro/falso × físico/mago).
      const result    = evalCond(cond)
      const triggered = cond.branchOnResult ? true : result
      if (triggered) {
        let nextIds: string[]
        if (cond.branchOnResult && cond.splitByCharacterType) {
          const field = result
            ? (characterType === "FISICO" ? "nextBlockIdsTrueFisico"  : characterType === "MAGO" ? "nextBlockIdsTrueMago"  : null)
            : (characterType === "FISICO" ? "nextBlockIdsFalseFisico" : characterType === "MAGO" ? "nextBlockIdsFalseMago" : null)
          nextIds = field ? (cond[field] ?? []) : []
        } else if (cond.branchOnResult) {
          nextIds = result ? (cond.nextBlockIdsTrue ?? []) : (cond.nextBlockIdsFalse ?? [])
        } else {
          nextIds = resolveNextBlockIds(cond)
        }
        const isLoop = nextIds.length === 1 && nextIds[0] === LOOP_SENTINEL
        if (isLoop) {
          exState.activeBlocks.set(blockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
        } else {
          if (cond.clearOthers) {
            console.log(`[macro:${macroId}] clearOthers: limpando ${exState.activeBlocks.size - 1} bloco(s) ativo(s)`)
            exState.activeBlocks.clear()
          } else {
            exState.activeBlocks.delete(blockId)
          }
          for (const nextId of nextIds) {
            const next = macro.execBlocks.find((b) => b.id === nextId)
            if (next && matchesCharacterType(next) && !exState.activeBlocks.has(nextId)) {
              exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
            }
          }
        }
        macroExecStates.set(instanceId, exState)
        return idle()
      }
    }

    const sections = block.sections ?? []
    let _whileIter = 0
    while (bst.sectionIndex < sections.length) {
      _whileIter++
      if (_whileIter > 100) { console.error(`[macro] LOOP INFINITO sectionIndex=${bst.sectionIndex}`); continue blockLoop }
      const sec = sections[bst.sectionIndex]

      if (sec.type === "startup") {
        if (!exState.startupDone && sec.actions.length > 0) {
          exState.startupDone = true; macroExecStates.set(instanceId, exState)
          return obj(`startup-${block.id}`, "EXECUTE_ACTIONS", { actions: sec.actions })
        }
        bst.sectionIndex++; continue
      }

      if (sec.type === "actions") {
        const firstAct = sec.actions[0] as DirectionAction | undefined
        if (firstAct?.type === "SPOT_FINAL") {
          const atSpot = !!(dfConfig?.destX) && !!(dfConfig?.destY) && curX === dfConfig.destX && curY === dfConfig.destY
          if (!atSpot) { macroExecStates.set(instanceId, exState); return idle() }
          const rest = sec.actions.slice(1)
          if (!bst.actionsEmitted && rest.length > 0) {
            bst.actionsEmitted = true; macroExecStates.set(instanceId, exState)
            return obj(`spot-final-${block.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: rest })
          }
          bst.sectionIndex++; bst.actionsEmitted = false; continue
        }

        const isMonitor = firstAct?.type === "WAIT_FOR_IMAGE"
        if (isMonitor) {
          const tName      = firstAct!.templateName ?? ""
          const region     = firstAct!.region
          const intervalMs = (firstAct!.timeoutMs != null && firstAct!.timeoutMs > 0) ? firstAct!.timeoutMs : 0

          if (bst.monitorTriggered) {
            const rest = sec.actions.slice(1)
            if (!bst.actionsEmitted && rest.length > 0) {
              bst.actionsEmitted = true; macroExecStates.set(instanceId, exState)
              return obj(`monitor-exec-${block.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: rest })
            }
            bst.sectionIndex++; bst.actionsEmitted = false; bst.monitorTriggered = false; continue
          }

          if (tName && templateResults[tName] === true) {
            bst.monitorTriggered = true; macroExecStates.set(instanceId, exState)
            continue blockLoop
          }

          const now     = Date.now()
          const elapsed = now - (bst.lastMonitorCheckAt ?? 0)
          if (intervalMs === 0 || elapsed >= intervalMs) {
            if (tName && !ct.find((t) => t.name === tName)) ct.push({ name: tName, region })
            if (intervalMs > 0) bst.lastMonitorCheckAt = now
          }
          macroExecStates.set(instanceId, exState)
          continue blockLoop
        }

        if (!bst.actionsEmitted && sec.actions.length > 0) {
          bst.actionsEmitted = true; macroExecStates.set(instanceId, exState)
          return obj(`actions-${block.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: sec.actions })
        }
        bst.sectionIndex++; bst.actionsEmitted = false; continue
      }

      if (sec.type === "route") {
        const wps = sec.waypoints as RouteWaypoint[]

        if (bst.waypointIndex >= wps.length) {
          const spotCond  = exitConds.find((c) => c.type === "SPOT_FINAL")
          const exactCond = exitConds.find((c) => c.type === "COORDINATES_EXACT" || c.type === "COORDINATES_TOLERANCE")
          const destX     = spotCond ? (dfConfig?.destX ?? 0) : exactCond ? (exactCond.x ?? 0) : 0
          const destY     = spotCond ? (dfConfig?.destY ?? 0) : exactCond ? (exactCond.y ?? 0) : 0
          const hasDestCond = !!(spotCond || exactCond) && (destX !== 0 || destY !== 0)

          if (!hasDestCond) { bst.sectionIndex++; bst.waypointIndex = 0; continue }

          const dp = bst.destPhase ?? 0

          if (dp === 0) {
            const runActs = actionsForDirection(dirsActions, "X", curX, destX)
            if (runActs.length > 0) {
              bst.navigating = { axis: "X", target: destX, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions: runActs }
              macroExecStates.set(instanceId, exState)
              return obj("dest-run-x", "NAVIGATE_RUN", { actions: runActs, axis: "X", target: destX, tolerance: 3 })
            }
            bst.destPhase = 1; macroExecStates.set(instanceId, exState); return idle()
          }

          if (dp === 1) {
            const runActs = actionsForDirection(dirsActions, "Y", curY, destY)
            if (runActs.length > 0) {
              bst.navigating = { axis: "Y", target: destY, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions: runActs }
              macroExecStates.set(instanceId, exState)
              return obj("dest-run-y", "NAVIGATE_RUN", { actions: runActs, axis: "Y", target: destY, tolerance: 3 })
            }
            bst.destPhase = 2; macroExecStates.set(instanceId, exState); return idle()
          }

          if (dp === 3) { bst.sectionIndex++; bst.waypointIndex = 0; bst.destPhase = undefined; continue }

          const atExact = curX === destX && curY === destY
          if (atExact) {
            bst.destPhase = 3; macroExecStates.set(instanceId, exState)
            const mcSec = block.sections.find((s): s is Extract<ExecSection, { type: "macro-control" }> => s.type === "macro-control")
            if ((mcSec?.ligarMacro?.length ?? 0) > 0) return obj("ligar-macro", "EXECUTE_ACTIONS", { actions: mcSec!.ligarMacro })
            bst.sectionIndex++; bst.waypointIndex = 0; bst.destPhase = undefined; continue
          }

          const atDestX  = curX === destX
          const clickPos = atDestX ? clickForDirection(dirs, "Y", curY, destY) : clickForDirection(dirs, "X", curX, destX)
          macroExecStates.set(instanceId, exState)
          return obj(`dest-tap-${atDestX ? "Y" : "X"}`, "GO_TO_LOCATION", { clickX: clickPos.x, clickY: clickPos.y })
        }

        const wp = wps[bst.waypointIndex]
        if (wp.type === "action") { bst.waypointIndex++; macroExecStates.set(instanceId, exState); return obj(`route-action-${bst.waypointIndex}`, "EXECUTE_ACTIONS", { actions: wp.actions }) }
        const curVal = wp.axis === "X" ? curX : curY
        const tol    = wp.hasTolerance ? wp.tolerance : 0
        if (Math.abs(curVal - wp.target) <= tol) { bst.waypointIndex++; macroExecStates.set(instanceId, exState); return idle() }
        if (wp.hasTolerance) {
          const actions = wp.direction ? (dirsActions[wp.direction as keyof typeof dirsActions] ?? []) : actionsForDirection(dirsActions, wp.axis, curVal, wp.target)
          bst.navigating = { axis: wp.axis, target: wp.target, tolerance: wp.tolerance, advance: "waypoint", lastVal: null, stuckTicks: 0, runActions: actions }
          macroExecStates.set(instanceId, exState)
          return obj(`route-run-${bst.waypointIndex}`, "NAVIGATE_RUN", { actions, axis: wp.axis, target: wp.target, tolerance: wp.tolerance })
        }
        const clickPos = clickForDirection(dirs, wp.axis, curVal, wp.target)
        macroExecStates.set(instanceId, exState)
        return obj(`route-nav-${bst.waypointIndex}`, "GO_TO_LOCATION", { clickX: clickPos.x, clickY: clickPos.y })
      }

      if (sec.type === "macro-control") { bst.sectionIndex++; continue }
      bst.sectionIndex++
    }

    const noneCond = exitConds.find((c) => c.type === "NONE" || (c.type as string) === "SPOT_FINAL")
    if (noneCond) {
      const noneNextIds = resolveNextBlockIds(noneCond)
      console.log(`[macro] NONE/SPOT_FINAL found type=${noneCond.type} nextBlockIds=${JSON.stringify(noneNextIds)}`)
      const isNoneLoop = noneNextIds.length === 1 && noneNextIds[0] === LOOP_SENTINEL
      if (isNoneLoop) {
        exState.activeBlocks.set(blockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
      } else {
        if (noneCond.clearOthers) {
          console.log(`[macro:${macroId}] clearOthers: limpando ${exState.activeBlocks.size - 1} bloco(s) ativo(s)`)
          exState.activeBlocks.clear()
        } else {
          exState.activeBlocks.delete(blockId)
        }
        for (const nextId of noneNextIds) {
          const next = macro.execBlocks.find((b) => b.id === nextId)
          if (next && matchesCharacterType(next) && !exState.activeBlocks.has(nextId)) {
            exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
          }
        }
      }
      macroExecStates.set(instanceId, exState)
      return idle()
    }

    bst.sectionIndex = 0; bst.waypointIndex = 0; bst.actionsEmitted = false
    exState.startupDone = true
    macroExecStates.set(instanceId, exState)
    continue
  }

  macroExecStates.set(instanceId, exState)
  return idle()
}

// POST /agent/error
app.post("/error", async (c) => {
  const { instanceId } = c.get("auth")
  const { error } = await c.req.json<{ error: string }>()
  console.error(`[agent:error] instance=${instanceId} error=${error}`)
  return c.json({ ok: true })
})

export default app
