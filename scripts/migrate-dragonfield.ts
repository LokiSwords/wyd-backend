/**
 * Migração one-shot: converte o macro "Dragon Field" do formato antigo
 * (execBlocks/ExitCondition/ParallelBlock) pro novo formato flat (flow/FlowItem/ParallelFlow).
 *
 * Uso:
 *   npx tsx scripts/migrate-dragonfield.ts           # dry-run, só imprime o resultado
 *   npx tsx scripts/migrate-dragonfield.ts --apply   # grava no banco
 */
import { randomUUID } from "crypto"
import { eq } from "drizzle-orm"
import { db } from "../src/db"
import { macros } from "../src/db/schema"

// ── Tipos do formato ANTIGO (só os campos que usamos aqui) ─────────────────────

interface OldAction {
  type: string
  x?: number | string; y?: number | string
  dx?: number; dy?: number
  key?: string; ms?: number
  templateName?: string; templateNames?: string[]
  region?: { x: number; y: number; w: number; h: number }
  timeoutMs?: number
  moveAfterX?: number; moveAfterY?: number
  conditionType?: string
  tolerance?: number | string
  nextBlockId?: string
  skipCount?: number
  npcName?: string
  count?: number
}

interface OldWaypoint {
  type?: string
  axis?: string; target?: number | string
  op?: string
  targetX?: number; targetY?: number
  preciseEnd?: boolean
  actions?: OldAction[]
  // campos legados ignorados: direction, zone, hasTolerance
}

interface OldExitCondition {
  id: string
  type: string
  x?: number | string; y?: number | string; tolerance?: number
  templateName?: string
  region?: { x: number; y: number; w: number; h: number }
  earlyExit?: boolean
  nextBlockIds: string[]
  clearOthers?: boolean
  splitByCharacterType?: boolean
  nextBlockIdsFisico?: string[]; nextBlockIdsMago?: string[]
  branchOnResult?: boolean
  nextBlockIdsTrue?: string[]; nextBlockIdsFalse?: string[]
  nextBlockIdsTrueFisico?: string[]; nextBlockIdsTrueMago?: string[]
  nextBlockIdsFalseFisico?: string[]; nextBlockIdsFalseMago?: string[]
}

type OldSection =
  | { id: string; type: "startup"; actions: OldAction[] }
  | { id: string; type: "route"; waypoints: OldWaypoint[] }
  | { id: string; type: "actions"; actions: OldAction[] }
  | { id: string; type: "macro-control"; ligarMacro: OldAction[]; desligarMacro: OldAction[] }

interface OldExecBlock {
  id: string
  name: string
  characterType?: "FISICO" | "MAGO" | null
  sections: OldSection[]
  exitConditions: OldExitCondition[]
}

interface OldParallelBlock {
  id: string
  name: string
  characterType?: "FISICO" | "MAGO" | null
  trigger: OldExitCondition
  sections: OldSection[]
  onComplete?: { clearMainFlow?: boolean; startBlockId?: string }
  triggerAfterBlockId?: string
}

interface OldCustomMacro {
  id: string
  name: string
  macroCategory?: string
  execBlocks: OldExecBlock[]
  parallelBlocks?: OldParallelBlock[]
}

// ── Tipos do formato NOVO ────────────────────────────────────────────────────

interface NewConditionSpec {
  type: string
  x?: number | string; y?: number | string; tolerance?: number
  templateName?: string
  region?: { x: number; y: number; w: number; h: number }
  characterType?: "FISICO" | "MAGO"
}

interface NewFlowItem {
  id: string
  label?: string
  itemType: "action" | "navigate" | "goto"
  action?: OldAction
  axis?: string; target?: number | string; op?: string
  targetX?: number; targetY?: number; preciseEnd?: boolean
  condition?: NewConditionSpec
  ifTrueLabel?: string
  ifFalseLabel?: string
}

interface NewParallelFlow {
  id: string
  name: string
  characterType?: "FISICO" | "MAGO" | null
  trigger: NewConditionSpec
  triggerAfterLabel?: string
  flow: NewFlowItem[]
  onComplete?: { gotoLabel?: string }
}

