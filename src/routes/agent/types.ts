import { z } from "zod"

// ── Tick body ──────────────────────────────────────────────────────────────────

export const TickBodySchema = z.object({
  position:        z.object({ x: z.number().finite(), y: z.number().finite() }),
  isDead:          z.boolean(),
  macroId:         z.string().min(1).max(100).optional(),
  templateResults: z.record(z.string(), z.boolean()).optional(),
  ocrResults:      z.record(z.string(), z.string()).optional(),
  characterType:   z.enum(["FISICO", "MAGO"]).optional(),
  clientConfig:    z.record(z.string(), z.unknown()).optional(),
})
export type TickBody = z.infer<typeof TickBodySchema>

// ── Actions ───────────────────────────────────────────────────────────────────

export interface ClickPoint { x: number; y: number }

export type DirectionActionType = "MOVE_MOUSE" | "MOVE_MOUSE_BY" | "MIDDLE_DOWN" | "MIDDLE_UP" | "PRESS_KEY" | "KEY_DOWN" | "KEY_UP" | "MOVE_TO_TEMPLATE" | "INTERACT_NPC" | "NAVIGATE_TO" | "NAVIGATE_PATH" | "WAIT" | "CLICK_UNTIL_IMAGE" | "WAIT_FOR_IMAGE" | "WAIT_FOR_OCR_TEXT" | "MOVE_TO_OCR_TEXT"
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
  npcName?:       string
  count?:         number
  ocrText?:                string
  ocrTexts?:               string[]
  ocrPsm?:                 number
  ocrMatch?:               "contains" | "exact"
  ocrRegion?:              { x: number; y: number; w: number; h: number }
  ocrUseTemplateRegion?:   boolean
  ocrPadTop?:              number
  ocrPadBottom?:           number
  ocrPadLeft?:             number
  ocrPadRight?:            number
  ocrPreprocess?:          "otsu" | "white"
}

// ── Route waypoints ────────────────────────────────────────────────────────────

export interface WaypointStep {
  type?: "waypoint"
  axis: "X" | "Y" | "XY"; target: number
  op: ">=" | "<=" | "="
  targetX?: number; targetY?: number
  preciseEnd?: boolean
}
export interface ActionRouteStep {
  type: "action"
  actions: DirectionAction[]
}
export type RouteWaypoint = WaypointStep | ActionRouteStep

// ── Dragon Field ───────────────────────────────────────────────────────────────

export interface DragonFieldRoute {
  waypoints:          RouteWaypoint[]
  ligarMacro?:        DirectionAction[]
  desligarMacro?:     DirectionAction[]
  startupActions?:    DirectionAction[]
}
export interface DragonFieldConfig { destX: number; destY: number }

// ── Navigation state ───────────────────────────────────────────────────────────

export interface NavState {
  waypointIndex: number
  destPhase?:    0 | 1 | 2 | 3
  startupDone?:  boolean
}

// ── Condições (reusadas por GOTO_IF e por triggers de fluxo paralelo) ──────────

export type ConditionType = "NONE" | "SPOT_FINAL" | "COORDINATES_EXACT" | "COORDINATES_TOLERANCE" | "COORDINATES_NOT_EQUAL" | "TEMPLATE_FOUND" | "TEMPLATE_NOT_FOUND" | "COORD_EQ_X" | "COORD_EQ_Y" | "COORD_NEQ_X" | "COORD_NEQ_Y" | "COORD_GT_X" | "COORD_LT_X" | "COORD_GT_Y" | "COORD_LT_Y" | "CHARACTER_IS" | "OCR_TEXT_FOUND" | "OCR_TEXT_NOT_FOUND"

export interface ConditionSpec {
  type:            ConditionType
  x?:              number; y?: number; tolerance?: number
  templateName?:   string
  templateNames?:  string[]
  region?:         { x: number; y: number; w: number; h: number }
  characterType?:  "FISICO" | "MAGO"
  threshold?:      number
  ocrText?:              string
  ocrTexts?:             string[]
  ocrPsm?:               number
  ocrMatch?:             "contains" | "exact"
  ocrRegion?:            { x: number; y: number; w: number; h: number }
  ocrUseTemplateRegion?: boolean
  ocrPadTop?:            number
  ocrPadBottom?:         number
  ocrPadLeft?:           number
  ocrPadRight?:          number
  ocrPreprocess?:        "otsu" | "white"
}

// ── Fluxo (substitui ExecBlock/ExecSection/ExitCondition) ──────────────────────

export type FlowItemType = "action" | "navigate" | "goto"

export interface FlowItem {
  id:       string
  label?:   string
  itemType: FlowItemType

  // itemType === "action"
  action?: DirectionAction

  // itemType === "navigate" (mesmos campos do WaypointStep)
  axis?:        "X" | "Y" | "XY"
  target?:      number
  op?:          ">=" | "<=" | "="
  targetX?:     number; targetY?: number
  preciseEnd?:  boolean

  // itemType === "goto"
  condition?:    ConditionSpec
  ifTrueLabel?:  string
  ifFalseLabel?: string
}

export interface ParallelFlow {
  id:                string
  name:              string
  characterType?:    "FISICO" | "MAGO" | null
  trigger:           ConditionSpec
  triggerAfterLabel?: string
  flow:              FlowItem[]
  onComplete?:       { gotoLabel?: string }
}

export interface CustomMacro {
  id:              string
  name:            string
  macroCategory?:  "DRAGON_FIELD" | "CUSTOM"
  flow:            FlowItem[]
  parallelBlocks?: ParallelFlow[]
}

// ── Execution state ────────────────────────────────────────────────────────────

export interface ParallelFlowState {
  triggered:       boolean
  pointer:         number
  actionsEmitted:  boolean
  onCompleteDone?: boolean
  armed?:          boolean
  lastMonitorCheckAt?: number
}

export interface MacroExecState {
  macroId:        string
  pointer:        number
  actionsEmitted: boolean
  lastMonitorCheckAt?: number
  parallelStates: Map<string, ParallelFlowState>
}

export interface CheckTemplate {
  name: string
  region?: { x: number; y: number; w: number; h: number }
  threshold?: number
  ocrText?: string
  ocrTexts?: string[]
  ocrRegion?: { x: number; y: number; w: number; h: number }
  ocrUseTemplateRegion?: boolean
  ocrPadTop?: number
  ocrPadBottom?: number
  ocrPadLeft?: number
  ocrPadRight?: number
  ocrPsm?: number
  ocrMatch?: "contains" | "exact"
  ocrPreprocess?: "otsu" | "white"
}
export interface CheckOcr      { key: string;  region?: { x: number; y: number; w: number; h: number }; psm?: number; preprocess?: "otsu" | "white" }
export type Objective = { objectiveId: string; objectiveType: string; payload: object; checkTemplates?: CheckTemplate[]; checkOcr?: CheckOcr[] }

// ── Constants ──────────────────────────────────────────────────────────────────

export const SESSION_TTL_MS  = 60_000
