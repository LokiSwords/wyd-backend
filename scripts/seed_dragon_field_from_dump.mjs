import "dotenv/config"
import postgres from "postgres"
import { readFileSync } from "fs"
import { randomUUID } from "crypto"
import { resolve, dirname } from "path"
import { fileURLToPath } from "url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const dumpPath = resolve(__dirname, "../drizzle/dump_macro_configs_pre_consolidacao.sql")
const dump = readFileSync(dumpPath, "utf8")

// Extrai os literais jsonb das linhas de INSERT INTO macro_configs (...)
function extractConfig(macroType) {
  const re = new RegExp(`INSERT INTO macro_configs \\([^)]*\\) VALUES \\([^,]*, '[0-9a-f-]+', '${macroType.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}', '((?:[^']|'')*)'`)
  const m = dump.match(re)
  if (!m) throw new Error(`config não encontrado para macro_type=${macroType}`)
  return JSON.parse(m[1].replace(/''/g, "'"))
}

const dragonFieldDest  = extractConfig("DRAGON_FIELD")             // { destX, destY }
const dragonFieldRoute = extractConfig("DRAGON_FIELD_ROUTE")       // DragonFieldRoute legado
const customDragonField = extractConfig("CUSTOM:346d5eb8-6db9-467b-8a77-09d6ea771679") // CustomMacro novo

const dragonFieldConfig = {
  destX: dragonFieldDest.destX,
  destY: dragonFieldDest.destY,
  addrX: "0x3E0187A4",
  addrY: "0x3E0187A8",
}

customDragonField.id = randomUUID()

const sql = postgres(process.env.DATABASE_URL, { max: 1 })

const rows = [
  { name: "Dragon Field - Config", screen: "DRAGON_FIELD_CONFIG", config: dragonFieldConfig },
  { name: "Dragon Field - Rota",   screen: "DRAGON_FIELD_ROUTE",  config: dragonFieldRoute },
  { name: "Dragon Field",          screen: null,                  config: customDragonField },
]

for (const row of rows) {
  const [inserted] = await sql`
    INSERT INTO macros (name, screen, config)
    VALUES (${row.name}, ${row.screen}, ${sql.json(row.config)})
    RETURNING id, name, screen
  `
  console.log("inserido:", inserted)
}

await sql.end()
