const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

async function main() {
    if (!process.env.DATABASE_ADMIN_URL && !process.env.PGDATABASE)
        throw new Error('DATABASE_ADMIN_URL or PGHOST/PGDATABASE/PGUSER/PGPASSWORD is required');
    const adminConfig = process.env.DATABASE_ADMIN_URL ? { connectionString: process.env.DATABASE_ADMIN_URL } : {
        host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432),
        database: process.env.PGDATABASE, user: process.env.PGUSER, password: process.env.PGPASSWORD
    };
    const client = new Client(adminConfig);
    await client.connect();
    try {
        await client.query(`CREATE TABLE IF NOT EXISTS product_migrations
            (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
        const directory = path.join(__dirname, '..', 'migrations');
        for (const name of fs.readdirSync(directory).filter((item) => /^\d+_.+\.sql$/.test(item)).sort()) {
            await client.query('BEGIN');
            try {
                const done = await client.query('SELECT 1 FROM product_migrations WHERE name=$1', [name]);
                if (!done.rowCount) {
                    await client.query(fs.readFileSync(path.join(directory, name), 'utf8'));
                    await client.query('INSERT INTO product_migrations (name) VALUES ($1)', [name]);
                    console.log(`Applied ${name}`);
                }
                await client.query('COMMIT');
            } catch (error) { await client.query('ROLLBACK'); throw error; }
        }
        if (process.env.APP_DB_PASSWORD) {
            const passwordSql = await client.query("SELECT format('ALTER ROLE simura_app PASSWORD %L', $1::text) AS statement",
                [process.env.APP_DB_PASSWORD]);
            await client.query(passwordSql.rows[0].statement);
            const source = process.env.DATABASE_ADMIN_URL ? new URL(process.env.DATABASE_ADMIN_URL) : null;
            const probe = new Client({
                host: source?.hostname || process.env.PGHOST,
                port: Number(source?.port || process.env.PGPORT || 5432),
                database: source ? decodeURIComponent(source.pathname.slice(1)) : process.env.PGDATABASE,
                user: 'simura_app', password: process.env.APP_DB_PASSWORD
            });
            try {
                await probe.connect();
                const result = await probe.query('SELECT current_user AS username');
                if (result.rows[0].username !== 'simura_app') throw new Error('simura_app login verification failed');
            } finally { await probe.end().catch(() => {}); }
        }
    } finally { await client.end(); }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
