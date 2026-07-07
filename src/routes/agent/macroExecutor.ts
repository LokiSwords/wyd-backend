import { eq } from "drizzle-orm"
import { db } from "../../db"
import { macros } from "../../db/schema"
import type {
  CustomMacro, FlowItem, ConditionSpec, ConditionType, DirectionAction,
  MacroExecState,
  CheckTemplate, CheckOcr, Objective,
} from "./types"
import { macroExecStates, startPointerOverrides } from "./state"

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

function resolveAction(action: Record<string, unknown> | undefined, vars: Record<string, unknown>): void {
  if (!action) return
  if (action.x != null) action.x = resolveVal(action.x, vars)
  if (action.y != null) action.y = resolveVal(action.y, vars)
  if (action.moveAfterX != null) action.moveAfterX = resolveVal(action.moveAfterX, vars)
  if (action.moveAfterY != null) action.moveAfterY = resolveVal(action.moveAfterY, vars)
  if (action.dx != null) action.dx = resolveVal(action.dx, vars)
  if (action.dy != null) action.dy = resolveVal(action.dy, vars)
  resolveRegion(action.region as { x: number; y: number; w: number; h: number } | undefined, vars)
}

function resolveFlowItem(item: FlowItem, vars: Record<string, unknown>): void {
  if (item.itemType === "action") resolveAction(item.action as unknown as Record<string, unknown>, vars)
  if (item.itemType === "navigate") {
    if (item.target != null) item.target = resolveVal(item.target, vars)
    if (item.targetX != null) item.targetX = resolveVal(item.targetX, vars)
    if (item.targetY != null) item.targetY = resolveVal(item.targetY, vars)
  }
  if (item.itemType === "goto" && item.condition) {
    const c = item.condition
    if (c.x != null) c.x = resolveVal(c.x, vars)
    if (c.y != null) c.y = resolveVal(c.y, vars)
    if (c.tolerance != null) c.tolerance = resolveVal(c.tolerance, vars)
    resolveRegion(c.region, vars)
  }
}

