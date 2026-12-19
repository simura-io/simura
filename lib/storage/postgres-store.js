const DEFAULT_STATE = { schemaVersion: 2, projects: [], simulations: [], nonceHistory: {}, networkServers: [] };

class PostgresStore {
    constructor(pool, initial) {
        this.pool = pool;
        this.data = structuredClone(initial || DEFAULT_STATE);
        this.pending = Promise.resolve();
    }

    static async open(pool) {
        const result = await pool.query('SELECT data FROM workspace_state WHERE id = 1');
        if (!result.rowCount) throw new Error('Baseline migration is not installed');
        return new PostgresStore(pool, result.rows[0].data);
    }

    load() { return structuredClone(this.data); }

    save(data) {
        const snapshot = structuredClone(data);
        this.pending = this.pending.catch(() => {}).then(async () => {
            await this.pool.query('UPDATE workspace_state SET data=$1, updated_at=now() WHERE id=1', [snapshot]);
            this.data = snapshot;
        });
        return this.pending;
    }

    async reserveNonce(simulationId, devEui, nonce) {
        const result = await this.pool.query(`INSERT INTO used_nonces (simulation_id,dev_eui,nonce)
            VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING nonce`, [simulationId, devEui, nonce]);
        return result.rowCount === 1;
    }

    flush() { return this.pending; }
}

module.exports = { PostgresStore, DEFAULT_STATE };
