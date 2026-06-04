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

const DEST_THRESHOLD = 20

interface ClickPoint { x: number; y: number }

type DirectionActionType = "MOVE_MOUSE" | "MOVE_MOUSE_BY" | "MIDDLE_DOWN" | "MIDDLE_UP" | "PRESS_KEY" | "WAIT"
interface DirectionAction {
  type: DirectionActionType
  x?:   number   // MOVE_MOUSE
  y?:   number   // MOVE_MOUSE
  dx?:  number   // MOVE_MOUSE_BY
  dy?:  number   // MOVE_MOUSE_BY
  key?: string   // PRESS_KEY
  ms?:  number   // WAIT
}

interface DirectionalClicks {
  xPlus: ClickPoint; xMinus: ClickPoint
  yPlus: ClickPoint; yMinus: ClickPoint
}
interface DirectionalActions {
  xPlus: DirectionAction[]; xMinus: DirectionAction[]
  yPlus: DirectionAction[]; yMinus: DirectionAction[]
}
interface RouteWaypoint {
  axis: "X" | "Y"; target: number
  hasTolerance: boolean; tolerance: number
  direction?: "xPlus" | "xMinus" | "yPlus" | "yMinus"
}
interface DragonFieldRoute {
  directionalClicks:  DirectionalClicks
  directionalActions: DirectionalActions
  waypoints:          RouteWaypoint[]
}
interface DragonFieldConfig { destX: number; destY: number }

interface NavState { waypointIndex: number }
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

  if (body.isDead) {
    navStates.delete(character.id)
    return c.json({ objectiveId: "", objectiveType: "RESPAWN", payload: {} })
  }

  const rows = await db.select().from(macroConfigs)
    .where(eq(macroConfigs.characterId, character.id))

  const routeRow  = rows.find((r) => r.macroType === "DRAGON_FIELD_ROUTE")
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

  if (state.waypointIndex < waypoints.length) {
    const wp     = waypoints[state.waypointIndex]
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

  // Todos os waypoints concluídos — destino final (sempre modo click)
  if (Math.abs(curX - cfg.destX) <= DEST_THRESHOLD && Math.abs(curY - cfg.destY) <= DEST_THRESHOLD) {
    navStates.delete(character.id)
    return c.json({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
  }

  const atDestX = Math.abs(curX - cfg.destX) <= DEST_THRESHOLD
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
