import type { ClickPoint, DirectionAction, DirectionalClicks, DirectionalActions, NavRunning } from "./types"

export function clickForDirection(dirs: DirectionalClicks, axis: "X" | "Y", current: number, target: number): ClickPoint {
  if (axis === "X") return current < target ? dirs.xPlus : dirs.xMinus
  return current < target ? dirs.yPlus : dirs.yMinus
}

export function actionsForDirection(dirsActions: DirectionalActions, axis: "X" | "Y", current: number, target: number): DirectionAction[] {
  if (axis === "X") return current < target ? (dirsActions.xPlus ?? []) : (dirsActions.xMinus ?? [])
  return current < target ? (dirsActions.yPlus ?? []) : (dirsActions.yMinus ?? [])
}

export function unstuckActions(nav: NavRunning, dirsActions: DirectionalActions): DirectionAction[] {
  const perpActions = nav.axis === "X"
    ? (Math.random() < 0.5 ? dirsActions.yPlus : dirsActions.yMinus)
    : (Math.random() < 0.5 ? dirsActions.xPlus : dirsActions.xMinus)
  return [...perpActions, { type: "WAIT" as const, ms: 400 }, ...nav.runActions]
}

export const STOP_RUN_ACTIONS: DirectionAction[] = [
  { type: "PRESS_KEY", key: "]" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
]
