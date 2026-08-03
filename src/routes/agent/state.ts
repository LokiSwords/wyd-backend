import type { NavState, MacroExecState } from "./types"

export const navStates        = new Map<string, NavState>()
export const navStateLastSeen = new Map<string, number>()
export const processingTick   = new Set<string>()
export const macroExecStates  = new Map<string, MacroExecState>()

export interface LivePosition { licenseId: string; x: number; y: number; ts: number }
export const livePositions = new Map<string, LivePosition>()

setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60_000
  for (const [id, ts] of navStateLastSeen) {
    if (ts < cutoff) {
      navStates.delete(id)
      macroExecStates.delete(id)
      navStateLastSeen.delete(id)
    }
  }
  const posCutoff = Date.now() - 120_000
  for (const [id, pos] of livePositions) {
    if (pos.ts < posCutoff) livePositions.delete(id)
  }
}, 60 * 60_000).unref()