interface NewCustomMacro {
  id: string
  name: string
  macroCategory?: string
  flow: NewFlowItem[]
  parallelBlocks: NewParallelFlow[]
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const END_LABEL = "__end__"

function sanitizeLabel(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "block"
}

function blockLabel(block: { id: string; name: string }): string {
  return `${sanitizeLabel(block.name)}_${block.id.slice(0, 8)}`
}

function mkItem(partial: Partial<NewFlowItem> & Pick<NewFlowItem, "itemType">): NewFlowItem {
  return { id: randomUUID(), ...partial }
}

function actionFields(a: OldAction): OldAction {
  // remove campos de controle-de-fluxo que não existem mais em DirectionAction
  const { conditionType, tolerance, nextBlockId, skipCount, ...rest } = a
  return rest
}

function condFromAction(a: OldAction): NewConditionSpec {
  return {
    type: a.conditionType ?? "TEMPLATE_FOUND",
    x: a.x, y: a.y, tolerance: typeof a.tolerance === "number" ? a.tolerance : undefined,
    templateName: a.templateName, region: a.region,
  }
}

function condFromOld(c: OldExitCondition): NewConditionSpec {
  return { type: c.type, x: c.x, y: c.y, tolerance: c.tolerance, templateName: c.templateName, region: c.region }
}

/** Traduz um array plano de OldAction (startup/actions/macro-control, ou o `.actions` de um ActionRouteStep). */
function translateActions(actions: OldAction[], log: string[]): NewFlowItem[] {
  // 1a passada: gera os items, registrando placeholders de SKIP_IF com o índice-origem
  const items: NewFlowItem[] = []
  const skipPlaceholders: { itemIdx: number; skipCount: number }[] = []

  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]
    if (a.type === "SKIP_IF") {
      const goto = mkItem({ itemType: "goto", condition: condFromAction(a) })
      skipPlaceholders.push({ itemIdx: items.length, skipCount: a.skipCount ?? 1 })
      items.push(goto)
      continue
    }
    if (a.type === "INTERRUPT_IF") {
      if (!a.nextBlockId) {
        // Motor antigo ignorava INTERRUPT_IF sem nextBlockId (nunca disparava) — replica fielmente: não emite nada
        log.push(`  [info] INTERRUPT_IF sem nextBlockId ignorado (replicando comportamento antigo, era no-op): templateName=${a.templateName}`)
        continue
      }
      items.push(mkItem({ itemType: "goto", condition: condFromAction(a), ifTrueLabel: `__UNRESOLVED__${a.nextBlockId}` }))
      continue
    }
    items.push(mkItem({ itemType: "action", action: actionFields(a) }))
  }

  // 2a passada: resolve os SKIP_IF — alvo = itemIdx + 1 + skipCount (clamped), labelando o destino
  for (const ph of skipPlaceholders) {
    const targetIdx = Math.min(ph.itemIdx + 1 + ph.skipCount, items.length)
    if (targetIdx >= items.length) {
      // skip vai até o fim deste array — usa um label sintético no PRÓPRIO goto apontando pro fim;
      // como não há item de destino aqui, o caller deve concatenar um marcador. Resolvido pelo caller via label "afterArray".
      items[ph.itemIdx].ifTrueLabel = `__AFTER_ARRAY__`
    } else {
      if (!items[targetIdx].label) items[targetIdx].label = `skip_${randomUUID().slice(0, 8)}`
      items[ph.itemIdx].ifTrueLabel = items[targetIdx].label
    }
  }

  return items
}

/** Resolve os placeholders __AFTER_ARRAY__ pro label do PRÓXIMO item depois deste array (ou __end__ se não houver). */
function resolveAfterArray(items: NewFlowItem[], afterLabel: string): void {
  for (const it of items) {
    if (it.ifTrueLabel === "__AFTER_ARRAY__") it.ifTrueLabel = afterLabel
  }
}

