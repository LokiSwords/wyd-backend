import { z } from "zod"

// ── Tick body ──────────────────────────────────────────────────────────────────

export const TickBodySchema = z.object({
  position:        z.object({ x: z.number().finite(), y: z.number().finite() }),
  isDead:          z.boolean(),
  macroId:         z.string().min(1).max(100).optional(),
  templateResults: z.record(z.string(), z.boolean()).optional(),
  characterType:   z.enum(["FISICO", "MAGO"]).optional(),
  clientConfig:    z.record(z.string(), z.unknown()).optional(),
})
export type TickBody = z.infer<typeof TickBodySchema>

// ── Directional ────────────────────────────────────────────────────────────────

export interface ClickPoint { x: number; y: number }

export type DirectionActionType = "MOVE_MOUSE" | "MOVE_MOUSE_BY" | "MIDDLE_DOWN" | "MIDDLE_UP" | "PRESS_KEY" | "KEY_DOWN" | "KEY_UP" | "MOVE_TO_TEMPLATE" | "WAIT" | "CLICK_UNTIL_IMAGE" | "WAIT_FOR_IMAGE" | "INTERRUPT_IF" | "SKIP_IF" | "SPOT_FINAL"
export interface DirectionAction {
  type:           DirectionActionType
  x?:             number; y?: number
  dx?:            number; dy?: number
  key?:           string; ms?: number
  templateName?:  string
  templateNames?: string[]
  region?:        { x: number; y: number; w: number; h: number }
  timeoutMs?:     number
  moveAfterX?:    number; moveAfterY?: number
  conditionType?: "TEMPLATE_FOUND" | "TEMPLATE_NOT_FOUND" | "COORDINATES_EXACT" | "COORDINATES_TOLERANCE" | "COORDINATES_NOT_EQUAL" | "COORD_EQ_X" | "COORD_EQ_Y" | "COORD_NEQ_X" | "COORD_NEQ_Y" | "COORD_GT_X" | "COORD_LT_X" | "COORD_GT_Y" | "COORD_LT_Y"
  tolerance?:     number
  nextBlockId?:   string
  skipCount?:     number
  count?:         number
}

export interface DirectionalClicks {
  xPlus: ClickPoint; xMinus: ClickPoint
  yPlus: ClickPoint; yMinus: ClickPoint
}
export interface DirectionalActions {
  xPlus: DirectionAction[]; xMinus: DirectionAction[]
  yPlus: DirectionAction[]; yMinus: DirectionAction[]
}

// ── Route waypoints ────────────────────────────────────────────────────────────

export interface WaypointStep {
  type?: "waypoint"
  axis: "X" | "Y"; target: number
  op: ">=" | "<=" | "="
  direction?: "xPlus" | "xMinus" | "yPlus" | "yMinus"
  zone?: { xMin: number; xMax: number; yMin: number; yMax: number }
}
export interface ActionRouteStep {
  type: "action"
  actions: DirectionAction[]
}
export type RouteWaypoint = WaypointStep | ActionRouteStep

// ── Dragon Field ───────────────────────────────────────────────────────────────

export interface DragonFieldRoute {
  directionalClicks:  DirectionalClicks
  directionalActions: DirectionalActions
  waypoints:          RouteWaypoint[]
  ligarMacro?:        DirectionAction[]
  desligarMacro?:     DirectionAction[]
  startupActions?:    DirectionAction[]
}
export interface DragonFieldConfig { destX: number; destY: number }

// ── Navigation state ───────────────────────────────────────────────────────────

export interface NavRunning {
  axis:       "X" | "Y"
  target:     number
  op?:        ">=" | "<=" | "="
  tolerance?: number
  advance:    "waypoint" | "destPhase"
  lastVal:    number | null
  stuckTicks: number
  runActions: DirectionAction[]
}
export interface NavState {
  waypointIndex: number
  destPhase?:    0 | 1 | 2 | 3
  startupDone?:  boolean
  navigating?:   NavRunning
}

