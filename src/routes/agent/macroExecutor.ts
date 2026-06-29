import { eq }           from "drizzle-orm"
import { db }           from "../../db"
import { macros }       from "../../db/schema"
import type {
  CustomMacro, ExecSection, ExitCondition, RouteWaypoint, DirectionAction,
  MacroExecState, BlockExecState,
  CheckTemplate, Objective,
} from "./types"
import { LOOP_SENTINEL }  from "./types"
import { macroExecStates }                                  from "./state"

// ── Variable resolution ───────────────────────────────────────────────────────

function resolveVal(v: unknown, vars: Record<string, unknown>): number {
  if (typeof v === "number") return v
  if (typeof v === "string") {
    const m = v.trim().match(/^\{\{(.+?)\}\}$/)
    if (m && vars[m[1]] != null) return Number(vars[m[1]])
    const n = parseFloat(v)
    return isNaN(n) ? 0 : n
  }
  return 0
}

function resolveRegion(r: { x: number; y: number; w: number; h: number } | undefined, vars: Record<string, unknown>): void {
  if (!r) return
  r.x = resolveVal(r.x, vars)
  r.y = resolveVal(r.y, vars)
  r.w = resolveVal(r.w, vars)
  r.h = resolveVal(r.h, vars)
}

function resolveActions(actions: Record<string, unknown>[], vars: Record<string, unknown>): void {
  for (const action of actions) {
    if (action.x != null) action.x = resolveVal(action.x, vars)
    if (action.y != null) action.y = resolveVal(action.y, vars)
    if (action.tolerance != null) action.tolerance = resolveVal(action.tolerance, vars)
    if (action.moveAfterX != null) action.moveAfterX = resolveVal(action.moveAfterX, vars)
    if (action.moveAfterY != null) action.moveAfterY = resolveVal(action.moveAfterY, vars)
    if (action.dx != null) action.dx = resolveVal(action.dx, vars)
    if (action.dy != null) action.dy = resolveVal(action.dy, vars)
    resolveRegion(action.region as { x: number; y: number; w: number; h: number } | undefined, vars)
  }
}

