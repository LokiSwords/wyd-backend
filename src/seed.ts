import "dotenv/config"
import { db } from "./db"
import { licenses, characters } from "./db/schema"

async function seed(): Promise<void> {
  console.log("Seeding banco de dados...")

  const [license] = await db
    .insert(licenses)
    .values({
      token:         "dev-token-123",
      maxCharacters: 3,
      active:        true,
    })
    .onConflictDoNothing()
    .returning()

  if (!license) {
    console.log("Licença dev-token-123 já existe, pulando.")
    process.exit(0)
  }

  await db.insert(characters).values({
    licenseId: license.id,
    nickname:  "TestChar",
    active:    true,
  })

  console.log("Seed concluído.")
  console.log("  Token:      dev-token-123")
  console.log("  Personagem: TestChar")
  process.exit(0)
}

seed().catch((err) => {
  console.error(err)
  process.exit(1)
})
