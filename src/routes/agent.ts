import { Hono }                from "hono"
import { eq, and, like, lt, ne, count, sql } from "drizzle-orm"
import { spawn }               from "child_process"
import { join, dirname }       from "path"
import { fileURLToPath }       from "url"
import { db }                  from "../db"
import { agentLogs, macroConfigs, activeSessions } from "../db/schema"
import { authMiddleware }      from "../middleware/auth"

const SESSION_TTL_MS = 60_000

const agentDir = join(dirname(fileURLToPath(import.meta.url)), "../../../agent")

const app = new Hono()
app.use("*", authMiddleware)

// POST /agent/test-direction
app.post("/test-direction", async (c) => {
  const { pid, actions } = await c.req.json<{ pid: number; actions: object[] }>()

  return new Promise<Response>((resolve) => {
    let resolved = false
    const done = (ok: boolean, error?: string) => {
      if (resolved) return
      resolved = true
      resolve(c.json({ ok, error }) as unknown as Response)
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

type DirectionActionType = "MOVE_MOUSE" | "MOVE_MOUSE_BY" | "MIDDLE_DOWN" | "MIDDLE_UP" | "PRESS_KEY" | "WAIT" | "CLICK_UNTIL_IMAGE" | "WAIT_FOR_IMAGE" | "SPOT_FINAL"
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

interface NavRunning {
  axis:       "X" | "Y"
  target:     number
  tolerance:  number
  advance:    "waypoint" | "destPhase"
  lastVal:    number | null
  stuckTicks: number
  runActions: DirectionAction[]  // ações originais da corrida (usadas no unstuck)
}
interface NavState {
  waypointIndex: number
  destPhase?:    0 | 1 | 2 | 3
  startupDone?:  boolean
  navigating?:   NavRunning
}
const navStates = new Map<string, NavState>()

// Evita processamento concorrente de dois ticks do mesmo personagem
const processingTick = new Set<string>()

function unstuckActions(nav: NavRunning, dirsActions: DirectionalActions): DirectionAction[] {
  const perpActions = nav.axis === "X"
    ? (Math.random() < 0.5 ? dirsActions.yPlus : dirsActions.yMinus)
    : (Math.random() < 0.5 ? dirsActions.xPlus : dirsActions.xMinus)
  return [
    ...perpActions,
    { type: "WAIT", ms: 400 },
    ...nav.runActions,
  ]
}

const STOP_RUN_ACTIONS: DirectionAction[] = [
  { type: "PRESS_KEY", key: "]" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
  { type: "WAIT", ms: 100 },
  { type: "PRESS_KEY", key: "TAB" },
]

// ── Máquina de estados para macros customizados ───────────────────────────────

type ExitConditionType = "NONE" | "SPOT_FINAL" | "COORDINATES_EXACT" | "COORDINATES_TOLERANCE" | "TEMPLATE_FOUND" | "TEMPLATE_NOT_FOUND"

interface ExitCondition {
  id:            string
  type:          ExitConditionType
  x?:            number
  y?:            number
  tolerance?:    number
  templateName?: string
  region?:       { x: number; y: number; w: number; h: number }
  nextBlockIds:  string[]
  clearOthers?:  boolean  // se true: remove todos os outros blocos ativos ao transicionar
  // decisão por tipo de personagem (opcional — substitui nextBlockIds quando ativa)
  splitByCharacterType?: boolean
  nextBlockIdsFisico?:   string[]
  nextBlockIdsMago?:     string[]
}

// ── Novo modelo de macro genérico ─────────────────────────────────────────────

interface DirectionalCfgEntry { clickPoint: { x: number; y: number }; actions: DirectionAction[] }

type GlobalBlock = { id: string; type: "directional"; config: { xPlus: DirectionalCfgEntry; xMinus: DirectionalCfgEntry; yPlus: DirectionalCfgEntry; yMinus: DirectionalCfgEntry } }

type ExecSection =
  | { id: string; type: "startup";       actions: DirectionAction[] }
  | { id: string; type: "route";         waypoints: RouteWaypoint[] }
  | { id: string; type: "actions";       actions: DirectionAction[] }
  | { id: string; type: "macro-control"; ligarMacro: DirectionAction[]; desligarMacro: DirectionAction[] }

interface ExecBlock {
  id:             string
  name:           string
  sections:       ExecSection[]
  exitConditions: ExitCondition[]
}

interface ParallelBlock {
  id:          string
  name:        string
  trigger:     ExitCondition
  sections:    ExecSection[]
  onComplete?: { clearMainFlow?: boolean; startBlockId?: string }
}

interface CustomMacro {
  id:              string
  name:            string
  globalBlocks:    GlobalBlock[]
  execBlocks:      ExecBlock[]
  parallelBlocks?: ParallelBlock[]
}

interface BlockExecState {
  sectionIndex:        number
  waypointIndex:       number
  actionsEmitted:      boolean
  destPhase?:          0 | 1 | 2 | 3
  monitorTriggered?:   boolean
  navigating?:         NavRunning
  lastMonitorCheckAt?: number  // timestamp da última checagem de template (throttle por intervalMs)
}

interface ParallelBlockState {
  triggered:       boolean
  sectionIndex:    number
  actionsEmitted:  boolean
  onCompleteDone?: boolean
  lastCheckedAt?:  number  // timestamp da última avaliação do trigger
}

interface MacroExecState {
  macroId:             string
  startupDone:         boolean
  activeBlocks:        Map<string, BlockExecState>
  parallelBlockStates: Map<string, ParallelBlockState>
}
const macroExecStates = new Map<string, MacroExecState>()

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
  macroExecStates.delete(character.id)
  return c.json({ characterName: character.nickname, addrX: character.addrX, addrY: character.addrY })
})

// POST /agent/tick
app.post("/tick", async (c) => {
  const { character, license } = c.get("auth")

  // ── Enforcement de instâncias ───────────────────────────────────────────────
  const now = new Date()

  // 1. Limpar sessões expiradas desta licença
  await db.delete(activeSessions)
    .where(and(eq(activeSessions.licenseId, license.id), lt(activeSessions.expiresAt, now)))

  // 2. Verificar se este personagem já tem sessão ativa
  const mySession = await db.query.activeSessions.findFirst({
    where: and(
      eq(activeSessions.licenseId, license.id),
      eq(activeSessions.characterName, character.nickname),
    ),
  })

  if (!mySession) {
    // Contar outras sessões ativas nesta licença
    const [{ total }] = await db
      .select({ total: count() })
      .from(activeSessions)
      .where(eq(activeSessions.licenseId, license.id))

    if (total >= license.maxInstances) {
      // Derrubar TODAS as sessões desta licença e bloquear a nova
      await db.delete(activeSessions).where(eq(activeSessions.licenseId, license.id))
      return c.json({ error: "MAX_INSTANCES_EXCEEDED" }, 429)
    }
  }

  // 3. Upsert da sessão com TTL renovado
  const newExpiry = new Date(now.getTime() + SESSION_TTL_MS)
  if (mySession) {
    await db.update(activeSessions)
      .set({ expiresAt: newExpiry })
      .where(eq(activeSessions.id, mySession.id))
  } else {
    await db.insert(activeSessions).values({
      licenseId:     license.id,
      characterName: character.nickname,
      expiresAt:     newExpiry,
    })
  }
  // ────────────────────────────────────────────────────────────────────────────

  const body = await c.req.json<{
    characterName:    string
    position:         { x: number; y: number }
    isDead:           boolean
    macroId?:         string
    templateResults?: Record<string, boolean>  // resultados de template checados pelo agent
    characterType?:   "FISICO" | "MAGO"
  }>()

  // Tick duplicado: agent reenviou antes do anterior terminar → ignora
  if (processingTick.has(character.id)) {
    console.warn(`[tick] duplicado ignorado para ${character.nickname}`)
    return c.json({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
  }
  processingTick.add(character.id)

  try {
    // Fire-and-forget: log não bloqueia o tick mesmo se o DB estiver lento
    db.insert(agentLogs).values({
      characterId: character.id,
      x: body.position.x, y: body.position.y,
      isDead: body.isDead,
    }).catch(() => {/* ignora erros de log */})

    // ── Macro customizado ───────────────────────────────────────────────────────
    if (body.macroId) {
      try {
        const result = await handleCustomMacroTick(character.id, body.macroId, body.position, body.isDead, body.templateResults ?? {}, body.characterType)
        return c.json(result)
      } catch (err) {
        console.error("[tick] ERRO em handleCustomMacroTick:", err)
        return c.json({ objectiveId: "idle", objectiveType: "IDLE", payload: {} })
      }
    }

    // ── Dragon Field ────────────────────────────────────────────────────────────
    const rows = await db.select().from(macroConfigs)
    .where(eq(macroConfigs.characterId, character.id))

  const routeRow  = rows.find((r) => r.macroType === "DRAGON_FIELD_ROUTE")

  if (body.isDead) {
    navStates.delete(character.id)
    macroExecStates.delete(character.id)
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

  // Verifica chegada ao target de corrida atual
  if (state.navigating) {
    const nav = state.navigating
    const curVal = nav.axis === "X" ? curX : curY
    if (Math.abs(curVal - nav.target) <= nav.tolerance) {
      console.log(`[nav] chegou ${nav.axis}=${curVal} target=${nav.target} ±${nav.tolerance}`)
      state.navigating = undefined
      if (nav.advance === "waypoint") state.waypointIndex++
      else state.destPhase = ((state.destPhase ?? 0) + 1) as 0 | 1 | 2 | 3
      navStates.set(character.id, state)
      return c.json({ objectiveId: "stop-run", objectiveType: "EXECUTE_ACTIONS", payload: { actions: STOP_RUN_ACTIONS } })
    }
    if (curVal === nav.lastVal) {
      nav.stuckTicks++
      if (nav.stuckTicks >= 10) {
        console.log(`[nav] stuck ${nav.axis}=${curVal} — curva`)
        nav.stuckTicks = 0
        navStates.set(character.id, state)
        return c.json({ objectiveId: "unstuck", objectiveType: "EXECUTE_ACTIONS", payload: { actions: unstuckActions(nav, dirsActions) } })
      }
    } else {
      nav.stuckTicks = 0
      nav.lastVal = curVal
    }
    navStates.set(character.id, state)
    return c.json({ objectiveId: "running", objectiveType: "IDLE", payload: {} })
  }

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
      const actions = wp.direction
        ? (dirsActions[wp.direction] ?? [])
        : actionsForDirection(dirsActions, wp.axis, curVal, wp.target)
      state.navigating = { axis: wp.axis, target: wp.target, tolerance: wp.tolerance, advance: "waypoint", lastVal: null, stuckTicks: 0, runActions: actions }
      navStates.set(character.id, state)
      console.log(`[nav] NAVIGATE_RUN wp=${state.waypointIndex} axis=${wp.axis} cur=${curVal} target=${wp.target} tol=${wp.tolerance} dir=${wp.direction ?? "auto"}`)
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
    const runActions = actionsForDirection(dirsActions, "X", curX, cfg.destX)
    if (runActions.length > 0) {
      state.navigating = { axis: "X", target: cfg.destX, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions }
      navStates.set(character.id, state)
      console.log(`[dest] NAVIGATE_RUN X cur=${curX} target=${cfg.destX}`)
      return c.json({
        objectiveId:   "dest-run-x",
        objectiveType: "NAVIGATE_RUN",
        payload:       { actions: runActions, axis: "X", target: cfg.destX, tolerance: 3 },
      })
    }
    state.destPhase = 1
    navStates.set(character.id, state)
    return c.json({ objectiveId: "dest-run-x-skip", objectiveType: "IDLE", payload: {} })
  }

  // Fase 1 → correr até Y ±3
  if (destPhase === 1) {
    const runActions = actionsForDirection(dirsActions, "Y", curY, cfg.destY)
    if (runActions.length > 0) {
      state.navigating = { axis: "Y", target: cfg.destY, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions }
      navStates.set(character.id, state)
      console.log(`[dest] NAVIGATE_RUN Y cur=${curY} target=${cfg.destY}`)
      return c.json({
        objectiveId:   "dest-run-y",
        objectiveType: "NAVIGATE_RUN",
        payload:       { actions: runActions, axis: "Y", target: cfg.destY, tolerance: 3 },
      })
    }
    state.destPhase = 2
    navStates.set(character.id, state)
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
  } finally {
    processingTick.delete(character.id)
  }
})

// ── Handler de macro customizado ─────────────────────────────────────────────

interface CheckTemplate { name: string; region?: { x: number; y: number; w: number; h: number } }
type Objective = { objectiveId: string; objectiveType: string; payload: object; checkTemplates?: CheckTemplate[] }

async function handleCustomMacroTick(
  characterId:     string,
  macroId:         string,
  position:        { x: number; y: number },
  isDead:          boolean,
  templateResults: Record<string, boolean>,
  characterType?:  "FISICO" | "MAGO",
): Promise<Objective> {
  const ct: CheckTemplate[] = []  // preenchido após coletar active blocks
  const idle = (): Objective => ({ objectiveId: "idle", objectiveType: "IDLE", payload: {}, checkTemplates: ct })
  const obj  = (objectiveId: string, objectiveType: string, payload: object): Objective => ({ objectiveId, objectiveType, payload, checkTemplates: ct })

  console.log(`[macro:db-select] start`)
  const allRows = await db.select().from(macroConfigs)
    .where(eq(macroConfigs.characterId, characterId))
  console.log(`[macro:db-select] done rows=${allRows.length}`)

  const macroRow = allRows.find((r) => r.macroType === `CUSTOM:${macroId}`)
  if (!macroRow) return idle()
  const macro = macroRow.config as CustomMacro

  // Lê destino do Dragon Field para condição SPOT_FINAL
  const dfConfig = allRows.find((r) => r.macroType === "DRAGON_FIELD")?.config as { destX?: number; destY?: number } | undefined
  if (!macro.execBlocks?.length) return idle()

  // Direcional global
  const dirGlobal = macro.globalBlocks?.find((b): b is GlobalBlock => b.type === "directional")
  const dirs: DirectionalClicks = dirGlobal
    ? { xPlus: dirGlobal.config.xPlus.clickPoint, xMinus: dirGlobal.config.xMinus.clickPoint, yPlus: dirGlobal.config.yPlus.clickPoint, yMinus: dirGlobal.config.yMinus.clickPoint }
    : { xPlus: {x:0,y:0}, xMinus: {x:0,y:0}, yPlus: {x:0,y:0}, yMinus: {x:0,y:0} }
  const dirsActions: DirectionalActions = dirGlobal
    ? { xPlus: dirGlobal.config.xPlus.actions, xMinus: dirGlobal.config.xMinus.actions, yPlus: dirGlobal.config.yPlus.actions, yMinus: dirGlobal.config.yMinus.actions }
    : { xPlus: [], xMinus: [], yPlus: [], yMinus: [] }

  // Inicializa estado
  let exState = macroExecStates.get(characterId)
  if (!exState || exState.macroId !== macroId) {
    exState = { macroId, startupDone: false, activeBlocks: new Map(), parallelBlockStates: new Map() }
    exState.activeBlocks.set(macro.execBlocks[0].id, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
    macroExecStates.set(characterId, exState)
  }
  if (!exState.parallelBlockStates) exState.parallelBlockStates = new Map()

  const { x: curX, y: curY } = position

  const evalCond = (cond: ExitCondition): boolean => {
    if (cond.type === "NONE")              return false
    if (cond.type === "SPOT_FINAL") {
      if (!dfConfig?.destX || !dfConfig?.destY) return false
      return curX === dfConfig.destX && curY === dfConfig.destY
    }
    if (cond.type === "COORDINATES_EXACT")     return curX === (cond.x ?? 0) && curY === (cond.y ?? 0)
    if (cond.type === "COORDINATES_TOLERANCE") {
      const tol = cond.tolerance ?? 0
      return Math.abs(curX - (cond.x ?? 0)) <= tol && Math.abs(curY - (cond.y ?? 0)) <= tol
    }
    if (cond.type === "TEMPLATE_FOUND")     return templateResults[cond.templateName ?? ""] === true
    if (cond.type === "TEMPLATE_NOT_FOUND") return templateResults[cond.templateName ?? ""] === false
    return false
  }

  // Resolve a lista de próximos blocos, considerando a decisão por tipo de personagem
  const resolveNextBlockIds = (cond: ExitCondition): string[] => {
    if (cond.splitByCharacterType) {
      if (characterType === "FISICO") return cond.nextBlockIdsFisico ?? []
      if (characterType === "MAGO")   return cond.nextBlockIdsMago ?? []
      return []
    }
    return cond.nextBlockIds
  }

  // Coleta templates a verificar (popula ct para idle/obj)
  for (const eb of macro.execBlocks) {
    if (!exState.activeBlocks.has(eb.id)) continue
    for (const cond of eb.exitConditions) {
      if ((cond.type === "TEMPLATE_FOUND" || cond.type === "TEMPLATE_NOT_FOUND") && cond.templateName) {
        if (!ct.find((t) => t.name === cond.templateName)) {
          ct.push({ name: cond.templateName, region: cond.region })
        }
      }
    }
  }
  // Coleta templates dos triggers dos parallel blocks
  for (const pb of (macro.parallelBlocks ?? [])) {
    if ((pb.trigger.type === "TEMPLATE_FOUND" || pb.trigger.type === "TEMPLATE_NOT_FOUND") && pb.trigger.templateName) {
      if (!ct.find((t) => t.name === pb.trigger.templateName)) ct.push({ name: pb.trigger.templateName, region: pb.trigger.region })
    }
  }

  // ── Parallel blocks — avaliados a cada tick, independente do fluxo principal ─
  console.log(`[macro:${macroId}] parallelBlocks count=${(macro.parallelBlocks ?? []).length}`)
  for (const pb of (macro.parallelBlocks ?? [])) {
    let pbs = exState.parallelBlockStates.get(pb.id)
    if (!pbs) { pbs = { triggered: false, sectionIndex: 0, actionsEmitted: false }; exState.parallelBlockStates.set(pb.id, pbs) }

    const now = Date.now()
    const elapsed = pbs.lastCheckedAt != null ? now - pbs.lastCheckedAt : null
    pbs.lastCheckedAt = now
    const condResult = evalCond(pb.trigger)
    console.log(`[parallel:${pb.name}] triggerType=${pb.trigger.type} template=${pb.trigger.templateName ?? "(none)"} evalCond=${condResult} triggered=${pbs.triggered} onCompleteDone=${pbs.onCompleteDone ?? false} interval=${elapsed != null ? elapsed + "ms" : "first"}`)

    // Reseta cooldown quando a condição volta a ser falsa (ex: personagem ressuscitou)
    if (pbs.onCompleteDone && !condResult) pbs.onCompleteDone = false

    // Dispara se condição satisfeita e não em cooldown
    if (!pbs.triggered && !pbs.onCompleteDone && condResult) {
      pbs.triggered = true; pbs.sectionIndex = 0; pbs.actionsEmitted = false
      console.log(`[macro:${macroId}] ↯ parallelBlock "${pb.name}" triggered`)
      macroExecStates.set(characterId, exState)
    }

    if (!pbs.triggered) continue

    const pbSections = (pb.sections ?? []).filter((s) => s.type === "actions") as Extract<ExecSection, {type:"actions"}>[]
    console.log(`[parallel:${pb.name}] sections total=${pb.sections?.length ?? 0} actionsType=${pbSections.length} sectionIndex=${pbs.sectionIndex} actionsEmitted=${pbs.actionsEmitted}`)
    pbSections.forEach((s, i) => console.log(`[parallel:${pb.name}]   section[${i}] actions=${s.actions.length}`))

    if (pbs.sectionIndex < pbSections.length) {
      const sec = pbSections[pbs.sectionIndex]
      if (!pbs.actionsEmitted && sec.actions.length > 0) {
        pbs.actionsEmitted = true; macroExecStates.set(characterId, exState)
        console.log(`[parallel:${pb.name}] → EXECUTE_ACTIONS section=${pbs.sectionIndex} actions=${sec.actions.length}`)
        return obj(`parallel-${pb.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: sec.actions })
      }
      pbs.sectionIndex++; pbs.actionsEmitted = false; macroExecStates.set(characterId, exState)
      if (pbs.sectionIndex < pbSections.length) return idle()
    }

    // Todas as seções concluídas → onComplete
    if (pbs.sectionIndex >= pbSections.length && pbs.triggered) {
      console.log(`[macro:${macroId}] ↯ parallelBlock "${pb.name}" complete`)
      if (pb.onComplete?.clearMainFlow) exState.activeBlocks.clear()
      if (pb.onComplete?.startBlockId) {
        const nb = macro.execBlocks.find((b) => b.id === pb.onComplete!.startBlockId)
        if (nb && !exState.activeBlocks.has(pb.onComplete.startBlockId)) {
          exState.activeBlocks.set(pb.onComplete.startBlockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
          exState.startupDone = true
          console.log(`[macro:${macroId}] ↯ restart → "${nb.name}"`)
        }
      }
      pbs.triggered = false; pbs.sectionIndex = 0; pbs.actionsEmitted = false; pbs.onCompleteDone = true
      macroExecStates.set(characterId, exState)
    }
  }

  // Enquanto morto e parallel blocks já agiram, aguarda respawn sem processar fluxo principal
  if (isDead) { macroExecStates.set(characterId, exState); return idle() }

  console.log(`[macro] blocks=${exState.activeBlocks.size} pos=(${curX},${curY}) activeIds=[${[...exState.activeBlocks.keys()].map(id => macro.execBlocks.find(b=>b.id===id)?.name ?? id).join(",")}]`)

  // Itera sobre blocos ativos
  blockLoop: for (const [blockId, bst] of exState.activeBlocks) {
    const block = macro.execBlocks.find((b) => b.id === blockId)
    if (!block) { exState.activeBlocks.delete(blockId); continue }
    const exitTypes = (block.exitConditions ?? []).map((c: ExitCondition) => c.type).join(",")
    console.log(`[macro] block="${block.name}" sectionIndex=${bst.sectionIndex} destPhase=${bst.destPhase} waypointIndex=${bst.waypointIndex} navigating=${!!bst.navigating} exitConds=[${exitTypes}]`)

    // Verifica chegada ao target de corrida do bloco
    if (bst.navigating) {
      const nav = bst.navigating
      const curVal = nav.axis === "X" ? curX : curY
      if (Math.abs(curVal - nav.target) <= nav.tolerance) {
        bst.navigating = undefined
        if (nav.advance === "waypoint") bst.waypointIndex++
        else bst.destPhase = ((bst.destPhase ?? 0) + 1) as 0 | 1 | 2 | 3
        macroExecStates.set(characterId, exState)
        return obj("stop-run", "EXECUTE_ACTIONS", { actions: STOP_RUN_ACTIONS })
      }
      if (curVal === nav.lastVal) {
        nav.stuckTicks++
        if (nav.stuckTicks >= 10) {
          console.log(`[macro:${macroId}] stuck ${nav.axis}=${curVal} — curva`)
          nav.stuckTicks = 0
          macroExecStates.set(characterId, exState)
          return obj("unstuck", "EXECUTE_ACTIONS", { actions: unstuckActions(nav, dirsActions) })
        }
      } else {
        nav.stuckTicks = 0
        nav.lastVal = curVal
      }
      macroExecStates.set(characterId, exState)
      return idle()
    }

    const exitConds = block.exitConditions ?? []

    const LOOP_SENTINEL = "__loop__"

    // Checa condições de saída (não-NONE primeiro)
    for (const cond of exitConds) {
      if (cond.type !== "NONE" && evalCond(cond)) {
        const nextIds = resolveNextBlockIds(cond)
        const isLoop = nextIds.length === 1 && nextIds[0] === LOOP_SENTINEL
        if (isLoop) {
          exState.activeBlocks.set(blockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
          console.log(`[macro:${macroId}] ↺ loop "${block.name}"`)
        } else {
          if (cond.clearOthers) {
            console.log(`[macro:${macroId}] clearOthers: limpando ${exState.activeBlocks.size - 1} bloco(s) ativo(s)`)
            exState.activeBlocks.clear()
          } else {
            exState.activeBlocks.delete(blockId)
          }
          for (const nextId of nextIds) {
            const next = macro.execBlocks.find((b) => b.id === nextId)
            if (next && !exState.activeBlocks.has(nextId)) {
              exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
              console.log(`[macro:${macroId}] → "${next.name}"`)
            }
          }
        }
        macroExecStates.set(characterId, exState)
        return idle()
      }
    }

    // Executa seções do bloco em ordem
    const sections = block.sections ?? []
    let _whileIter = 0
    while (bst.sectionIndex < sections.length) {
      _whileIter++
      if (_whileIter > 100) { console.error(`[macro] LOOP INFINITO detectado sectionIndex=${bst.sectionIndex} sections=${sections.length}`); continue blockLoop }
      const sec = sections[bst.sectionIndex]
      console.log(`[macro] while iter=${_whileIter} sectionIndex=${bst.sectionIndex} type=${sec?.type}`)

      if (sec.type === "startup") {
        if (!exState.startupDone && sec.actions.length > 0) {
          exState.startupDone = true; macroExecStates.set(characterId, exState)
          return obj(`startup-${block.id}`, "EXECUTE_ACTIONS", { actions: sec.actions })
        }
        bst.sectionIndex++; continue
      }

      if (sec.type === "actions") {
        // SPOT_FINAL gate: bloqueia até o personagem chegar na coordenada do dragon field
        const firstAct = sec.actions[0] as DirectionAction | undefined
        if (firstAct?.type === "SPOT_FINAL") {
          const atSpot = !!(dfConfig?.destX) && !!(dfConfig?.destY) &&
            curX === dfConfig.destX && curY === dfConfig.destY
          console.log(`[spot-final] cur=(${curX},${curY}) dest=(${dfConfig?.destX},${dfConfig?.destY}) atSpot=${atSpot}`)
          if (!atSpot) {
            macroExecStates.set(characterId, exState)
            return idle()
          }
          const rest = sec.actions.slice(1)
          if (!bst.actionsEmitted && rest.length > 0) {
            bst.actionsEmitted = true
            macroExecStates.set(characterId, exState)
            return obj(`spot-final-${block.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: rest })
          }
          bst.sectionIndex++; bst.actionsEmitted = false; continue
        }

        // Detecta ação de monitoramento: WAIT_FOR_IMAGE na primeira posição da seção
        // timeoutMs=0/null/undefined → checa todo tick | timeoutMs>0 → intervalo em ms
        const isMonitor = firstAct?.type === "WAIT_FOR_IMAGE"

        if (isMonitor) {
          const tName     = firstAct!.templateName ?? ""
          const region    = firstAct!.region
          const intervalMs = (firstAct!.timeoutMs != null && firstAct!.timeoutMs > 0) ? firstAct!.timeoutMs : 0

          if (bst.monitorTriggered) {
            // Template foi detectado → executa ações restantes (PRESS_KEY, WAIT, etc.) com prioridade
            const rest = sec.actions.slice(1)
            if (!bst.actionsEmitted && rest.length > 0) {
              bst.actionsEmitted = true; macroExecStates.set(characterId, exState)
              return obj(`monitor-exec-${block.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: rest })
            }
            bst.sectionIndex++; bst.actionsEmitted = false; bst.monitorTriggered = false; continue
          }

          // Verifica se o agente reportou o template neste tick (checagem que fizemos no tick anterior)
          if (tName && templateResults[tName] === true) {
            bst.monitorTriggered = true
            macroExecStates.set(characterId, exState)
            continue blockLoop
          }

          // Throttle: só adiciona ao checkTemplates se o intervalo configurado já passou
          const now = Date.now()
          const elapsed = now - (bst.lastMonitorCheckAt ?? 0)
          if (intervalMs === 0 || elapsed >= intervalMs) {
            if (tName && !ct.find((t) => t.name === tName)) ct.push({ name: tName, region })
            if (intervalMs > 0) bst.lastMonitorCheckAt = now
          }

          // Monitoramento em background — passa para o próximo bloco ativo neste tick
          macroExecStates.set(characterId, exState)
          continue blockLoop  // sai do while E continua o for externo (não volta pro while)
        }

        // Ações normais (com timeout definido = foreground, tem prioridade)
        if (!bst.actionsEmitted && sec.actions.length > 0) {
          bst.actionsEmitted = true; macroExecStates.set(characterId, exState)
          return obj(`actions-${block.id}-${sec.id}`, "EXECUTE_ACTIONS", { actions: sec.actions })
        }
        bst.sectionIndex++; bst.actionsEmitted = false; continue
      }

      if (sec.type === "route") {
        const wps = sec.waypoints as RouteWaypoint[]

        if (bst.waypointIndex >= wps.length) {
          // Waypoints concluídos — verifica se há condição de destino para ajuste fino
          const spotCond = exitConds.find((c) => c.type === "SPOT_FINAL")
          const exactCond = exitConds.find(
            (c) => c.type === "COORDINATES_EXACT" || c.type === "COORDINATES_TOLERANCE"
          )
          // Determina coordenadas de destino: SPOT_FINAL → dfConfig, EXACT/TOLERANCE → da própria condição
          const destX = spotCond
            ? (dfConfig?.destX ?? 0)
            : exactCond ? (exactCond.x ?? 0) : 0
          const destY = spotCond
            ? (dfConfig?.destY ?? 0)
            : exactCond ? (exactCond.y ?? 0) : 0
          const hasDestCond = !!(spotCond || exactCond) && (destX !== 0 || destY !== 0)
          if (!hasDestCond) {
            bst.sectionIndex++; bst.waypointIndex = 0; continue
          }
          const dp    = bst.destPhase ?? 0

          // Fase 0: correr até X ±3
          if (dp === 0) {
            const runActs = actionsForDirection(dirsActions, "X", curX, destX)
            if (runActs.length > 0) {
              bst.navigating = { axis: "X", target: destX, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions: runActs }
              macroExecStates.set(characterId, exState)
              return obj("dest-run-x", "NAVIGATE_RUN", { actions: runActs, axis: "X", target: destX, tolerance: 3 })
            }
            bst.destPhase = 1; macroExecStates.set(characterId, exState)
            return idle()
          }

          // Fase 1: correr até Y ±3
          if (dp === 1) {
            const runActs = actionsForDirection(dirsActions, "Y", curY, destY)
            if (runActs.length > 0) {
              bst.navigating = { axis: "Y", target: destY, tolerance: 3, advance: "destPhase", lastVal: null, stuckTicks: 0, runActions: runActs }
              macroExecStates.set(characterId, exState)
              return obj("dest-run-y", "NAVIGATE_RUN", { actions: runActs, axis: "Y", target: destY, tolerance: 3 })
            }
            bst.destPhase = 2; macroExecStates.set(characterId, exState)
            return idle()
          }

          // Fase 3: macro ligado → avança seção
          if (dp === 3) {
            bst.sectionIndex++; bst.waypointIndex = 0; bst.destPhase = undefined; continue
          }

          // Fase 2: click tap até coord exata
          const atExact = curX === destX && curY === destY
          if (atExact) {
            bst.destPhase = 3; macroExecStates.set(characterId, exState)
            // Ligar macro: procura seção macro-control no bloco
            const mcSec = block.sections.find((s): s is Extract<ExecSection, { type: "macro-control" }> => s.type === "macro-control")
            if ((mcSec?.ligarMacro?.length ?? 0) > 0)
              return obj("ligar-macro", "EXECUTE_ACTIONS", { actions: mcSec!.ligarMacro })
            bst.sectionIndex++; bst.waypointIndex = 0; bst.destPhase = undefined; continue
          }

          const atDestX  = curX === destX
          const clickPos = atDestX
            ? clickForDirection(dirs, "Y", curY, destY)
            : clickForDirection(dirs, "X", curX, destX)
          macroExecStates.set(characterId, exState)
          return obj(`dest-tap-${atDestX ? "Y" : "X"}`, "GO_TO_LOCATION", { clickX: clickPos.x, clickY: clickPos.y })
        }

        const wp = wps[bst.waypointIndex]
        if (wp.type === "action") {
          bst.waypointIndex++; macroExecStates.set(characterId, exState)
          return obj(`route-action-${bst.waypointIndex}`, "EXECUTE_ACTIONS", { actions: wp.actions })
        }
        const curVal = wp.axis === "X" ? curX : curY
        const tol    = wp.hasTolerance ? wp.tolerance : 0
        if (Math.abs(curVal - wp.target) <= tol) {
          bst.waypointIndex++; macroExecStates.set(characterId, exState); return idle()
        }
        if (wp.hasTolerance) {
          const chosenDir = wp.direction || (curVal < wp.target ? "xPlus/yPlus" : "xMinus/yMinus")
          const actions = wp.direction
            ? (dirsActions[wp.direction as keyof typeof dirsActions] ?? [])
            : actionsForDirection(dirsActions, wp.axis, curVal, wp.target)
          console.log(`[macro:${macroId}] NAVIGATE_RUN wp=${bst.waypointIndex} axis=${wp.axis} cur=${curVal} target=${wp.target} tol=${wp.tolerance} dir=${wp.direction || "auto"}(→${chosenDir}) actions=${actions.length} dirGlobal=${!!dirGlobal}`)
          bst.navigating = { axis: wp.axis, target: wp.target, tolerance: wp.tolerance, advance: "waypoint", lastVal: null, stuckTicks: 0, runActions: actions }
          macroExecStates.set(characterId, exState)
          return obj(`route-run-${bst.waypointIndex}`, "NAVIGATE_RUN", { actions, axis: wp.axis, target: wp.target, tolerance: wp.tolerance })
        }
        const clickPos = clickForDirection(dirs, wp.axis, curVal, wp.target)
        macroExecStates.set(characterId, exState)
        return obj(`route-nav-${bst.waypointIndex}`, "GO_TO_LOCATION", { clickX: clickPos.x, clickY: clickPos.y })
      }

      if (sec.type === "macro-control") {
        // ligar macro: tratado externamente (via exit condition coordenada) — skip por ora
        bst.sectionIndex++; continue
      }

      bst.sectionIndex++
    }

    // Todas as seções concluídas — checa NONE
    console.log(`[macro] "${block.name}" seções concluídas, procurando NONE entre [${exitConds.map(c=>c.type).join(",")}]`)
    // SPOT_FINAL como exit condition é legado — trata igual a NONE (segue nextBlockIds normalmente)
    const noneCond = exitConds.find((c) => c.type === "NONE" || (c.type as string) === "SPOT_FINAL")
    if (noneCond) {
      const noneNextIds = resolveNextBlockIds(noneCond)
      console.log(`[macro] NONE/SPOT_FINAL found type=${noneCond.type} nextBlockIds=${JSON.stringify(noneNextIds)}`)
      const isNoneLoop = noneNextIds.length === 1 && noneNextIds[0] === LOOP_SENTINEL
      if (isNoneLoop) {
        exState.activeBlocks.set(blockId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
        console.log(`[macro:${macroId}] ↺ loop "${block.name}"`)
      } else {
        if (noneCond.clearOthers) {
          console.log(`[macro:${macroId}] clearOthers: limpando ${exState.activeBlocks.size - 1} bloco(s) ativo(s)`)
          exState.activeBlocks.clear()
        } else {
          exState.activeBlocks.delete(blockId)
        }
        for (const nextId of noneNextIds) {
          const next = macro.execBlocks.find((b) => b.id === nextId)
          if (next && !exState.activeBlocks.has(nextId)) {
            exState.activeBlocks.set(nextId, { sectionIndex: 0, waypointIndex: 0, actionsEmitted: false })
            console.log(`[macro:${macroId}] → "${next.name}"`)
          }
        }
      }
      macroExecStates.set(characterId, exState)
      return idle()
    }

    // Sem condição de saída → reinicia seções (loop) e passa para o próximo bloco ativo
    console.log(`[macro] "${block.name}" SEM condição NONE — reiniciando bloco`)
    bst.sectionIndex = 0; bst.waypointIndex = 0; bst.actionsEmitted = false
    exState.startupDone = true
    macroExecStates.set(characterId, exState)
    continue  // não bloqueia — próximo bloco processa neste mesmo tick
  }

  macroExecStates.set(characterId, exState)
  return idle()
}

// POST /agent/error
app.post("/error", async (c) => {
  const { character } = c.get("auth")
  const { error } = await c.req.json<{ error: string }>()
  console.error(`[agent:error] character=${character.nickname} error=${error}`)
  return c.json({ ok: true })
})

export default app