/** Traduz a seção "route" (array de waypoints, que mistura navigate-steps e action-steps). */
function translateRoute(waypoints: OldWaypoint[], log: string[]): NewFlowItem[] {
  // Para cada waypoint original, gera 1+ FlowItems e registra o índice do PRIMEIRO item gerado.
  const firstIdxOf: number[] = []
  const allItems: NewFlowItem[] = []
  const skipPlaceholders: { itemIdx: number; originalIdx: number; skipCount: number }[] = []

  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i]
    firstIdxOf[i] = allItems.length

    if (wp.type === "action") {
      const acts = wp.actions ?? []
      // Caso especial: ação única SKIP_IF cujo skipCount conta WAYPOINTS (não ações)
      if (acts.length === 1 && acts[0].type === "SKIP_IF") {
        const goto = mkItem({ itemType: "goto", condition: condFromAction(acts[0]) })
        skipPlaceholders.push({ itemIdx: allItems.length, originalIdx: i, skipCount: acts[0].skipCount ?? 1 })
        allItems.push(goto)
        continue
      }
      // Caso geral: ações reais dentro de um waypoint-de-ação — traduz normalmente (SKIP_IF aqui, se houver, é raro; tratado à parte)
      for (const a of acts) {
        if (a.type === "SKIP_IF") {
          log.push(`  [aviso] SKIP_IF misturado com ações reais num mesmo waypoint-ação — pode precisar de revisão manual`)
        }
        allItems.push(mkItem({ itemType: "action", action: actionFields(a) }))
      }
      continue
    }

    // Waypoint de navegação normal
    allItems.push(mkItem({
      itemType: "navigate",
      axis: wp.axis, target: wp.target, op: wp.op,
      targetX: wp.targetX, targetY: wp.targetY, preciseEnd: wp.preciseEnd,
    }))
  }

  // Resolve os SKIP_IF medidos em waypoints originais
  for (const ph of skipPlaceholders) {
    const targetOriginalIdx = ph.originalIdx + 1 + ph.skipCount
    const targetItemIdx = targetOriginalIdx >= waypoints.length
      ? allItems.length // fim do array
      : firstIdxOf[targetOriginalIdx]

    if (targetItemIdx >= allItems.length) {
      allItems[ph.itemIdx].ifTrueLabel = "__AFTER_ARRAY__"
    } else {
      if (!allItems[targetItemIdx].label) allItems[targetItemIdx].label = `skip_${randomUUID().slice(0, 8)}`
      allItems[ph.itemIdx].ifTrueLabel = allItems[targetItemIdx].label
    }
  }

  return allItems
}

/** Resolve os destinos (nextBlockIds) de uma branch, retornando um label ou END_LABEL se vazio. */
function resolveTarget(ids: string[] | undefined, blockById: Map<string, OldExecBlock>): string {
  const id = ids?.[0]
  if (!id) return END_LABEL
  const block = blockById.get(id)
  return block ? blockLabel(block) : END_LABEL
}

