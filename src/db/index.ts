import "dotenv/config"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import * as schema from "./schema"

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL é obrigatória")

const client = postgres(process.env.DATABASE_URL, { max: 20 })
export const db = drizzle(client, { schema })
