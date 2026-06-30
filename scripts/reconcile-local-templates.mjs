// Sobe pro backend qualquer template que exista só localmente (wyd-agent/templates/),
// fechando o gap documentado entre captura local e o backend (fonte de verdade).
//
// Credenciais via env, nunca hardcoded:
//   BACKEND_URL=http://localhost:3000 LICENSE_TOKEN=... INSTANCE_ID=reconcile node scripts/reconcile-local-templates.mjs
//
// Idempotente — rodar de novo só reporta "já existia" pra tudo que já subiu.

import { readdirSync, readFileSync, existsSync, statSync } from "fs"
import { join, resolve, dirname } from "path"
import { fileURLToPath } from "url"

const __dirname = dirname(fileURLToPath(import.meta.url))

const BACKEND_URL   = process.env.BACKEND_URL
const LICENSE_TOKEN = process.env.LICENSE_TOKEN
const INSTANCE_ID   = process.env.INSTANCE_ID ?? "reconcile-local-templates"

if (!BACKEND_URL || !LICENSE_TOKEN) {
  console.error("Uso: BACKEND_URL=... LICENSE_TOKEN=... [INSTANCE_ID=...] node scripts/reconcile-local-templates.mjs")
  console.error("LICENSE_TOKEN precisa ser de uma licença com isSysAdmin=true.")
  process.exit(1)
}

const VALID_NAME = /^[\w\-.]{1,100}\.(png|jpg|jpeg|bmp)$/i
const MAX_SIZE   = 2 * 1024 * 1024

const HEADERS = { Authorization: `Bearer ${LICENSE_TOKEN}`, "X-Instance-ID": INSTANCE_ID }

// Pastas locais candidatas — wyd-agent/templates é a usada pelo editor (dev) e pelo agente Python em runtime.
const CANDIDATE_DIRS = [
  resolve(__dirname, "..", "..", "wyd-agent", "templates"),
  resolve(__dirname, "..", "..", "agent", "templates"), // pasta antiga, removida do git — só avisa se ainda existir em disco
]

function listLocalFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => VALID_NAME.test(f))
}

async function listBackendTemplates() {
  const res = await fetch(`${BACKEND_URL}/templates`, { headers: HEADERS })
  if (!res.ok) throw new Error(`GET /templates falhou: ${res.status} ${await res.text()}`)
  return await res.json()
}

async function uploadTemplate(filePath, name) {
  const buf  = readFileSync(filePath)
  const form = new FormData()
  form.append("file", new Blob([buf]), name)
  const res = await fetch(`${BACKEND_URL}/templates`, { method: "POST", headers: HEADERS, body: form })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error ?? `HTTP ${res.status}`)
  }
}

async function main() {
  console.log(`Backend: ${BACKEND_URL}`)
  const onBackend = new Set(await listBackendTemplates())
  console.log(`Templates já no backend: ${onBackend.size}`)

  const [primaryDir, staleDir] = CANDIDATE_DIRS

  if (existsSync(staleDir)) {
    console.log(`\nAVISO: pasta antiga ainda existe em disco — ${staleDir}`)
    console.log(`Arquivos encontrados lá (não enviados automaticamente, revise manualmente): ${listLocalFiles(staleDir).join(", ") || "(nenhum)"}`)
  }

  const localFiles = listLocalFiles(primaryDir)
  console.log(`\nPasta local: ${primaryDir}`)
  console.log(`Arquivos locais: ${localFiles.length}`)

  let uploaded = 0, skipped = 0, failed = 0
  for (const name of localFiles) {
    if (onBackend.has(name)) { console.log(`  já existia: ${name}`); skipped++; continue }

    const filePath = join(primaryDir, name)
    const size = statSync(filePath).size
    if (size > MAX_SIZE) {
      console.log(`  FALHOU: ${name} (${(size / 1024 / 1024).toFixed(2)} MB > 2 MB)`)
      failed++; continue
    }

    try {
      await uploadTemplate(filePath, name)
      console.log(`  subiu: ${name}`)
      uploaded++
    } catch (e) {
      console.log(`  FALHOU: ${name} — ${e.message}`)
      failed++
    }
  }

  console.log(`\nResumo: ${uploaded} subiram, ${skipped} já existiam, ${failed} falharam.`)
  if (failed > 0) process.exit(1)
}

main().catch((e) => { console.error(e); process.exit(1) })
