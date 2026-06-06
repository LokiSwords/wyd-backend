/**
 * Script: cria macro Dragon Field em Automações com blocos e condições de saída
 * Uso: npx tsx create-dragon-field-macro.ts
 */
import "dotenv/config"
import { drizzle }   from "drizzle-orm/postgres-js"
import { eq, and }   from "drizzle-orm"
import postgres      from "postgres"
import * as schema   from "./src/db/schema"
import { randomUUID } from "crypto"

const client = postgres(process.env.DATABASE_URL!)
const db     = drizzle(client, { schema })

async function main(): Promise<void> {
  // ── 1. Busca o primeiro personagem ativo ────────────────────────────────────
  const chars = await db.select().from(schema.characters).where(eq(schema.characters.active, true)).limit(1)
  if (!chars[0]) { console.error("Nenhum personagem encontrado."); process.exit(1) }
  const char = chars[0]
  console.log(`Personagem: ${char.nickname} (${char.id})`)

  // ── 2. Busca configs do Dragon Field ────────────────────────────────────────
  const configs = await db.select().from(schema.macroConfigs)
    .where(eq(schema.macroConfigs.characterId, char.id))

  const routeRow  = configs.find((r) => r.macroType === "DRAGON_FIELD_ROUTE")
  const configRow = configs.find((r) => r.macroType === "DRAGON_FIELD")

  if (!routeRow) { console.error("Dragon Field Route não encontrado — configure na aba Admin primeiro."); process.exit(1) }
  if (!configRow) { console.error("Dragon Field Config não encontrado — configure destino na aba Dragon Field primeiro."); process.exit(1) }

  const route  = routeRow.config  as any
  const cfg    = configRow.config as any

  console.log(`Destino: (${cfg.destX}, ${cfg.destY})`)
  console.log(`Waypoints: ${route.waypoints?.length ?? 0}`)
  console.log(`Startup actions: ${route.startupActions?.length ?? 0}`)
  console.log(`Ligar macro: ${route.ligarMacro?.length ?? 0}`)
  console.log(`Desligar macro: ${route.desligarMacro?.length ?? 0}`)

  // ── 3. Monta bloco direcional global ────────────────────────────────────────
  const dirCfg = route.directionalClicks ?? {}
  const dirAct = route.directionalActions ?? {}
  const globalBlock = {
    id:     randomUUID(),
    type:   "directional",
    config: {
      xPlus:  { clickPoint: dirCfg.xPlus  ?? { x: 0, y: 0 }, actions: dirAct.xPlus  ?? [] },
      xMinus: { clickPoint: dirCfg.xMinus ?? { x: 0, y: 0 }, actions: dirAct.xMinus ?? [] },
      yPlus:  { clickPoint: dirCfg.yPlus  ?? { x: 0, y: 0 }, actions: dirAct.yPlus  ?? [] },
      yMinus: { clickPoint: dirCfg.yMinus ?? { x: 0, y: 0 }, actions: dirAct.yMinus ?? [] },
    },
  }

  // ── 4. Gera IDs dos blocos de execução ──────────────────────────────────────
  const idInit  = randomUUID()
  const idRota  = randomUUID()
  const idLigar = randomUUID()
  const idParallelDeath = randomUUID()

  // ── 5. Monta blocos de execução ─────────────────────────────────────────────

  // Bloco 1: Inicialização (startup actions) — roda uma vez → vai para Rota
  const blocoInit = {
    id:   idInit,
    name: "Inicialização",
    sections: route.startupActions?.length
      ? [{ id: randomUUID(), type: "startup", actions: route.startupActions }]
      : [],
    exitConditions: [
      {
        id:           randomUUID(),
        type:         "NONE",
        nextBlockIds: [idRota],
      },
    ],
  }

  // Bloco 2: Rota (waypoints até o spot) → ao chegar no destino exato, vai para Ligar Macro
  const blocoRota = {
    id:   idRota,
    name: "Rota",
    sections: [
      { id: randomUUID(), type: "route", waypoints: route.waypoints ?? [] },
    ],
    exitConditions: [
      {
        id:           randomUUID(),
        type:         "COORDINATES_EXACT",
        x:            cfg.destX,
        y:            cfg.destY,
        nextBlockIds: [idLigar],
      },
    ],
  }

  // Bloco 3: Ligar Macro (ações de ligar) — roda uma vez → para (macro de farm ativo)
  const blocoLigar = {
    id:   idLigar,
    name: "Ligar Macro",
    sections: route.ligarMacro?.length
      ? [{ id: randomUUID(), type: "actions", actions: route.ligarMacro }]
      : [],
    exitConditions: [
      {
        id:           randomUUID(),
        type:         "NONE",
        nextBlockIds: [],  // para após ligar — parallel block cuida da morte
      },
    ],
  }

  // Parallel block: detecta morte a cada tick → desliga macro → reinicia Rota
  const parallelDeath = {
    id:   idParallelDeath,
    name: "Morte → Reiniciar Rota",
    trigger: { id: randomUUID(), type: "TEMPLATE_FOUND", nextBlockIds: [] },
    sections: route.desligarMacro?.length
      ? [{ id: randomUUID(), type: "actions", actions: route.desligarMacro }]
      : [],
    onComplete: { clearMainFlow: true, startBlockId: idRota },
  }

  // ── 6. Macro completo ────────────────────────────────────────────────────────
  const macroId = randomUUID()
  const macro = {
    id:             macroId,
    name:           "Dragon Field",
    globalBlocks:   [globalBlock],
    execBlocks:     [blocoInit, blocoRota, blocoLigar],
    parallelBlocks: [parallelDeath],
  }

  // ── 7. Salva no banco ────────────────────────────────────────────────────────
  await db.insert(schema.macroConfigs).values({
    characterId: char.id,
    macroType:   `CUSTOM:${macroId}`,
    config:      macro as object,
  })

  console.log(`\n✓ Macro "Dragon Field" criado com ID: ${macroId}`)
  console.log("  Blocos:")
  console.log(`  1. Inicialização (startup) → Rota`)
  console.log(`  2. Rota (waypoints) → Ligar Macro [ao chegar em (${cfg.destX}, ${cfg.destY})]`)
  console.log(`  3. Ligar Macro → para (macro de farm ativo)`)
  console.log(`  ↯ Parallel: "Morte → Reiniciar Rota" (TEMPLATE_FOUND → desligar → Rota)`)
  console.log("\n  Abra Automações > Macros para ver o macro criado.")

  await client.end()
}

main().catch((e) => { console.error(e); process.exit(1) })
