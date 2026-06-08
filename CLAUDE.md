# wyd-backend — Convenções de desenvolvimento

## Stack

- **Runtime:** Node.js + TypeScript
- **Framework HTTP:** Hono
- **ORM:** Drizzle ORM
- **Banco:** PostgreSQL
- **Autenticação:** licença (token + bcrypt) para agentes; JWT (HS256) para painel admin

---

## Schema e migrations

### Regra principal

Todo novo campo ou tabela DEVE seguir este fluxo — sem exceção:

1. **Editar `src/db/schema.ts`** — adicionar a coluna/tabela em TypeScript usando Drizzle
2. **Rodar `npx drizzle-kit generate`** — gera o arquivo SQL em `drizzle/XXXX_<nome>.sql`
3. **Revisar o SQL gerado** antes de aplicar
4. **Aplicar com `npm run db:push`** (dev) ou executando o SQL diretamente (produção)

Nunca aplicar mudanças de schema direto no banco sem passar pelo `schema.ts` primeiro.

### Convenções do schema (`src/db/schema.ts`)

```typescript
// Toda tabela segue este padrão:
export const minhaTabela = pgTable("minha_tabela", {
  id:        uuid("id").primaryKey().defaultRandom(),   // sempre UUID, sempre defaultRandom
  //         ^ coluna TS     ^ coluna SQL
  campo:     text("campo").notNull(),                   // notNull() explícito quando obrigatório
  opcional:  text("campo_opcional"),                    // nullable = sem .notNull()
  ativo:     boolean("ativo").notNull().default(true),
  criadoEm: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
  // constraints de tabela ficam aqui (unique compostos, índices)
  uniqueNome: unique().on(t.campoA, t.campoB),
}))
```

Padrões obrigatórios:
- `id` sempre `uuid().primaryKey().defaultRandom()`
- Timestamps sempre `timestamp()` sem timezone (padrão do projeto)
- `created_at` obrigatório em toda tabela com `.notNull().defaultNow()`
- Foreign keys sempre com `.references(() => outraTabela.id)`
- Unique composto vai em `(t) => ({})`, nunca `.unique()` inline quando envolve múltiplas colunas

### Migrations de dados (seed admin)

Quando um novo dado estrutural do admin for criado pelo painel (ex: novo tipo de macro, novas configurações padrão), criar um migration de dados em `drizzle/XXXX_seed_<nome>.sql`.

O migration de dados DEVE ser:
- **Idempotente** — usar `IF NOT EXISTS` ou `ON CONFLICT DO NOTHING`, nunca inserir sem checar
- **Autocontido** — usar bloco `DO $$ ... END $$` com variáveis locais
- **Agnóstico de ambiente** — localizar o registro-pai por atributo lógico (ex: `is_sys_admin = true`), nunca por UUID hardcoded do ambiente

Exemplo de estrutura:

```sql
DO $$
DECLARE
  v_license_id   uuid;
  v_character_id uuid;
BEGIN
  SELECT id INTO v_license_id FROM licenses WHERE is_sys_admin = true AND active = true ORDER BY created_at LIMIT 1;
  IF v_license_id IS NULL THEN
    RAISE NOTICE 'Licença sysadmin não encontrada. Crie uma antes de rodar esta migration.';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM macro_configs WHERE character_id = v_character_id AND macro_type = 'MEU_MACRO') THEN
    INSERT INTO macro_configs (character_id, macro_type, config, updated_at)
    VALUES (v_character_id, 'MEU_MACRO', '{"chave":"valor"}', now());
  END IF;
END $$;
```

Para macros com UUIDs internos (blocos, seções, condições), usar UUIDs fixos e legíveis:
- Prefixo que identifica o macro: `df000000-...` para Dragon Field, `xx000000-...` para novos macros
- Documentar cada UUID no topo do arquivo

---

## Estrutura de rotas

```
src/
  routes/
    auth.ts    — POST /auth/validate, /forgot-password, /reset-password
    admin.ts   — CRUD de licenças (requer JWT admin)
    agent/
      index.ts        — Hono router, registra as 3 rotas (/config, /tick, /error, /test-direction)
      types.ts        — todos os tipos/interfaces (ClickPoint, ExecBlock, etc.) + TickBodySchema + constantes
      state.ts        — Maps de estado (navStates, macroExecStates, processingTick) + cleanup interval
      navigation.ts   — funções puras: clickForDirection, actionsForDirection, unstuckActions, STOP_RUN_ACTIONS
      dragonField.ts  — handleDragonFieldTick (path legado sem macroId)
      macroExecutor.ts — handleCustomMacroTick + evalCond + resolveNextBlockIds
    macros.ts  — CRUD de macros globais + GET /screen/:screen + PATCH /:id/config
  middleware/
    auth.ts         — valida token de licença + X-Instance-ID (sem lookup de personagem)
    adminAuth.ts    — valida JWT admin
    rateLimiter.ts  — rate limiters por endpoint
  db/
    index.ts      — instância do db
    schema.ts     — schema completo (fonte da verdade)
```

### Route steps (waypoints)

A seção `route` de um `ExecBlock` aceita três tipos de waypoint:

- `WaypointStep` (`type: "waypoint"` ou sem type) — navega por eixo X ou Y até target com tolerância opcional
- `ActionRouteStep` (`type: "action"`) — executa lista de ações e avança
- `ZoneWaypointStep` (`type: "zone"`) — define retângulo `{ xMin, xMax, yMin, yMax }`; se o personagem está dentro avança, se está fora clica na direção correta para entrar

## Macros e telas

Macros são globais — sem vínculo de licença ou personagem.
- `screen` (nullable, unique) vincula o macro a uma tela específica.
- Telas de sistema: `DRAGON_FIELD_CONFIG`, `DRAGON_FIELD_ROUTE` — excluídas do `GET /macros`.
- Para vincular/desvincular: `PUT /macros/:id/screen` — faz swap automático (a tela antiga perde o vínculo).
- Para ler config de uma tela: `GET /macros/screen/:screen` (inclui telas de sistema).
- Para atualizar campos do config sem sobrescrever o shape: `PATCH /macros/:id/config`.

## Autenticação do agent

O agent Python gera um UUID aleatório por sessão e o envia como `X-Instance-ID`.
O middleware valida o header mas não faz lookup de personagem — a sessão fica em `active_sessions`
com `instance_id` (texto). `X-Character` foi removido.

Toda rota nova que recebe body DEVE validar com Zod antes de usar os dados:

```typescript
import { z } from "zod"

const MeuSchema = z.object({
  campo: z.string().min(1).max(200),
  numero: z.number().int().min(1).max(100),
})

app.post("/rota", async (c) => {
  const result = MeuSchema.safeParse(await c.req.json())
  if (!result.success) return c.json({ error: result.error.issues[0].message }, 400)
  const body = result.data
  // ...
})
```

---

## Rate limiting

Usar os rate limiters do `src/middleware/rateLimiter.ts`. Para novos endpoints sensíveis, criar via `createRateLimiter()`:

```typescript
export const meuLimiter = createRateLimiter({ windowMs: 60_000, max: 10 })
```

Aplicar na rota: `app.post("/rota", meuLimiter, async (c) => { ... })`

---

## Comandos úteis

```bash
npm run dev          # servidor de desenvolvimento
npm run build        # compilar TypeScript
npm run db:push      # aplicar schema no banco (dev)
npx drizzle-kit generate  # gerar migration SQL após mudar schema.ts
npx drizzle-kit studio    # UI visual do banco
npm run seed         # popular banco com dados de dev (Dragon Field)
```
