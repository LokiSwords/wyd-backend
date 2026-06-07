import "dotenv/config"
import crypto from "crypto"
import bcrypt from "bcrypt"
import { db } from "./db"
import { licenses } from "./db/schema"
import { eq } from "drizzle-orm"

async function seedProd(): Promise<void> {
  const existing = await db
    .select({ id: licenses.id, token: licenses.token })
    .from(licenses)
    .where(eq(licenses.isSysAdmin, true))
    .limit(1)

  if (existing.length > 0) {
    console.log("\n⚠  Já existe uma licença sysadmin (token: " + existing[0].token + ").")
    console.log("   Execute db:seed:prod somente uma vez por ambiente.\n")
    process.exit(0)
  }

  const token    = crypto.randomBytes(24).toString("hex")        // 48 chars hex
  const password = crypto.randomBytes(16).toString("base64url")   // ~22 chars

  const passwordHash = await bcrypt.hash(password, 12)

  await db.insert(licenses).values({
    token,
    maxInstances: 99,
    isSysAdmin:   true,
    active:       true,
    passwordHash,
  })

  const sep = "=".repeat(62)
  console.log("\n" + sep)
  console.log("  LOKI SWORDS — CREDENCIAIS DO AGENTE SYSADMIN")
  console.log(sep)
  console.log("  TOKEN : " + token)
  console.log("  SENHA : " + password)
  console.log(sep)
  console.log("  ⚠  Salve agora — não será exibido novamente!")
  console.log("  Configure no arquivo wyd-agent/.env:")
  console.log("  LICENSE_TOKEN=" + token)
  console.log(sep + "\n")

  process.exit(0)
}

seedProd().catch((err) => {
  console.error(err)
  process.exit(1)
})