function resolveConfigVars(macro: CustomMacro, vars: Record<string, unknown>): void {
  for (const eb of macro.execBlocks ?? []) {
    for (const cond of eb.exitConditions ?? []) {
      if (cond.x != null) cond.x = resolveVal(cond.x, vars)
      if (cond.y != null) cond.y = resolveVal(cond.y, vars)
      if (cond.tolerance != null) cond.tolerance = resolveVal(cond.tolerance, vars)
      resolveRegion(cond.region, vars)
    }
    for (const sec of eb.sections ?? []) {
      if (sec.type === "route") {
        for (const wp of (sec as { waypoints?: RouteWaypoint[] }).waypoints ?? []) {
          if ("target" in wp) wp.target = resolveVal(wp.target, vars)
          if ("targetX" in wp) wp.targetX = resolveVal(wp.targetX, vars)
          if ("targetY" in wp) wp.targetY = resolveVal(wp.targetY, vars)
          if ("actions" in wp && Array.isArray(wp.actions)) {
            resolveActions(wp.actions as unknown as Record<string, unknown>[], vars)
          }
        }
      }
      if (sec.type === "actions" || sec.type === "startup") {
        resolveActions((sec as unknown as { actions?: Record<string, unknown>[] }).actions ?? [], vars)
      }
    }
  }
  for (const pb of macro.parallelBlocks ?? []) {
    const t = pb.trigger
    if (t.x != null) t.x = resolveVal(t.x, vars)
    if (t.y != null) t.y = resolveVal(t.y, vars)
    if (t.tolerance != null) t.tolerance = resolveVal(t.tolerance, vars)
    resolveRegion(t.region, vars)
    for (const sec of pb.sections ?? []) {
      if (sec.type === "actions") resolveActions((sec as unknown as { actions?: Record<string, unknown>[] }).actions ?? [], vars)
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function satisfiesOp(curVal: number, op: ">=" | "<=" | "=", target: number): boolean {
  if (op === ">=") return curVal >= target
  if (op === "<=") return curVal <= target
  return curVal === target
}

function matchesCharacterType(
  b: { characterType?: "FISICO" | "MAGO" | null },
  characterType?: "FISICO" | "MAGO",
): boolean {
  return !b.characterType || b.characterType === characterType
}

function resolveNextBlockIds(
  cond:          ExitCondition,
  characterType?: "FISICO" | "MAGO",
): string[] {
  if (cond.splitByCharacterType) {
    if (characterType === "FISICO") return cond.nextBlockIdsFisico ?? []
    if (characterType === "MAGO")   return cond.nextBlockIdsMago   ?? []
    return []
  }
  return cond.nextBlockIds
}

function evalCond(
  cond:            ExitCondition,
  curX:            number,
  curY:            number,
  dfConfig:        { destX?: number; destY?: number },
  templateResults: Record<string, boolean>,
): boolean {
  if (cond.type === "NONE")          return false
  if (cond.type === "SPOT_FINAL") {
    if (!dfConfig?.destX || !dfConfig?.destY) return false
    return curX === dfConfig.destX && curY === dfConfig.destY
  }
  if (cond.type === "COORDINATES_EXACT")     return curX === (cond.x ?? 0) && curY === (cond.y ?? 0)
  if (cond.type === "COORDINATES_TOLERANCE") {
    const tol = cond.tolerance ?? 0
    return Math.abs(curX - (cond.x ?? 0)) <= tol && Math.abs(curY - (cond.y ?? 0)) <= tol
  }
  if (cond.type === "COORDINATES_NOT_EQUAL") {
    const tol = cond.tolerance ?? 0
    if (tol > 0) return Math.abs(curX - (cond.x ?? 0)) > tol || Math.abs(curY - (cond.y ?? 0)) > tol
    return curX !== (cond.x ?? 0) || curY !== (cond.y ?? 0)
  }
  if (cond.type === "TEMPLATE_FOUND")     return templateResults[cond.templateName ?? ""] === true
  if (cond.type === "TEMPLATE_NOT_FOUND") return templateResults[cond.templateName ?? ""] === false
  return false
}

// ── Main executor ──────────────────────────────────────────────────────────────

export async function handleCustomMacroTick(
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

  resolveConfigVars(macro, clientConfig ?? {})

  if (!macro.execBlocks?.length) return idle()

  let exState = macroExecStates.get(instanceId)
  if (!exState || exState.macroId !== macroId) {
    exState = { macroId, startupDone: false, activeBlocks: new Map(), parallelBlockStates: new Map() }
    exState.activeBlocks.set(macro.execBlocks[0].id, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
    macroExecStates.set(instanceId, exState)
  }
  if (!exState.parallelBlockStates) exState.parallelBlockStates = new Map()

  const { x: curX, y: curY } = position

  const _evalCond = (cond: ExitCondition): boolean => evalCond(cond, curX, curY, dfConfig, templateResults)
  const _match    = (b: { characterType?: "FISICO" | "MAGO" | null }): boolean => matchesCharacterType(b, characterType)
  const _resolve  = (cond: ExitCondition): string[] => resolveNextBlockIds(cond, characterType)

  function armTriggeredBlocks(transitionedBlockId: string): void {
    for (const pb of macro.parallelBlocks ?? []) {
      if (pb.triggerAfterBlockId === transitionedBlockId) {
        let pbs = exState!.parallelBlockStates.get(pb.id)
        if (!pbs) { pbs = { triggered: false, sectionIndex: 0, actionsEmitted: false }; exState!.parallelBlockStates.set(pb.id, pbs) }
        pbs.armed = true
      }
    }
  }

  // Coleta templates a verificar
  for (const eb of macro.execBlocks) {
    if (!exState.activeBlocks.has(eb.id)) continue
    for (const cond of eb.exitConditions) {
      if ((cond.type === "TEMPLATE_FOUND" || cond.type === "TEMPLATE_NOT_FOUND") && cond.templateName) {
        if (!ct.find((t) => t.name === cond.templateName)) ct.push({ name: cond.templateName, region: cond.region })
      }
    }
  }
  for (const pb of (macro.parallelBlocks ?? [])) {
    if (pb.triggerAfterBlockId) {
      const pbs = exState.parallelBlockStates.get(pb.id)
      if (!pbs?.armed) continue
    }
    if ((pb.trigger.type === "TEMPLATE_FOUND" || pb.trigger.type === "TEMPLATE_NOT_FOUND") && pb.trigger.templateName) {
      if (!ct.find((t) => t.name === pb.trigger.templateName)) ct.push({ name: pb.trigger.templateName, region: pb.trigger.region })
    }
  }

  // Coleta templates de ações INTERRUPT_IF dos blocos ativos
  for (const eb of macro.execBlocks) {
    if (!exState.activeBlocks.has(eb.id)) continue
    for (const sec of eb.sections ?? []) {
      if (sec.type !== "actions" && sec.type !== "startup") continue
      for (const act of (sec as { actions: DirectionAction[] }).actions) {
        if (act.type === "INTERRUPT_IF" && act.templateName && (act.conditionType === "TEMPLATE_FOUND" || act.conditionType === "TEMPLATE_NOT_FOUND")) {
          if (!ct.find((t) => t.name === act.templateName)) ct.push({ name: act.templateName!, region: act.region })
        }
      }
    }
  }

  // ── Parallel blocks ──────────────────────────────────────────────────────────
  for (const pb of (macro.parallelBlocks ?? [])) {
    let pbs = exState.parallelBlockStates.get(pb.id)
    if (!pbs) { pbs = { triggered: false, sectionIndex: 0, actionsEmitted: false }; exState.parallelBlockStates.set(pb.id, pbs) }

    if (pb.triggerAfterBlockId && !pbs.armed) continue

    const condResult = _evalCond(pb.trigger)
    if (pbs.onCompleteDone && !condResult) pbs.onCompleteDone = false

    if (!pbs.triggered && !pbs.onCompleteDone && condResult && _match(pb)) {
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
      if (pb.triggerAfterBlockId) pbs.armed = false
      macroExecStates.set(instanceId, exState)
    }
  }

  if (isDead) { macroExecStates.set(instanceId, exState); return idle() }

  // ── Blocos principais ────────────────────────────────────────────────────────
  blockLoop: for (const [blockId, bst] of exState.activeBlocks) {
    const block = macro.execBlocks.find((b) => b.id === blockId)
    if (!block) { exState.activeBlocks.delete(blockId); continue }

    const exitConds = block.exitConditions ?? []

    // Checa interrupções (earlyExit) — avaliam mesmo durante navegação/ações
    for (const cond of exitConds) {
      if (!cond.earlyExit || cond.type === "NONE") continue
      const result = _evalCond(cond)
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
          nextIds = _resolve(cond)
        }
        const isLoop = nextIds.length === 1 && nextIds[0] === LOOP_SENTINEL
        if (isLoop) {
          exState.activeBlocks.set(blockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
        } else {
          if (cond.clearOthers) exState.activeBlocks.clear()
          else exState.activeBlocks.delete(blockId)
          for (const nextId of nextIds) {
            const next = macro.execBlocks.find((b) => b.id === nextId)
            if (next && _match(next) && !exState.activeBlocks.has(nextId)) {
              exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
            }
          }
        }
        armTriggeredBlocks(blockId)
        macroExecStates.set(instanceId, exState)
        return idle()
      }
    }

    for (const cond of exitConds) {
      if (cond.type === "NONE" || cond.earlyExit) continue
      const result    = _evalCond(cond)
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
          nextIds = _resolve(cond)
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
            if (next && _match(next) && !exState.activeBlocks.has(nextId)) {
              exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
            }
          }
        }
        armTriggeredBlocks(blockId)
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
        const firstAct = sec.actions[0] as typeof sec.actions[0] | undefined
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

        for (const act of sec.actions) {
          if (act.type !== "INTERRUPT_IF" || !act.nextBlockId) continue
          const ct2 = act.conditionType ?? "TEMPLATE_FOUND"
          let condMet = false
          if (ct2 === "TEMPLATE_FOUND") condMet = templateResults[act.templateName ?? ""] === true
          else if (ct2 === "TEMPLATE_NOT_FOUND") condMet = templateResults[act.templateName ?? ""] === false
          else if (ct2 === "COORDINATES_EXACT") condMet = curX === (act.x ?? 0) && curY === (act.y ?? 0)
          else if (ct2 === "COORDINATES_TOLERANCE") { const tol = act.tolerance ?? 0; condMet = Math.abs(curX - (act.x ?? 0)) <= tol && Math.abs(curY - (act.y ?? 0)) <= tol }
          else if (ct2 === "COORDINATES_NOT_EQUAL") { const tol = act.tolerance ?? 0; condMet = tol > 0 ? (Math.abs(curX - (act.x ?? 0)) > tol || Math.abs(curY - (act.y ?? 0)) > tol) : (curX !== (act.x ?? 0) || curY !== (act.y ?? 0)) }
          else if (ct2 === "COORD_EQ_X") condMet = curX === (act.x ?? 0)
          else if (ct2 === "COORD_EQ_Y") condMet = curY === (act.y ?? 0)
          else if (ct2 === "COORD_NEQ_X") condMet = curX !== (act.x ?? 0)
          else if (ct2 === "COORD_NEQ_Y") condMet = curY !== (act.y ?? 0)
          else if (ct2 === "COORD_GT_X") condMet = curX > (act.x ?? 0)
          else if (ct2 === "COORD_LT_X") condMet = curX < (act.x ?? 0)
          else if (ct2 === "COORD_GT_Y") condMet = curY > (act.y ?? 0)
          else if (ct2 === "COORD_LT_Y") condMet = curY < (act.y ?? 0)
          if (condMet) {
            exState.activeBlocks.delete(blockId)
            const next = macro.execBlocks.find((b) => b.id === act.nextBlockId)
            if (next && _match(next)) exState.activeBlocks.set(act.nextBlockId!, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
            armTriggeredBlocks(blockId)
            macroExecStates.set(instanceId, exState)
            return idle()
          }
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
            const { findPath } = await import("./heightmap")
            const path = findPath(curX, curY, destX, destY)
            bst.destPhase = 1; macroExecStates.set(instanceId, exState)
            return obj("dest-navigate", "EXECUTE_ACTIONS", {
              actions: [{ type: "NAVIGATE_PATH", path, targetX: destX, targetY: destY }]
            })
          }

          if (dp === 1) {
            const atExact = Math.abs(curX - destX) + Math.abs(curY - destY) <= 3
            if (atExact) {
              bst.destPhase = 2; macroExecStates.set(instanceId, exState)
              const mcSec = block.sections.find((s): s is Extract<ExecSection, { type: "macro-control" }> => s.type === "macro-control")
              if ((mcSec?.ligarMacro?.length ?? 0) > 0) return obj("ligar-macro", "EXECUTE_ACTIONS", { actions: mcSec!.ligarMacro })
              bst.sectionIndex++; bst.waypointIndex = 0; bst.destPhase = undefined; continue
            }
            // Ainda não chegou, tentar de novo
            bst.destPhase = 0; macroExecStates.set(instanceId, exState); return idle()
          }

          if (dp === 2) { bst.sectionIndex++; bst.waypointIndex = 0; bst.destPhase = undefined; continue }
        }

        const wp = wps[bst.waypointIndex]
        if (wp.type === "action") {
          bst.waypointIndex++; macroExecStates.set(instanceId, exState)
          return obj(`route-action-${bst.waypointIndex}`, "EXECUTE_ACTIONS", { actions: wp.actions })
        }
        if (wp.axis === "XY") {
          const tol = wp.preciseEnd ? 0 : 3
          const atXY = Math.abs(curX - (wp.targetX ?? 0)) + Math.abs(curY - (wp.targetY ?? 0)) <= tol
          if (atXY) { bst.waypointIndex++; macroExecStates.set(instanceId, exState); return idle() }
        } else {
          const curVal = wp.axis === "X" ? curX : curY
          if (satisfiesOp(curVal, wp.op, wp.target)) {
            bst.waypointIndex++; macroExecStates.set(instanceId, exState); return idle()
          }
        }
        const navTargetX = wp.axis === "XY" ? (wp.targetX ?? 0) : wp.axis === "X" ? wp.target : curX
        const navTargetY = wp.axis === "XY" ? (wp.targetY ?? 0) : wp.axis === "Y" ? wp.target : curY
        const { findPath: fp } = await import("./heightmap")
        const navPath = fp(curX, curY, navTargetX, navTargetY)
        macroExecStates.set(instanceId, exState)
        return obj(`route-nav-${bst.waypointIndex}`, "EXECUTE_ACTIONS", {
          actions: [{ type: "NAVIGATE_PATH", path: navPath, targetX: navTargetX, targetY: navTargetY, preciseEnd: wp.preciseEnd ?? false }]
        })
      }

      if (sec.type === "macro-control") { bst.sectionIndex++; continue }
      bst.sectionIndex++
    }

    const noneCond = exitConds.find((c) => c.type === "NONE" || (c.type as string) === "SPOT_FINAL")
    if (noneCond) {
      const noneNextIds = _resolve(noneCond)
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
          if (next && _match(next) && !exState.activeBlocks.has(nextId)) {
            exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
          }
        }
      }
      armTriggeredBlocks(blockId)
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
