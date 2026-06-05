import { Hono }          from "hono"
import { eq, and }      from "drizzle-orm"
import { spawn }        from "child_process"
import { join, dirname } from "path"
import { fileURLToPath } from "url"
import { db }           from "../db"
import { agentLogs, macroConfigs } from "../db/schema"
import { authMiddleware }          from "../middleware/auth"

const agentDir = join(dirname(fileURLToPath(import.meta.url)), "../../../agent")

const app = new Hono()
app.use("*", authMiddleware)

// POST /agent/test-direction
app.post("/test-direction", async (c) => {
  const { pid, actions } = await c.req.json<{ pid: number; actions: object[] }>()

  return new Promise((resolve) => {
    let resolved = false
    const done = (ok: boolean, error?: string) => {
      if (resolved) return
      resolved = true
      resolve(c.json({ ok, error }))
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

type DirectionActionType = "MOVE_MOUSE" | "MOVE_MOUSE_BY" | "MIDDLE_DOWN" | "MIDDLE_UP" | "PRESS_KEY" | "WAIT" | "CLICK_UNTIL_IMAGE" | "WAIT_FOR_IMAGE"
interface DirectionAction {
  type:          DirectionActionType
  x?:            number   // MOVE_MOUSE / CLICK_UNTIL_IMAGE
  y?:            number   // MOVE_MOUSE / CLICK_UNTIL_IMAGE
  dx?:           number   // MOVE_MOUSE_BY
  dy?:           number   // MOVE_MOUSE_BY
  key?:          string   // PRESS_KEY
  ms?:           number   // WAIT / CLICK_UNTIL_IMAGE interval
  templateName?: string   // CLICK_UNTIL_IMAGE / WAIT_FOR_IMAGE
  region?:       { x: number; y: number; w: number; h: number }
  timeoutMs?:    number   // CLICK_UNTIL_IMAGE / WAIT_FOR_IMAGE
  moveAfterX?:   number   // CLICK_UNTIL_IMAGE: mover cursor após clique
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

interface NavState {
  waypointIndex: number
  destPhase?:    0 | 1 | 2 | 3   // 0=correr X±3, 1=correr Y±3, 2=click tap+ligar macro, 3=idle após macro
  startupDone?:  boolean          // true após executar ações de inicialização
}
const navStates = new Map<string, NavState>()

function clickForDirection(
  dirs: DirectionalClicks,
  axis: "X" | "Y",
  current: number,
  target: number,
): ClickPoint {
  if (axis === "X") return current < target ? dirs.xPlus : dirs.xMinus
  return current < target ? dirs.yPlus : dirs.yMinus
}

function actionsForDirection(
  dirsActions: DirectionalActions,
  axis: "X" | "Y",
  current: number,
  target: number,
): DirectionAction[] {
  if (axis === "X") return current < target ? (dirsActions.xPlus ?? []) : (dirsActions.xMinus ?? [])
  return current < target ? (dirsActions.yPlus ?? []) : (dirsActions.yMinus ?? [])
}

// GET /agent/config
app.get("/config", (c) => {
  const { character } = c.get("auth")
  if (!character.addrX || !character.addrY) {
    return c.json({ error: "Endereços de memória não configurados." }, 422)
  }
  navStates.delete(character.id)
  return c.json({ characterName: character.nickname, addrX: character.addrX, addrY: character.addrY })
})

// POST /agent/tick
app.post("/tick", async (c) => {
  const { character } = c.get("auth")
  const body = await c.req.json<{
    characterName: string
    position: { x: number; y: number }
    isDead:   boolean
  }>()

  await db.insert(agentLogs).values({
    characterId: character.id,
    x: body.position.x, y: body.position.y,
    isDead: body.isDead,
  })

  const rows = await db.select().from(macroConfigs)
    .where(eq(macroConfigs.characterId, character.id))

  const routeRow  = rows.find((r) => r.macroType === "DRAGON_FIELD_ROUTE")

  if (body.isDead) {
    navStates.delete(character.id)
    const desligarMacro = (routeRow?.config as DragonFieldRoute | undefined)?.desligarMacro ?? []
    return c.json({ objectiveId: "respawn", objectiveType: "RESPAWN", payload: { desligarMacro } })
  }
  const configRow = rows.find((r) => r.macroType === "DRAGON_FIELD")

  if (!routeRow || !configRow) {
    return c.json({ objectiveId: "", objectiveType: "IDLE", payload: {} })
  }

  const route       = routeRow.config  as DragonFieldRoute
  const cfg         = configRow.config as DragonFieldConfig
  const dirs        = route.directionalClicks
  const dirsActions = route.directionalActions ?? { xPlus: [], xMinus: [], yPlus: [], yMinus: [] }

  if (!dirs?.xPlus || !dirs?.xMinus || !dirs?.yPlus || !dirs?.yMinus) {
    return c.json({ objectiveId: "", objectiveType: "IDLE", payload: {} })
  }

  const { x: curX, y: curY } = body.position
  const state: NavState = navStates.get(character.id) ?? { waypointIndex: 0 }
  const waypoints       = route.waypoints ?? []

  console.log(`[tick] char=${character.nickname} pos=(${curX},${curY}) wp=${state.waypointIndex}/${waypoints.length}`)

  // Ações de inicialização — executam uma vez ao iniciar o agent (navState fresco)
  if (!state.startupDone) {
    state.startupDone = true
    navStates.set(character.id, state)
    const startupActions = route.startupActions ?? []
    if (startupActions.length > 0) {
      console.log(`[startup] EXECUTE_ACTIONS (${startupActions.length} ações)`)
      return c.json({ objectiveId: "startup", objectiveType: "EXECUTE_ACTIONS", payload: { actions: startupActions } })
    }
  }

  if (state.waypointIndex < waypoints.length) {
    const wp = waypoints[state.waypointIndex]

    if (wp.type === "action") {
      state.waypointIndex++
      navStates.set(character.id, state)
      console.log(`[nav] EXECUTE_ACTIONS step=${state.waypointIndex - 1} count=${wp.actions.length}`)
      return c.json({
        objectiveId:   `action-${state.waypointIndex - 1}`,
        objectiveType: "EXECUTE_ACTIONS",
        payload:       { actions: wp.actions },
      })
    }

    const curVal = wp.axis === "X" ? curX : curY
    const tol    = wp.hasTolerance ? wp.tolerance : 0
    const label  = `wp-${state.waypointIndex}(${wp.axis}=${wp.target})`

    if (Math.abs(curVal - wp.target) <= tol) {
      // Waypoint sem tolerância atingido — avança para o próximo
      state.waypointIndex++
      navStates.set(character.id, state)
      console.log(`[nav] wp atingido (${wp.axis}=${curVal} target=${wp.target})`)
      return c.json({ objectiveId: label, objectiveType: "IDLE", payload: {} })
    }

    if (wp.hasTolerance) {
      // Direção explícita tem prioridade; senão auto-detecta pela posição atual
      const actions = wp.direction
        ? (dirsActions[wp.direction] ?? [])
        : actionsForDirection(dirsActions, wp.axis, curVal, wp.target)
      state.waypointIndex++
      navStates.set(character.id, state)
      console.log(`[nav] NAVIGATE_RUN wp=${state.waypointIndex - 1} axis=${wp.axis} cur=${curVal} target=${wp.target} tol=${wp.tolerance} dir=${wp.direction ?? "auto"}`)
      return c.json({
        objectiveId: label,
        objectiveType: "NAVIGATE_RUN",
        payload: { actions, axis: wp.axis, target: wp.target, tolerance: wp.tolerance },
      })
    }

    // Sem tolerância: click tap
    navStates.set(character.id, state)
    const clickPos = clickForDirection(dirs, wp.axis, curVal, wp.target)
    console.log(`[nav] GO_TO_LOCATION wp=${state.waypointIndex} axis=${wp.axis} cur=${curVal} target=${wp.target}`)
    return c.json({ objectiveId: label, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })
  }

  // Todos os waypoints concluídos — destino final em 3 fases explícitas
  // navState NÃO é deletado ao chegar: sem isso o próximo tick voltaria para waypointIndex=0.
  // É limpo apenas por respawn ou GET /agent/config (início do agente).
  const destPhase = state.destPhase ?? 0

  // Fase 0 → correr até X ±3
  if (destPhase === 0) {
    state.destPhase = 1
    navStates.set(character.id, state)
    const runActions = actionsForDirection(dirsActions, "X", curX, cfg.destX)
    if (runActions.length > 0) {
      console.log(`[dest] NAVIGATE_RUN X cur=${curX} target=${cfg.destX}`)
      return c.json({
        objectiveId:   "dest-run-x",
        objectiveType: "NAVIGATE_RUN",
        payload:       { actions: runActions, axis: "X", target: cfg.destX, tolerance: 3 },
      })
    }
    // sem ações de corrida → avança fase via IDLE, próximo tick entra na fase 1
    return c.json({ objectiveId: "dest-run-x-skip", objectiveType: "IDLE", payload: {} })
  }

  // Fase 1 → correr até Y ±3
  if (destPhase === 1) {
    state.destPhase = 2
    navStates.set(character.id, state)
    const runActions = actionsForDirection(dirsActions, "Y", curY, cfg.destY)
    if (runActions.length > 0) {
      console.log(`[dest] NAVIGATE_RUN Y cur=${curY} target=${cfg.destY}`)
      return c.json({
        objectiveId:   "dest-run-y",
        objectiveType: "NAVIGATE_RUN",
        payload:       { actions: runActions, axis: "Y", target: cfg.destY, tolerance: 3 },
      })
    }
    return c.json({ objectiveId: "dest-run-y-skip", objectiveType: "IDLE", payload: {} })
  }

  // Fase 3 → macro já ligado, fica em IDLE
  if (destPhase === 3) {
    return c.json({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
  }

  // Fase 2 → click tap; ao coincidir exatamente com a coordenada final, dispara ligar macro
  const atExact = curX === cfg.destX && curY === cfg.destY
  if (atExact) {
    const ligarMacro = route.ligarMacro ?? []
    if (ligarMacro.length > 0) {
      state.destPhase = 3
      navStates.set(character.id, state)
      console.log(`[dest] EXECUTE_ACTIONS ligar-macro — coord exata (${curX},${curY})`)
      return c.json({ objectiveId: "ligar-macro", objectiveType: "EXECUTE_ACTIONS", payload: { actions: ligarMacro } })
    }
    return c.json({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
  }

  // Ainda não chegou → click tap na direção necessária
  const atDestX  = curX === cfg.destX
  const clickPos = atDestX
    ? clickForDirection(dirs, "Y", curY, cfg.destY)
    : clickForDirection(dirs, "X", curX, cfg.destX)
  const destLabel = atDestX ? `dest(Y=${cfg.destY})` : `dest(X=${cfg.destX})`

  console.log(`[dest] cur=(${curX},${curY}) dest=(${cfg.destX},${cfg.destY}) click=(${clickPos.x},${clickPos.y})`)
  return c.json({ objectiveId: destLabel, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })
})

// POST /agent/error
app.post("/error", async (c) => {
  const { character } = c.get("auth")
  const { error } = await c.req.json<{ error: string }>()
  console.error(`[agent:error] character=${character.nickname} error=${error}`)
  return c.json({ ok: true })
})

export default app
