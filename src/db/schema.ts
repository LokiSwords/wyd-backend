import { pgTable, uuid, text, boolean, integer, timestamp, jsonb } from "drizzle-orm/pg-core"

export const licenses = pgTable("licenses", {
  id:           uuid("id").primaryKey().defaultRandom(),
  token:        text("token").notNull().unique(),
  expiresAt:    timestamp("expires_at"),
  durationDays: integer("duration_days").notNull().default(30),
  maxInstances: integer("max_instances").notNull().default(1),
  ownerEmail:   text("owner_email"),
  passwordHash: text("password_hash"),
  isSysAdmin:   boolean("is_sys_admin").notNull().default(false),
  active:       boolean("active").notNull().default(true),
  createdAt:    timestamp("created_at").notNull().defaultNow(),
})

export const activeSessions = pgTable("active_sessions", {
  id:            uuid("id").primaryKey().defaultRandom(),
  licenseId:     uuid("license_id").notNull().references(() => licenses.id, { onDelete: "cascade" }),
  characterName: text("character_name").notNull(),
  expiresAt:     timestamp("expires_at").notNull(),
  createdAt:     timestamp("created_at").notNull().defaultNow(),
})

export const characters = pgTable("characters", {
  id:        uuid("id").primaryKey().defaultRandom(),
  licenseId: uuid("license_id").notNull().references(() => licenses.id),
  nickname:  text("nickname").notNull(),
  active:    boolean("active").notNull().default(true),
  addrX:     text("addr_x"),  // endereço hex da coordenada X (ex: "0x1A2B3C10")
  addrY:     text("addr_y"),  // endereço hex da coordenada Y
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export const agentLogs = pgTable("agent_logs", {
  id:            uuid("id").primaryKey().defaultRandom(),
  characterId:   uuid("character_id").notNull().references(() => characters.id),
  x:             integer("x"),
  y:             integer("y"),
  isDead:        boolean("is_dead").notNull().default(false),
  createdAt:     timestamp("created_at").notNull().defaultNow(),
})

export const macroConfigs = pgTable("macro_configs", {
  id:          uuid("id").primaryKey().defaultRandom(),
  characterId: uuid("character_id").notNull().references(() => characters.id),
  macroType:   text("macro_type").notNull(),
  config:      jsonb("config").notNull(),
  updatedAt:   timestamp("updated_at").notNull().defaultNow(),
})

export type License       = typeof licenses.$inferSelect
export type Character     = typeof characters.$inferSelect
export type MacroConfig   = typeof macroConfigs.$inferSelect
export type ActiveSession = typeof activeSessions.$inferSelect
