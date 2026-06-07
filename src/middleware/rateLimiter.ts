import { createMiddleware } from "hono/factory"
import type { Context } from "hono"

interface Record { count: number; resetAt: number }

export function createRateLimiter(opts: {
  windowMs: number
  max:      number
  keyFn?:   (c: Context) => string
  message?: string
}) {
  const store = new Map<string, Record>()

  // Limpa entradas expiradas a cada minuto para não vazar memória
  setInterval(() => {
    const now = Date.now()
    for (const [k, r] of store) {
      if (r.resetAt < now) store.delete(k)
    }
  }, 60_000).unref()

  return createMiddleware(async (c, next) => {
    // CF-Connecting-IP é inforjável quando atrás do Cloudflare.
    // X-Forwarded-For: pegamos o ÚLTIMO IP (mais próximo do proxy confiável),
    // não o primeiro — o primeiro pode ser forjado pelo cliente.
    const key = opts.keyFn?.(c)
      ?? c.req.header("CF-Connecting-IP")
      ?? c.req.header("X-Forwarded-For")?.split(",").at(-1)?.trim()
      ?? "unknown"

    const now = Date.now()
    const rec = store.get(key)

    if (!rec || rec.resetAt < now) {
      store.set(key, { count: 1, resetAt: now + opts.windowMs })
      return next()
    }

    if (rec.count >= opts.max) {
      const retryAfter = Math.ceil((rec.resetAt - now) / 1000)
      c.header("Retry-After", String(retryAfter))
      return c.json({ error: opts.message ?? "Muitas tentativas. Tente novamente mais tarde." }, 429)
    }

    rec.count++
    return next()
  })
}

// Limitadores prontos para uso

// 5 tentativas por minuto por IP — endpoints de login
export const authRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max:      5,
  message:  "Muitas tentativas de login. Aguarde 1 minuto.",
})

// 3 requests por hora por IP — forgot-password (anti-flood de email)
export const forgotPasswordRateLimiter = createRateLimiter({
  windowMs: 60 * 60_000,
  max:      3,
  message:  "Limite de solicitações de recuperação atingido. Aguarde 1 hora.",
})

// 20 ticks por segundo por token de licença — agent tick
export const tickRateLimiter = createRateLimiter({
  windowMs: 1_000,
  max:      20,
  keyFn:    (c) => c.req.header("Authorization") ?? "unknown",
  message:  "Taxa de ticks excedida.",
})