/** Gera a cadeia de goto(s) que representa as exitConditions de um bloco. */
function translateExitConditions(
  block: OldExecBlock,
  blockById: Map<string, OldExecBlock>,
  ownStartLabel: string,
  log: string[],
): NewFlowItem[] {
  const conds = block.exitConditions ?? []
  const items: NewFlowItem[] = []

  for (let i = 0; i < conds.length; i++) {
    const cond = conds[i]
    const isLast = i === conds.length - 1
    const fallback = isLast ? ownStartLabel : `__chain_${i}_${block.id.slice(0, 8)}`

    // Marca o PRIMEIRO item gerado por esta condição com o label que a condição anterior usa como fallback
    const startIdx = items.length
    const attachChainLabel = () => {
      if (i > 0 && items[startIdx]) {
        const prevLabel = `__chain_${i - 1}_${block.id.slice(0, 8)}`
        if (!items[startIdx].label) items[startIdx].label = prevLabel
      }
    }

    if (cond.type === "NONE") {
      if (cond.splitByCharacterType) {
        const fisico = resolveTarget(cond.nextBlockIdsFisico, blockById)
        const mago   = resolveTarget(cond.nextBlockIdsMago, blockById)
        if (fisico === mago) {
          items.push(mkItem({ itemType: "goto", ifTrueLabel: fisico }))
        } else {
          items.push(mkItem({ itemType: "goto", condition: { type: "CHARACTER_IS", characterType: "FISICO" }, ifTrueLabel: fisico, ifFalseLabel: mago }))
        }
      } else {
        const target = resolveTarget(cond.nextBlockIds, blockById)
        items.push(mkItem({ itemType: "goto", ifTrueLabel: target }))
      }
      attachChainLabel()
      continue
    }

    if (cond.branchOnResult) {
      if (cond.splitByCharacterType) {
        const trueLabel  = `__bt_${i}_${block.id.slice(0, 8)}`
        const falseLabel = `__bf_${i}_${block.id.slice(0, 8)}`
        items.push(mkItem({ itemType: "goto", condition: condFromOld(cond), ifTrueLabel: trueLabel, ifFalseLabel: falseLabel }))

        const trueFisico = resolveTarget(cond.nextBlockIdsTrueFisico, blockById)
        const trueMago   = resolveTarget(cond.nextBlockIdsTrueMago, blockById)
        if (trueFisico === trueMago) {
          items.push(mkItem({ itemType: "goto", label: trueLabel, ifTrueLabel: trueFisico }))
        } else {
          items.push(mkItem({ itemType: "goto", label: trueLabel, condition: { type: "CHARACTER_IS", characterType: "FISICO" }, ifTrueLabel: trueFisico, ifFalseLabel: trueMago }))
        }

        const falseFisico = resolveTarget(cond.nextBlockIdsFalseFisico, blockById)
        const falseMago   = resolveTarget(cond.nextBlockIdsFalseMago, blockById)
        if (falseFisico === falseMago) {
          items.push(mkItem({ itemType: "goto", label: falseLabel, ifTrueLabel: falseFisico }))
        } else {
          items.push(mkItem({ itemType: "goto", label: falseLabel, condition: { type: "CHARACTER_IS", characterType: "FISICO" }, ifTrueLabel: falseFisico, ifFalseLabel: falseMago }))
        }
      } else {
        const trueTarget  = resolveTarget(cond.nextBlockIdsTrue, blockById)
        const falseTarget = resolveTarget(cond.nextBlockIdsFalse, blockById)
        items.push(mkItem({ itemType: "goto", condition: condFromOld(cond), ifTrueLabel: trueTarget, ifFalseLabel: falseTarget }))
      }
      attachChainLabel()
      continue
    }

    // Não branchOnResult: triggered = result; se false, cai pro fallback (próxima condição OU restart do bloco)
    if (cond.splitByCharacterType) {
      const charSplitLabel = `__cs_${i}_${block.id.slice(0, 8)}`
      items.push(mkItem({ itemType: "goto", condition: condFromOld(cond), ifTrueLabel: charSplitLabel, ifFalseLabel: fallback }))
      const fisico = resolveTarget(cond.nextBlockIdsFisico, blockById)
      const mago   = resolveTarget(cond.nextBlockIdsMago, blockById)
      if (fisico === mago) {
        items.push(mkItem({ itemType: "goto", label: charSplitLabel, ifTrueLabel: fisico }))
      } else {
        items.push(mkItem({ itemType: "goto", label: charSplitLabel, condition: { type: "CHARACTER_IS", characterType: "FISICO" }, ifTrueLabel: fisico, ifFalseLabel: mago }))
      }
    } else {
      const target = resolveTarget(cond.nextBlockIds, blockById)
      items.push(mkItem({ itemType: "goto", condition: condFromOld(cond), ifTrueLabel: target, ifFalseLabel: fallback }))
    }
    attachChainLabel()
  }

  return items
}

// ── Migração principal ───────────────────────────────────────────────────────

