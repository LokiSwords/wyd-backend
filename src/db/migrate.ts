import "dotenv/config"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate }  from "drizzle-orm/postgres-js/migrator"
import postgres      from "postgres"
import { resolve, dirname } from "path"
import { fileURLToPath }    from "url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsFolder = resolve(__dirname, "../../drizzle")

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL é obrigatória")

const sql = postgres(process.env.DATABASE_URL, { max: 1 })
const db  = drizzle(sql)

console.log("[migrate] Aplicando migrations de:", migrationsFolder)
await migrate(db, { migrationsFolder })
await sql.end()
console.log("[migrate] Concluído.")
