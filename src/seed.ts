import "dotenv/config"
import bcrypt from "bcrypt"
import { db }  from "./db"
import { licenses } from "./db/schema"

const DEV_TOKEN    = "dev-token-123"
const DEV_PASSWORD = "dev123"

async function seed(): Promise<void> {
  console.log("Seeding banco de dados...")

  const passwordHash = await bcrypt.hash(DEV_PASSWORD, 10)

  await db
    .insert(licenses)
    .values({
      token:        DEV_TOKEN,
      maxInstances: 3,
      isSysAdmin:   true,
      active:       true,
      passwordHash,
    })
    .onConflictDoUpdate({ target: licenses.token, set: { passwordHash, active: true } })

  console.log("Seed concluído.")
  console.log("  Token: dev-token-123 / Senha: dev123")
  process.exit(0)
}

seed().catch((err) => {
  console.error(err)
  process.exit(1)
})
