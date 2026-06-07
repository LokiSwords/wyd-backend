import { pgTable, uuid, text, boolean, integer, timestamp, jsonb } from "drizzle-orm/pg-core"

export const licenses = pgTable("licenses", {
  id:                   uuid("id").primaryKey().defaultRandom(),
  token:                text("token").notNull().unique(),
  expiresAt:            timestamp("expires_at"),
  durationDays:         integer("duration_days").notNull().default(30),
  maxInstances:         integer("max_instances").notNull().default(1),
  ownerEmail:           text("owner_email"),
  passwordHash:         text("password_hash"),
  isSysAdmin:           boolean("is_sys_admin").notNull().default(false),
  active:               boolean("active").notNull().default(true),
  failedLoginAttempts:  integer("failed_login_attempts").notNull().default(0),
  lockedUntil:          timestamp("locked_until"),
  createdAt:            timestamp("created_at").notNull().defaultNow(),
})

export const activeSessions = pgTable("active_sessions", {
  id:         uuid("id").primaryKey().defaultRandom(),
  licenseId:  uuid("license_id").notNull().references(() => licenses.id, { onDelete: "cascade" }),
  instanceId: text("instance_id").notNull(),
  expiresAt:  timestamp("expires_at").notNull(),
  createdAt:  timestamp("created_at").notNull().defaultNow(),
})

// Macros globais — não vinculados a licença ou personagem.
// screen: identifica qual tela usa este macro (único por tela).
//   Exemplos: "DRAGON_FIELD" (macro ativo da tela), "DRAGON_FIELD_CONFIG", "DRAGON_FIELD_ROUTE"
//   null = macro criado mas não vinculado a nenhuma tela ainda.
export const macros = pgTable("macros", {
  id:        uuid("id").primaryKey().defaultRandom(),
  name:      text("name").notNull(),
  screen:    text("screen").unique(),
  config:    jsonb("config").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export const passwordResetCodes = pgTable("password_reset_codes", {
  id:        uuid("id").primaryKey().defaultRandom(),
  licenseId: uuid("license_id").notNull().references(() => licenses.id, { onDelete: "cascade" }),
  codeHash:  text("code_hash").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  used:      boolean("used").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export type License           = typeof licenses.$inferSelect
export type ActiveSession     = typeof activeSessions.$inferSelect
export type Macro             = typeof macros.$inferSelect
export type PasswordResetCode = typeof passwordResetCodes.$inferSelect
