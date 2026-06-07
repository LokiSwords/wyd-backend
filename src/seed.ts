import "dotenv/config"
import { randomUUID } from "crypto"
import bcrypt from "bcrypt"
import { db } from "./db"
import { licenses, characters, macroConfigs } from "./db/schema"
import { DRAGON_FIELD_CONFIG, DRAGON_FIELD_ROUTE_CONFIG } from "./seed-data"

const DEV_PASSWORD = "dev123"

async function seed(): Promise<void> {
  console.log("Seeding banco de dados...")

  const passwordHash = await bcrypt.hash(DEV_PASSWORD, 10)

  const [license] = await db
    .insert(licenses)
    .values({
      token:        "dev-token-123",
      maxInstances: 3,
      isSysAdmin:   true,
      active:       true,
      passwordHash,
    })
    .onConflictDoUpdate({ target: licenses.token, set: { passwordHash, active: true } })
    .returning()

  if (!license) {
    console.log("Licença dev-token-123 já existe, pulando.")
    process.exit(0)
  }

  const [character] = await db.insert(characters).values({
    licenseId: license.id,
    nickname:  "TestChar",
    active:    true,
  }).returning()

  await db.insert(macroConfigs).values([
    { characterId: character.id, macroType: "DRAGON_FIELD",       config: DRAGON_FIELD_CONFIG },
    { characterId: character.id, macroType: "DRAGON_FIELD_ROUTE", config: DRAGON_FIELD_ROUTE_CONFIG },
  ])

  // Cria macro CUSTOM do Dragon Field para aparecer na listagem de Automações
  const route = DRAGON_FIELD_ROUTE_CONFIG
  const cfg   = DRAGON_FIELD_CONFIG
  const dir   = route.directionalClicks
  const dirAct = route.directionalActions

  const idInit  = randomUUID()
  const idRota  = randomUUID()
  const idLigar = randomUUID()
  const macroId = randomUUID()

  const dragonFieldMacro = {
    id:   macroId,
    name: "Dragon Field",
    macroCategory: "DRAGON_FIELD",
    globalBlocks: [{
      id:     randomUUID(),
      type:   "directional",
      config: {
        xPlus:  { clickPoint: dir.xPlus,  actions: dirAct.xPlus  },
        xMinus: { clickPoint: dir.xMinus, actions: dirAct.xMinus },
        yPlus:  { clickPoint: dir.yPlus,  actions: dirAct.yPlus  },
        yMinus: { clickPoint: dir.yMinus, actions: dirAct.yMinus },
      },
    }],
    execBlocks: [
      {
        id:   idInit,
        name: "Inicialização",
        sections: [],
        exitConditions: [{ id: randomUUID(), type: "NONE", nextBlockIds: [idRota] }],
      },
      {
        id:   idRota,
        name: "Rota",
        sections: [{ id: randomUUID(), type: "route", waypoints: route.waypoints }],
        exitConditions: [{ id: randomUUID(), type: "SPOT_FINAL", nextBlockIds: [idLigar] }],
      },
      {
        id:   idLigar,
        name: "Ligar Macro",
        sections: [{ id: randomUUID(), type: "actions", actions: route.ligarMacro }],
        exitConditions: [{ id: randomUUID(), type: "NONE", nextBlockIds: [] }],
      },
    ],
    parallelBlocks: [{
      id:      randomUUID(),
      name:    "Morte → Reiniciar Rota",
      trigger: { id: randomUUID(), type: "ON_DEATH", nextBlockIds: [] },
      sections: [{ id: randomUUID(), type: "actions", actions: route.desligarMacro }],
      onComplete: { clearMainFlow: true, startBlockId: idRota },
    }],
  }

  await db.insert(macroConfigs).values({
    characterId: character.id,
    macroType:   `CUSTOM:${macroId}`,
    config:      dragonFieldMacro as object,
  })

  console.log("Seed concluído.")
  console.log("  Token:      dev-token-123")
  console.log("  Personagem: TestChar")
  console.log("  Macros:     DRAGON_FIELD + DRAGON_FIELD_ROUTE + CUSTOM Dragon Field")
  process.exit(0)
}

seed().catch((err) => {
  console.error(err)
  process.exit(1)
})