function migrate(old: OldCustomMacro): { macro: NewCustomMacro; log: string[] } {
  const log: string[] = []
  const blockById = new Map(old.execBlocks.map((b) => [b.id, b]))
  const flow: NewFlowItem[] = []

  for (const block of old.execBlocks) {
    const startLabel = blockLabel(block)

    // Traduz cada seção como uma "região" independente de FlowItems
    const chunks: NewFlowItem[][] = []
    for (const sec of block.sections ?? []) {
      if (sec.type === "startup" || sec.type === "actions") {
        chunks.push(translateActions(sec.actions, log))
      } else if (sec.type === "route") {
        chunks.push(translateRoute(sec.waypoints, log))
      } else if (sec.type === "macro-control") {
        log.push(`[${block.name}] seção macro-control encontrada — traduzindo ligarMacro como ações diretas (sem gate de chegada automático)`)
        chunks.push(translateActions(sec.ligarMacro ?? [], log))
      }
    }

    const exitItems = translateExitConditions(block, blockById, startLabel, log)
    const regions = [...chunks, exitItems]

    // Resolve "__AFTER_ARRAY__" de cada região pro label do primeiro item da PRÓXIMA região
    for (let r = 0; r < regions.length - 1; r++) {
      const region = regions[r]
      const nextRegion = regions[r + 1]
      if (nextRegion.length === 0) continue
      if (!nextRegion[0].label) nextRegion[0].label = `region_${randomUUID().slice(0, 8)}`
      resolveAfterArray(region, nextRegion[0].label!)
    }
    // Qualquer __AFTER_ARRAY__ que sobrou (região sem próxima, ex: chunk vazio seguido de exitItems vazio) vai pro fim
    for (const region of regions) resolveAfterArray(region, END_LABEL)

    const blockItems = regions.flat()
    if (blockItems.length === 0) blockItems.push(mkItem({ itemType: "goto" }))
    if (!blockItems[0].label) {
      blockItems[0].label = startLabel
    } else if (blockItems[0].label !== startLabel) {
      blockItems.unshift(mkItem({ itemType: "goto", label: startLabel }))
    }

    flow.push(...blockItems)
  }

  // Marcador terminal
  flow.push(mkItem({ itemType: "goto", label: END_LABEL }))

  // Resolve placeholders de INTERRUPT_IF sem contexto de bloco (não esperado no macro real, mas por robustez)
  for (const it of flow) {
    if (typeof it.ifTrueLabel === "string" && it.ifTrueLabel.startsWith("__UNRESOLVED__")) {
      const targetId = it.ifTrueLabel.replace("__UNRESOLVED__", "")
      const block = blockById.get(targetId)
      it.ifTrueLabel = block ? blockLabel(block) : END_LABEL
    }
  }

  // ── Parallel blocks ──────────────────────────────────────────────────────────
  const parallelBlocks: NewParallelFlow[] = (old.parallelBlocks ?? []).map((pb) => {
    const items: NewFlowItem[] = []
    for (const sec of pb.sections ?? []) {
      if (sec.type === "actions") items.push(...translateActions(sec.actions, log))
    }
    const triggerAfterLabel = pb.triggerAfterBlockId
      ? blockLabel(blockById.get(pb.triggerAfterBlockId) ?? { id: pb.triggerAfterBlockId, name: pb.triggerAfterBlockId })
      : undefined
    const gotoLabel = pb.onComplete?.startBlockId
      ? blockLabel(blockById.get(pb.onComplete.startBlockId) ?? { id: pb.onComplete.startBlockId, name: pb.onComplete.startBlockId })
      : undefined
    if (pb.onComplete?.clearMainFlow === false) {
      log.push(`[paralelo ${pb.name}] onComplete.clearMainFlow=false não tem equivalente direto (no novo modelo só existe 1 ponteiro) — ignorado, gotoLabel ainda se aplica se definido`)
    }
    return {
      id: pb.id,
      name: pb.name,
      characterType: pb.characterType ?? null,
      trigger: condFromOld(pb.trigger),
      triggerAfterLabel,
      flow: items,
      onComplete: gotoLabel ? { gotoLabel } : undefined,
    }
  })

  return {
    macro: {
      id: old.id,
      name: old.name,
      macroCategory: old.macroCategory,
      flow,
      parallelBlocks,
    },
    log,
  }
}

