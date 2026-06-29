import { eq }             from "drizzle-orm"
import { db }             from "../../db"
import { macros }         from "../../db/schema"
import type {
  TickBody, NavState, DragonFieldRoute,
} from "./types"
import {
  navStates,
} from "./state"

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

  const route = routeRow.config as DragonFieldRoute
  const cfg   = (body.clientConfig ?? {}) as { destX?: number; destY?: number }

  console.log(tag, "route ok | waypoints=%d destX=%s destY=%s", (route.waypoints ?? []).length, cfg.destX ?? "null", cfg.destY ?? "null")

  const { x: curX, y: curY } = body.position
  const state: NavState = navStates.get(instanceId) ?? { waypointIndex: 0 }
  const waypoints       = route.waypoints ?? []

  // Navegação agora é feita pelo Python agent via NAVIGATE_TO (A* + projeção)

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

    const label  = `wp-${state.waypointIndex}(${wp.axis}=${wp.axis === "XY" ? `${wp.targetX},${wp.targetY}` : wp.target})`

    if (wp.axis === "XY") {
      const atXY = Math.abs(curX - (wp.targetX ?? 0)) + Math.abs(curY - (wp.targetY ?? 0)) <= 3
      if (atXY) { state.waypointIndex++; navStates.set(instanceId, state); return st({ objectiveId: label, objectiveType: "IDLE", payload: {} }) }
    } else {
      const curVal = wp.axis === "X" ? curX : curY
      if (satisfiesOp(curVal, wp.op, wp.target)) {
        state.waypointIndex++; navStates.set(instanceId, state)
        return st({ objectiveId: label, objectiveType: "IDLE", payload: {} })
      }
    }

    const navTargetX = wp.axis === "XY" ? (wp.targetX ?? 0) : wp.axis === "X" ? wp.target : curX
    const navTargetY = wp.axis === "XY" ? (wp.targetY ?? 0) : wp.axis === "Y" ? wp.target : curY
    const { findPath } = await import("./heightmap")
    const wpPath = findPath(curX, curY, navTargetX, navTargetY)
    navStates.set(instanceId, state)
    return st({ objectiveId: label, objectiveType: "EXECUTE_ACTIONS", payload: { actions: [{ type: "NAVIGATE_PATH", path: wpPath, targetX: navTargetX, targetY: navTargetY, preciseEnd: wp.preciseEnd ?? false }] } })
  }

  if (!cfg.destX || !cfg.destY) {
    console.log(tag, "→ IDLE (destX/destY não recebidos no clientConfig)")
    return st({ objectiveId: "", objectiveType: "IDLE", payload: {} })
  }
  const destX = cfg.destX
  const destY = cfg.destY

  const destPhase = state.destPhase ?? 0

  if (destPhase === 0) {
    const { findPath } = await import("./heightmap")
    const destPath = findPath(curX, curY, destX, destY)
    state.destPhase = 1; navStates.set(instanceId, state)
    return st({ objectiveId: "dest-navigate", objectiveType: "EXECUTE_ACTIONS", payload: {
      actions: [{ type: "NAVIGATE_PATH", path: destPath, targetX: destX, targetY: destY }]
    } })
  }

  if (destPhase === 1) {
    const atExact = Math.abs(curX - destX) + Math.abs(curY - destY) <= 3
    if (atExact) {
      const ligarMacro = route.ligarMacro ?? []
      if (ligarMacro.length > 0) {
        state.destPhase = 2; navStates.set(instanceId, state)
        return st({ objectiveId: "ligar-macro", objectiveType: "EXECUTE_ACTIONS", payload: { actions: ligarMacro } })
      }
      state.destPhase = 2; navStates.set(instanceId, state)
      return st({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
    }
    state.destPhase = 0; navStates.set(instanceId, state)
    return st({ objectiveId: "dest-retry", objectiveType: "IDLE", payload: {} })
  }

  return st({ objectiveId: "arrived", objectiveType: "IDLE", payload: {} })
}
