import { db } from "../src/db"
import fs from "fs"

async function main() {
  const rows = await db.query.macros.findMany()
  const row = rows.find((r) => (r.config as { macroCategory?: string }).macroCategory === "DRAGON_FIELD")
  if (!row) { console.error("not found"); process.exit(1) }
  const outPath = process.argv[2]
  fs.writeFileSync(outPath, JSON.stringify({ id: row.id, config: row.config }, null, 2))
  console.log("Backup salvo em " + outPath + " id=" + row.id)
  process.exit(0)
}
main()