// ── Exit conditions ────────────────────────────────────────────────────────────

export type ExitConditionType = "NONE" | "SPOT_FINAL" | "COORDINATES_EXACT" | "COORDINATES_TOLERANCE" | "COORDINATES_NOT_EQUAL" | "TEMPLATE_FOUND" | "TEMPLATE_NOT_FOUND"

export interface ExitCondition {
  id:            string
  type:          ExitConditionType
  x?:            number; y?: number; tolerance?: number
  templateName?: string
  region?:       { x: number; y: number; w: number; h: number }
  earlyExit?:    boolean
  nextBlockIds:  string[]
  clearOthers?:  boolean
  splitByCharacterType?:    boolean
  nextBlockIdsFisico?:      string[]; nextBlockIdsMago?: string[]
  branchOnResult?:          boolean
  nextBlockIdsTrue?:        string[]; nextBlockIdsFalse?: string[]
  nextBlockIdsTrueFisico?:  string[]; nextBlockIdsTrueMago?: string[]
  nextBlockIdsFalseFisico?: string[]; nextBlockIdsFalseMago?: string[]
}

// ── Macro structure ────────────────────────────────────────────────────────────

export interface DirectionalCfgEntry { clickPoint: ClickPoint; actions: DirectionAction[] }
export type GlobalBlock = { id: string; type: "directional"; config: { xPlus: DirectionalCfgEntry; xMinus: DirectionalCfgEntry; yPlus: DirectionalCfgEntry; yMinus: DirectionalCfgEntry } }

export type ExecSection =
  | { id: string; type: "startup";       actions: DirectionAction[] }
  | { id: string; type: "route";         waypoints: RouteWaypoint[] }
  | { id: string; type: "actions";       actions: DirectionAction[] }
  | { id: string; type: "macro-control"; ligarMacro: DirectionAction[]; desligarMacro: DirectionAction[] }

export interface ExecBlock {
  id:             string
  name:           string
  characterType?: "FISICO" | "MAGO" | null
  sections:       ExecSection[]
  exitConditions: ExitCondition[]
}

export interface ParallelBlock {
  id:             string
  name:           string
  characterType?: "FISICO" | "MAGO" | null
  trigger:        ExitCondition
  sections:       ExecSection[]
  onComplete?:    { clearMainFlow?: boolean; startBlockId?: string }
  triggerAfterBlockId?: string
}

export interface CustomMacro {
  id:              string
  name:            string
  globalBlocks:    GlobalBlock[]
  execBlocks:      ExecBlock[]
  parallelBlocks?: ParallelBlock[]
}

// ── Execution state ────────────────────────────────────────────────────────────

export interface BlockExecState {
  sectionIndex:        number
  waypointIndex:       number
  actionsEmitted:      boolean
  destPhase?:          0 | 1 | 2 | 3
  monitorTriggered?:   boolean
  navigating?:         NavRunning
  lastMonitorCheckAt?: number
}

export interface ParallelBlockState {
  triggered:       boolean
  sectionIndex:    number
  actionsEmitted:  boolean
  onCompleteDone?: boolean
  lastCheckedAt?:  number
  armed?:          boolean
}

export interface MacroExecState {
  macroId:             string
  startupDone:         boolean
  activeBlocks:        Map<string, BlockExecState>
  parallelBlockStates: Map<string, ParallelBlockState>
}

export interface CheckTemplate { name: string; region?: { x: number; y: number; w: number; h: number } }
export type Objective = { objectiveId: string; objectiveType: string; payload: object; checkTemplates?: CheckTemplate[] }

// ── Constants ──────────────────────────────────────────────────────────────────

export const SESSION_TTL_MS  = 60_000
export const DEST_THRESHOLD  = 0
export const LOOP_SENTINEL   = "__loop__"