function resolveConfigVars(macro: CustomMacro, vars: Record<string, unknown>): void {
  for (const item of macro.flow ?? []) resolveFlowItem(item, vars)
  for (const pf of macro.parallelBlocks ?? []) {
    const t = pf.trigger
    if (t.x != null) t.x = resolveVal(t.x, vars)
    if (t.y != null) t.y = resolveVal(t.y, vars)
    if (t.tolerance != null) t.tolerance = resolveVal(t.tolerance, vars)
    resolveRegion(t.region, vars)
    for (const item of pf.flow ?? []) resolveFlowItem(item, vars)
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

function ocrKey(region: { x: number; y: number; w: number; h: number } | undefined): string {
  if (!region) return "full"
  return `${region.x}_${region.y}_${region.w}_${region.h}`
}

function evalCondition(
  cond:            ConditionSpec,
  curX:            number,
  curY:            number,
  dfConfig:        { destX?: number; destY?: number },
  templateResults: Record<string, boolean>,
  characterType?:  "FISICO" | "MAGO",
  ocrResults?:     Record<string, string>,
): boolean {
  switch (cond.type) {
    case "NONE": return false
    case "CHARACTER_IS": return characterType != null && characterType === cond.characterType
    case "SPOT_FINAL":
      if (!dfConfig?.destX || !dfConfig?.destY) return false
      return curX === dfConfig.destX && curY === dfConfig.destY
    case "COORDINATES_EXACT": return curX === (cond.x ?? 0) && curY === (cond.y ?? 0)
    case "COORDINATES_TOLERANCE": {
      const tol = cond.tolerance ?? 0
      return Math.abs(curX - (cond.x ?? 0)) <= tol && Math.abs(curY - (cond.y ?? 0)) <= tol
    }
    case "COORDINATES_NOT_EQUAL": {
      const tol = cond.tolerance ?? 0
      if (tol > 0) return Math.abs(curX - (cond.x ?? 0)) > tol || Math.abs(curY - (cond.y ?? 0)) > tol
      return curX !== (cond.x ?? 0) || curY !== (cond.y ?? 0)
    }
    case "TEMPLATE_FOUND": {
      const names = [cond.templateName, ...((cond as any).templateNames ?? [])].filter(Boolean) as string[]
      return names.some((n) => templateResults[n] === true)
    }
    case "TEMPLATE_NOT_FOUND": {
      const names = [cond.templateName, ...((cond as any).templateNames ?? [])].filter(Boolean) as string[]
      return names.length > 0 && names.every((n) => templateResults[n] === false)
    }
    case "COORD_EQ_X":  return curX === (cond.x ?? 0)
    case "COORD_EQ_Y":  return curY === (cond.y ?? 0)
    case "COORD_NEQ_X": return curX !== (cond.x ?? 0)
    case "COORD_NEQ_Y": return curY !== (cond.y ?? 0)
    case "COORD_GT_X":  return curX > (cond.x ?? 0)
    case "COORD_LT_X":  return curX < (cond.x ?? 0)
    case "COORD_GT_Y":  return curY > (cond.y ?? 0)
    case "COORD_LT_Y":  return curY < (cond.y ?? 0)
    case "OCR_TEXT_FOUND":
    case "OCR_TEXT_NOT_FOUND": {
      const key       = ocrKey(cond.region)
      const result    = (ocrResults?.[key] ?? "").toLowerCase()
      const candidates = [cond.ocrText ?? "", ...(cond.ocrTexts ?? [])].filter(Boolean).map((t) => t.toLowerCase())
      const matches   = candidates.some((exp) => cond.ocrMatch === "exact" ? result === exp : result.includes(exp))
      return cond.type === "OCR_TEXT_FOUND" ? matches : !matches
    }
    default: return false
  }
}

const TEMPLATE_CONDITION_TYPES: ConditionType[] = ["TEMPLATE_FOUND", "TEMPLATE_NOT_FOUND"]
const OCR_CONDITION_TYPES: ConditionType[] = ["OCR_TEXT_FOUND", "OCR_TEXT_NOT_FOUND"]

function collectTemplatesFromFlow(flow: FlowItem[], ct: CheckTemplate[]): void {
  for (const item of flow) {
    if (item.itemType !== "goto" || !item.condition) continue
    const cond = item.condition
    if (!TEMPLATE_CONDITION_TYPES.includes(cond.type)) continue
    const names = [cond.templateName, ...((cond as any).templateNames ?? [])].filter(Boolean) as string[]
    const hasOcr = !!(cond.ocrText || (cond.ocrTexts ?? []).length)
    for (const name of names) {
      if (!ct.find((t) => t.name === name)) {
        const entry: CheckTemplate = { name, region: cond.region, threshold: cond.threshold }
        if (hasOcr) {
          entry.ocrText              = cond.ocrText
          entry.ocrTexts             = cond.ocrTexts
          entry.ocrPsm               = cond.ocrPsm
          entry.ocrMatch             = cond.ocrMatch
          entry.ocrRegion            = (cond as any).ocrRegion
          entry.ocrUseTemplateRegion = (cond as any).ocrUseTemplateRegion
          entry.ocrPadTop            = (cond as any).ocrPadTop
          entry.ocrPadBottom         = (cond as any).ocrPadBottom
          entry.ocrPadLeft           = (cond as any).ocrPadLeft
          entry.ocrPadRight          = (cond as any).ocrPadRight
          entry.ocrPreprocess        = (cond as any).ocrPreprocess
        }
        ct.push(entry)
      }
    }
  }
}

function collectOcrFromFlow(flow: FlowItem[], co: CheckOcr[]): void {
  for (const item of flow) {
    if (item.itemType !== "goto" || !item.condition) continue
    const cond = item.condition
    if (!OCR_CONDITION_TYPES.includes(cond.type)) continue
    const key = ocrKey(cond.region)
    if (!co.find((o) => o.key === key)) co.push({ key, region: cond.region, psm: cond.ocrPsm, preprocess: (cond as any).ocrPreprocess })
  }
}

// ── Motor de execução de um fluxo (compartilhado entre fluxo principal e paralelos) ──

interface FlowCtx {
  curX: number; curY: number
  dfConfig: { destX?: number; destY?: number }
  templateResults: Record<string, boolean>
  ocrResults: Record<string, string>
  characterType?: "FISICO" | "MAGO"
  ct: CheckTemplate[]
  co: CheckOcr[]
  lastMonitorCheckAt?: number
  onLabelPass: (label: string) => void
}

type FlowResult =
  | { kind: "idle"; pointer: number; lastMonitorCheckAt?: number }
  | { kind: "actions"; actions: DirectionAction[]; pointer: number }
  | { kind: "navigate"; targetX: number; targetY: number; preciseEnd: boolean; pointer: number }
  | { kind: "empty" }

function runFlow(flow: FlowItem[], startPointer: number, ctx: FlowCtx, tag: string): FlowResult {
  if (!flow.length) return { kind: "empty" }

  const labelMap = new Map<string, number>()
  flow.forEach((it, idx) => { if (it.label) labelMap.set(it.label, idx) })

  let pointer = startPointer
  let iter = 0

  // Chegou ao fim do fluxo: para ali, idle pra sempre (só sai via gotoLabel externo)
  if (pointer >= flow.length) return { kind: "idle", pointer: flow.length }

  while (iter < 200) {
    iter++
    if (pointer >= flow.length) return { kind: "idle", pointer: flow.length, lastMonitorCheckAt: ctx.lastMonitorCheckAt }
    if (pointer < 0) pointer = 0

    const item = flow[pointer]
    if (item.label) ctx.onLabelPass(item.label)

    if (item.itemType === "goto") {
      // Sem condition definida = goto incondicional (sempre verdadeiro)
      const result = item.condition ? evalCondition(item.condition, ctx.curX, ctx.curY, ctx.dfConfig, ctx.templateResults, ctx.characterType, ctx.ocrResults) : true
      const targetLabel = result ? item.ifTrueLabel : item.ifFalseLabel
      pointer = targetLabel != null && labelMap.has(targetLabel) ? labelMap.get(targetLabel)! : pointer + 1
      continue
    }

    if (item.itemType === "navigate") {
      const navTargetX = item.axis === "XY" ? (item.targetX ?? 0) : item.axis === "X" ? (item.target ?? 0) : ctx.curX
      const navTargetY = item.axis === "XY" ? (item.targetY ?? 0) : item.axis === "Y" ? (item.target ?? 0) : ctx.curY
      let satisfied: boolean
      if (item.axis === "XY") {
        const tol = item.preciseEnd ? 0 : 3
        satisfied = Math.abs(ctx.curX - navTargetX) + Math.abs(ctx.curY - navTargetY) <= tol
      } else {
        const curVal = item.axis === "X" ? ctx.curX : ctx.curY
        satisfied = satisfiesOp(curVal, item.op ?? "=", item.target ?? 0)
      }
      if (satisfied) { pointer = pointer + 1; continue }
      return { kind: "navigate", targetX: navTargetX, targetY: navTargetY, preciseEnd: item.preciseEnd ?? false, pointer }
    }

    // itemType === "action"
    if (item.action?.type === "WAIT_FOR_IMAGE") {
      const tName      = item.action.templateName ?? ""
      const region      = item.action.region
      const intervalMs = (item.action.timeoutMs != null && item.action.timeoutMs > 0) ? item.action.timeoutMs : 0

      if (tName && ctx.templateResults[tName] === true) { pointer = pointer + 1; continue }

      const now     = Date.now()
      const elapsed = now - (ctx.lastMonitorCheckAt ?? 0)
      let nextCheckAt = ctx.lastMonitorCheckAt
      if (intervalMs === 0 || elapsed >= intervalMs) {
        if (tName && !ctx.ct.find((t) => t.name === tName)) ctx.ct.push({ name: tName, region })
        if (intervalMs > 0) nextCheckAt = now
      }
      return { kind: "idle", pointer, lastMonitorCheckAt: nextCheckAt }
    }

    if (item.action?.type === "WAIT_FOR_OCR_TEXT") {
      const region      = item.action.region
      const key         = ocrKey(region)
      const result      = (ctx.ocrResults[key] ?? "").toLowerCase()
      const candidates  = [item.action.ocrText ?? "", ...(item.action.ocrTexts ?? [])].filter(Boolean).map((t) => t.toLowerCase())
      const intervalMs  = (item.action.timeoutMs != null && item.action.timeoutMs > 0) ? item.action.timeoutMs : 0
      const found       = candidates.some((exp) => item.action!.ocrMatch === "exact" ? result === exp : result.includes(exp))

      if (found) { pointer = pointer + 1; continue }

      const now     = Date.now()
      const elapsed = now - (ctx.lastMonitorCheckAt ?? 0)
      let nextCheckAt = ctx.lastMonitorCheckAt
      if (intervalMs === 0 || elapsed >= intervalMs) {
        if (!ctx.co.find((o) => o.key === key)) ctx.co.push({ key, region, psm: item.action.ocrPsm })
        if (intervalMs > 0) nextCheckAt = now
      }
      return { kind: "idle", pointer, lastMonitorCheckAt: nextCheckAt }
    }

    const batch: DirectionAction[] = []
    let p = pointer
    while (p < flow.length) {
      const it = flow[p]
      if (it.itemType !== "action") break
      if (it.action?.type === "WAIT_FOR_IMAGE") break
      if (it.action?.type === "WAIT_FOR_OCR_TEXT") break
      if (p !== pointer && it.label) ctx.onLabelPass(it.label)
      if (it.action) batch.push(it.action)
      p++
    }
    if (batch.length === 0) { pointer = pointer + 1; continue }
    return { kind: "actions", actions: batch, pointer: p }
  }

  console.error(`[macro:${tag}] loop infinito detectado no fluxo, pointer=${pointer}`)
  return { kind: "idle", pointer }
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
  ocrResults?:     Record<string, string>,
): Promise<Objective> {
  const ct: CheckTemplate[] = []
  const co: CheckOcr[]      = []
  const idle = (): Objective => ({ objectiveId: "idle", objectiveType: "IDLE", payload: {}, checkTemplates: ct, checkOcr: co })
  const obj  = (objectiveId: string, objectiveType: string, payload: object): Objective => ({ objectiveId, objectiveType, payload, checkTemplates: ct, checkOcr: co })

  const macroRow = await db.query.macros.findFirst({ where: eq(macros.id, macroId) })
  if (!macroRow) return idle()

  const macro    = macroRow.config as CustomMacro
  const dfConfig = (clientConfig ?? {}) as { destX?: number; destY?: number }

  resolveConfigVars(macro, clientConfig ?? {})

  if (!macro.flow?.length && !macro.parallelBlocks?.length) return idle()

  let exState = macroExecStates.get(instanceId) as MacroExecState | undefined
  if (!exState || exState.macroId !== macroId) {
    const initialPointer = startPointerOverrides.get(instanceId) ?? 0
    startPointerOverrides.delete(instanceId)
    exState = { macroId, pointer: initialPointer, actionsEmitted: false, parallelStates: new Map() }
    macroExecStates.set(instanceId, exState)
  }
  if (!exState.parallelStates) exState.parallelStates = new Map()

  const { x: curX, y: curY } = position
  const _match = (b: { characterType?: "FISICO" | "MAGO" | null }): boolean => matchesCharacterType(b, characterType)

  // Coleta proativa de templates e OCR: todos os goto do fluxo principal + paralelos armados/full-time
  collectTemplatesFromFlow(macro.flow ?? [], ct)
  collectOcrFromFlow(macro.flow ?? [], co)
  for (const pf of macro.parallelBlocks ?? []) {
    if (pf.triggerAfterLabel) {
      const pfs = exState.parallelStates.get(pf.id)
      if (!pfs?.armed) continue
    }
    collectTemplatesFromFlow(pf.flow ?? [], ct)
    collectOcrFromFlow(pf.flow ?? [], co)
    if (TEMPLATE_CONDITION_TYPES.includes(pf.trigger.type) && pf.trigger.templateName) {
      if (!ct.find((t) => t.name === pf.trigger.templateName)) ct.push({ name: pf.trigger.templateName, region: pf.trigger.region })
    }
    if (OCR_CONDITION_TYPES.includes(pf.trigger.type)) {
      const key = ocrKey(pf.trigger.region)
      if (!co.find((o) => o.key === key)) co.push({ key, region: pf.trigger.region, psm: pf.trigger.ocrPsm })
    }
  }

  function armLabel(label: string): void {
    for (const pf of macro!.parallelBlocks ?? []) {
      if (pf.triggerAfterLabel === label) {
        let pfs = exState!.parallelStates.get(pf.id)
        if (!pfs) { pfs = { triggered: false, pointer: 0, actionsEmitted: false }; exState!.parallelStates.set(pf.id, pfs) }
        pfs.armed = true
      }
    }
  }

  // ── Fluxos paralelos ─────────────────────────────────────────────────────────
  for (const pf of (macro.parallelBlocks ?? [])) {
    let pfs = exState.parallelStates.get(pf.id)
    if (!pfs) { pfs = { triggered: false, pointer: 0, actionsEmitted: false }; exState.parallelStates.set(pf.id, pfs) }

    if (pf.triggerAfterLabel && !pfs.armed) continue

    const condResult = evalCondition(pf.trigger, curX, curY, dfConfig, templateResults, characterType, ocrResults)
    if (pfs.onCompleteDone && !condResult) pfs.onCompleteDone = false

    if (!pfs.triggered && !pfs.onCompleteDone && condResult && _match(pf)) {
      pfs.triggered = true; pfs.pointer = 0; pfs.actionsEmitted = false
      macroExecStates.set(instanceId, exState)
    }

    if (!pfs.triggered) continue

    const pfCtx: FlowCtx = {
      curX, curY, dfConfig, templateResults, ocrResults: ocrResults ?? {}, characterType, ct, co,
      lastMonitorCheckAt: pfs.lastMonitorCheckAt,
      onLabelPass: () => {}, // paralelos não armam outros via suas próprias labels (poderia ser adicionado depois se necessário)
    }
    const result = runFlow(pf.flow ?? [], pfs.pointer, pfCtx, `${macroId}:parallel:${pf.id}`)
    pfs.lastMonitorCheckAt = pfCtx.lastMonitorCheckAt

    if (result.kind === "empty") {
      pfs.triggered = false; pfs.onCompleteDone = true
    } else if (result.kind === "actions") {
      pfs.pointer = result.pointer
      macroExecStates.set(instanceId, exState)
      return obj(`parallel-${pf.id}-${result.pointer}`, "EXECUTE_ACTIONS", { actions: result.actions })
    } else if (result.kind === "navigate") {
      pfs.pointer = result.pointer
      const { findPath } = await import("./heightmap")
      const path = findPath(curX, curY, result.targetX, result.targetY)
      macroExecStates.set(instanceId, exState)
      return obj(`parallel-${pf.id}-nav`, "EXECUTE_ACTIONS", {
        actions: [{ type: "NAVIGATE_PATH", path, targetX: result.targetX, targetY: result.targetY, preciseEnd: result.preciseEnd }]
      })
    } else {
      pfs.pointer = result.pointer
      // Fluxo paralelo chegou ao fim das suas ações == considerar completo
      if (pfs.pointer >= (pf.flow ?? []).length) {
        if (pf.onComplete?.gotoLabel) {
          const idx = (macro.flow ?? []).findIndex((it) => it.label === pf.onComplete!.gotoLabel)
          if (idx >= 0) exState.pointer = idx
        }
        pfs.triggered = false; pfs.pointer = 0; pfs.actionsEmitted = false; pfs.onCompleteDone = true
        if (pf.triggerAfterLabel) pfs.armed = false
      }
    }
    macroExecStates.set(instanceId, exState)
  }

  if (isDead) { macroExecStates.set(instanceId, exState); return idle() }

  // ── Fluxo principal ──────────────────────────────────────────────────────────
  if (!macro.flow?.length) { macroExecStates.set(instanceId, exState); return idle() }

  const mainCtx: FlowCtx = {
    curX, curY, dfConfig, templateResults, ocrResults: ocrResults ?? {}, characterType, ct, co,
    lastMonitorCheckAt: exState.lastMonitorCheckAt,
    onLabelPass: armLabel,
  }
  const result = runFlow(macro.flow, exState.pointer, mainCtx, macroId)
  exState.lastMonitorCheckAt = mainCtx.lastMonitorCheckAt

  if (result.kind === "actions") {
    exState.pointer = result.pointer
    macroExecStates.set(instanceId, exState)
    return obj(`flow-${result.pointer}`, "EXECUTE_ACTIONS", { actions: result.actions })
  }
  if (result.kind === "navigate") {
    exState.pointer = result.pointer
    const { findPath } = await import("./heightmap")
    const path = findPath(curX, curY, result.targetX, result.targetY)
    macroExecStates.set(instanceId, exState)
    return obj("flow-nav", "EXECUTE_ACTIONS", {
      actions: [{ type: "NAVIGATE_PATH", path, targetX: result.targetX, targetY: result.targetY, preciseEnd: result.preciseEnd }]
    })
  }
  if (result.kind === "idle") exState.pointer = result.pointer

  macroExecStates.set(instanceId, exState)
  return idle()
}