// ── Execução ─────────────────────────────────────────────────────────────────

async function main() {
  const apply = process.argv.includes("--apply")

  const rows = await db.query.macros.findMany()
  const row = rows.find((r) => (r.config as OldCustomMacro).macroCategory === "DRAGON_FIELD")
  if (!row) { console.error("Macro Dragon Field não encontrado."); process.exit(1) }

  const old = row.config as OldCustomMacro
  const { macro, log } = migrate(old)

  console.log("=== LOG DA MIGRAÇÃO ===")
  for (const l of log) console.log(l)

  console.log("\n=== RESUMO ===")
  console.log(`flow: ${macro.flow.length} items`)
  console.log(`parallelBlocks: ${macro.parallelBlocks.length}`)

  console.log("\n=== FLOW (resumido) ===")
  macro.flow.forEach((it, i) => {
    const lbl = it.label ? `[${it.label}] ` : ""
    if (it.itemType === "goto") {
      console.log(`${i}: ${lbl}GOTO ${it.condition ? JSON.stringify(it.condition) : "(incondicional)"} -> T:${it.ifTrueLabel ?? "(adiante)"} F:${it.ifFalseLabel ?? "(adiante)"}`)
    } else if (it.itemType === "navigate") {
      console.log(`${i}: ${lbl}NAVIGATE axis=${it.axis} target=${it.target} targetXY=(${it.targetX},${it.targetY}) op=${it.op}`)
    } else {
      console.log(`${i}: ${lbl}ACTION ${it.action?.type}`)
    }
  })

  console.log("\n=== PARALLEL BLOCKS ===")
  for (const pf of macro.parallelBlocks) {
    console.log(`- ${pf.name} (trigger=${pf.trigger.type}, triggerAfterLabel=${pf.triggerAfterLabel ?? "(full-time)"}, onComplete.gotoLabel=${pf.onComplete?.gotoLabel ?? "(nenhum)"}) — ${pf.flow.length} ações`)
  }

  // Valida: todo ifTrueLabel/ifFalseLabel referenciado existe como label em algum item (flow OU __end__)
  const allLabels = new Set(macro.flow.filter((i) => i.label).map((i) => i.label))
  let missing = 0
  for (const it of macro.flow) {
    for (const lbl of [it.ifTrueLabel, it.ifFalseLabel]) {
      if (lbl && !allLabels.has(lbl)) { console.error(`[ERRO] label não encontrado: "${lbl}" (referenciado pelo item ${it.id})`); missing++ }
    }
  }
  for (const pf of macro.parallelBlocks) {
    if (pf.triggerAfterLabel && !allLabels.has(pf.triggerAfterLabel)) { console.error(`[ERRO] triggerAfterLabel não encontrado: "${pf.triggerAfterLabel}" (paralelo ${pf.name})`); missing++ }
    if (pf.onComplete?.gotoLabel && !allLabels.has(pf.onComplete.gotoLabel)) { console.error(`[ERRO] onComplete.gotoLabel não encontrado: "${pf.onComplete.gotoLabel}" (paralelo ${pf.name})`); missing++ }
  }

  if (missing > 0) {
    console.error(`\n${missing} referência(s) de label não resolvida(s). NÃO aplicando.`)
    process.exit(1)
  }

  console.log("\nTodas as referências de label foram resolvidas com sucesso.")

  if (apply) {
    await db.update(macros).set({ config: macro as object, updatedAt: new Date() }).where(eq(macros.id, row.id))
    console.log(`\nMacro atualizado no banco (id=${row.id}).`)
  } else {
    console.log("\n(dry-run — rode com --apply para gravar no banco)")
  }
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
