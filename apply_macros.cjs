const postgres = require('postgres');
const fs = require('fs');
const path = require('path');
const url = process.env.DATABASE_PUBLIC_URL;
if (!url) { console.error('DATABASE_PUBLIC_URL not set'); process.exit(1); }
const sql = postgres(url);
const queries = fs.readFileSync(path.join(__dirname, 'macros_upsert.sql'), 'utf8');
sql.unsafe(queries).then(() => { console.log('OK - macros aplicadas no Railway'); return sql.end() }).catch(e => { console.error('ERRO:', e.message); sql.end() });
