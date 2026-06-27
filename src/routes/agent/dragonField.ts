import { eq }             from "drizzle-orm"
import { db }             from "../../db"
import { macros }         from "../../db/schema"
import type {
  TickBody, NavState, DragonFieldRoute, DragonFieldConfig, ClickPoint,
} from "./types"
import {
  navStates,
} from "./state"
import {
  clickForDirection, actionsForDirection, unstuckActions, STOP_RUN_ACTIONS,
} from "./navigation"

function satisfiesOp(curVal: number, op: ">=" | "<=" | "=", target: number): boolean {
  if (op === ">=") return curVal >= target
  if (op === "<=") return curVal <= target
  return curVal === target
}

export async function handleDragonFieldTick(
  instanceId: string,
  body:        TickBody,
  st:          (obj: object) => Response,
): Promise<Response> {
  const tag = `[tick:legacy:${instanceId.slice(0, 8)}]`
  console.log(tag, "pos=(%d,%d) dead=%s clientConfig=%o", body.position.x, body.position.y, body.isDead, body.clientConfig ?? null)

  const routeRow = await db.query.macros.findFirst({ where: eq(macros.screen, "DRAGON_FIELD_ROUTE") })

  if (body.isDead) {
    navStates.delete(instanceId)
    const desligarMacro = (routeRow?.config as DragonFieldRoute | undefined)?.desligarMacro ?? []
    console.log(tag, "→ RESPAWN")
    return st({ objectiveId: "respawn", objectiveType: "RESPAWN", payload: { desligarMacro } })
  }

  if (!routeRow) {
    console.log(tag, "→ IDLE (DRAGON_FIELD_ROUTE não encontrado no banco)")
    return st({ objectiveId: "", objectiveType: "IDLE", payload: {} })
  }

  const route       = routeRow.config as DragonFieldRoute
  const cfg         = (body.clientConfig ?? {}) as { destX?: number; destY?: number }
  const dirs        = route.directionalClicks
  const dirsActions = route.directionalActions ?? { xPlus: [], xMinus: [], yPlus: [], yMinus: [] }

  // Resolve variáveis {{destX}}, {{destY}} etc. nas ações direcionais
  const vars = body.clientConfig ?? {}
  for (const dir of [dirsActions.xPlus, dirsActions.xMinus, dirsActions.yPlus, dirsActions.yMinus]) {
    for (const act of dir as unknown as Record<string, unknown>[]) {
      if (act.x != null && typeof act.x === "string") { const m = (act.x as string).match(/^\{\{(.+?)\}\}$/); if (m && vars[m[1]] != null) act.x = Number(vars[m[1]]) }
      if (act.y != null && typeof act.y === "string") { const m = (act.y as string).match(/^\{\{(.+?)\}\}$/); if (m && vars[m[1]] != null) act.y = Number(vars[m[1]]) }
      if (act.tolerance != null && typeof act.tolerance === "string") { const m = (act.tolerance as string).match(/^\{\{(.+?)\}\}$/); if (m && vars[m[1]] != null) act.tolerance = Number(vars[m[1]]) }
    }
  }

  console.log(tag, "route ok | waypoints=%d destX=%s destY=%s dirs=%s", (route.waypoints ?? []).length, cfg.destX ?? "null", cfg.destY ?? "null", dirs ? "ok" : "ausente")

  if (!dirs?.xPlus || !dirs?.xMinus || !dirs?.yPlus || !dirs?.yMinus) {
    console.log(tag, "→ IDLE (directionalClicks incompleto: %o)", dirs)
    return st({ objectiveId: "", objectiveType: "IDLE", payload: {} })
  }

  const { x: curX, y: curY } = body.position
  const state: NavState = navStates.get(instanceId) ?? { waypointIndex: 0 }
  const waypoints       = route.waypoints ?? []

  if (state.navigating) {
    const nav = state.navigating
    const curVal = nav.axis === "X" ? curX : curY
    const navDone = nav.op ? satisfiesOp(curVal, nav.op, nav.target) : Math.abs(curVal - nav.target) <= (nav.tolerance ?? 0)
    if (navDone) {
      state.navigating = undefined
      // "waypoint": não avança aqui — próximo tick verifica zona antes de incrementar
      if (nav.advance !== "waypoint") state.destPhase = ((state.destPhase ?? 0) + 1) as 0 | 1 | 2 | 3
      navStates.set(instanceId, state)
      return st({ objectiveId: "stop-run", objectiveType: "EXECUTE_ACTIONS", payload: { actions: STOP_RUN_ACTIONS } })
    }
    if (curVal === nav.lastVal) {
      nav.stuckTicks++
      if (nav.stuckTicks >= 10) {
        nav.stuckTicks = 0
        navStates.set(instanceId, state)
        return st({ objectiveId: "unstuck", objectiveType: "EXECUTE_ACTIONS", payload: { actions: unstuckActions(nav, dirsActions) } })
      }
    } else { nav.stuckTicks = 0; nav.lastVal = curVal }
    navStates.set(instanceId, state)
    return st({ objectiveId: "running", objectiveType: "IDLE", payload: {} })
  }

  if (!state.startupDone) {
    state.startupDone = true
    navStates.set(instanceId, state)
    const startupActions = route.startupActions ?? []
    if (startupActions.length > 0) {
      return st({ objectiveId: "startup", objectiveType: "EXECUTE_ACTIONS", payload: { actions: startupActions } })
    }
  }

  if (state.waypointIndex < waypoints.length) {
    const wp = waypoints[state.waypointIndex]
    if (wp.type === "action") {
      state.waypointIndex++
      navStates.set(instanceId, state)
      return st({ objectiveId: `action-${state.waypointIndex - 1}`, objectiveType: "EXECUTE_ACTIONS", payload: { actions: wp.actions } })
    }

    const curVal = wp.axis === "X" ? curX : curY
    const label  = `wp-${state.waypointIndex}(${wp.axis}=${wp.target})`

    if (satisfiesOp(curVal, wp.op, wp.target)) {
      if (wp.zone) {
        const { xMin, xMax, yMin, yMax } = wp.zone
        const inZone = curX >= xMin && curX <= xMax && curY >= yMin && curY <= yMax
        if (!inZone) {
          let clickPos: ClickPoint
          if      (curX < xMin) clickPos = dirs.xPlus
          else if (curX > xMax) clickPos = dirs.xMinus
          else if (curY < yMin) clickPos = dirs.yPlus
          else                  clickPos = dirs.yMinus
          navStates.set(instanceId, state)
          return st({ objectiveId: `zone-return-${state.waypointIndex}`, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })
        }
      }
      state.waypointIndex++
      navStates.set(instanceId, state)
      return st({ objectiveId: label, objectiveType: "IDLE", payload: {} })
    }

    if (wp.op !== "=") {
      const actions = wp.direction ? (dirsActions[wp.direction] ?? []) : actionsForDirection(dirsActions, wp.axis, curVal, wp.target)
      state.navigating = { axis: wp.axis, target: wp.target, op: wp.op, advance: "waypoint", lastVal: null, stuckTicks: 0, runActions: actions }
      navStates.set(instanceId, state)
      return st({ objectiveId: label, objectiveType: "NAVIGATE_RUN", payload: { actions, axis: wp.axis, target: wp.target, op: wp.op } })
    }

    navStates.set(instanceId, state)
    const clickPos = clickForDirection(dirs, wp.axis, curVal, wp.target)
    return st({ objectiveId: label, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })
  }

  if (!cfg.destX || !cfg.destY) {
    console.log(tag, "→ IDLE (destX/destY não recebidos no clientConfig)")
    return st({ objectiveId: "", objectiveType: "IDLE", payload: {} })
  }
  const destX = cfg.destX
  const destY = cfg.destY

  const destPhase = state.destPhase ?? 0

  if (destPhase === 0) {
    const runActions = actionsForDirection(dirsActions, "X", curX, destX)
    if (runActions.length > 0) {
      state.navigating = { axis: "X", target: destX, tolerance: 10, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions }
      navStates.set(instanceId, state)
      return st({ objectiveId: "dest-run-x", objectiveType: "NAVIGATE_RUN", payload: { actions: runActions, axis: "X", target: destX, tolerance: 10 } })
    }
    state.destPhase = 1; navStates.set(instanceId, state)
    return st({ objectiveId: "dest-run-x-skip", objectiveType: "IDLE", payload: {} })
  }

  if (destPhase === 1) {
    const runActions = actionsForDirection(dirsActions, "Y", curY, destY)
    if (runActions.length > 0) {
      state.navigating = { axis: "Y", target: destY, tolerance: 10, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions }
      navStates.set(instanceId, state)
      return st({ objectiveId: "dest-run-y", objectiveType: "NAVIGATE_RUN", payload: { actions: runActions, axis: "Y", target: destY, tolerance: 10 } })
    }
    state.destPhase = 2; navStates.set(instanceId, state)
    return st({ objectiveId: "dest-run-y-skip", objectiveType: "IDLE", payload: {} })
  }

  if (destPhase === 3) return st({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })

  const atExact = curX === destX && curY === destY
  if (atExact) {
    const ligarMacro = route.ligarMacro ?? []
    if (ligarMacro.length > 0) {
      state.destPhase = 3; navStates.set(instanceId, state)
      return st({ objectiveId: "ligar-macro", objectiveType: "EXECUTE_ACTIONS", payload: { actions: ligarMacro } })
    }
    return st({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
  }

  const atDestX  = curX === destX
  const clickPos = atDestX ? clickForDirection(dirs, "Y", curY, destY) : clickForDirection(dirs, "X", curX, destX)
  return st({ objectiveId: atDestX ? `dest(Y=${destY})` : `dest(X=${destX})`, objectiveType: "GO_TO_LOCATION", payload: { clickX: clickPos.x, clickY: clickPos.y } })
}
