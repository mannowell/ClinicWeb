// setup-db.js — cria/atualiza a estrutura da base de dados.
//
// Uso:
//   npm run setup-db              # schema + triggers + views + seeds (se vazia)
//   npm run setup-db -- --sem-seeds
//   npm run setup-db -- --force   # reaplica mesmo que já existam tabelas
//
// A ligação vem do .env: DATABASE_URL (Supabase/Neon) ou DB_* (local).
// É idempotente: numa base já criada, não duplica tabelas nem seeds.
// ATENÇÃO: --force reaplica o schema.sql, que falha se as tabelas já
// existirem (CREATE TABLE sem IF NOT EXISTS) — serve para bases novas
// ou para detetar divergências, nunca apaga dados.
const fs = require('fs');
const path = require('path');

// Carrega o .env (raiz do projeto ou backend/), como o server.js.
for (const envPath of [path.join(__dirname, '..', '.env'), path.join(__dirname, '.env')]) {
    if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
        process.loadEnvFile(envPath);
        break;
    }
}

const { criarPool, descreverLigacao } = require('./db');
const { garantirUtilizadores } = require('./auth');

async function aplicarFicheiro(client, nome) {
    const sql = fs.readFileSync(path.join(__dirname, nome), 'utf8');
    await client.query('BEGIN');
    try {
        await client.query(sql);
        await client.query('COMMIT');
        console.log(`  ✓ ${nome}`);
    } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Falha ao aplicar ${nome}: ${err.message}`);
    }
}

async function tabelaExiste(client, tabela) {
    const r = await client.query(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'clinica' AND table_name = $1`, [tabela],
    );
    return r.rows.length > 0;
}

async function main() {
    const semSeeds = process.argv.includes('--sem-seeds');
    const force = process.argv.includes('--force');
    const pool = criarPool();
    const client = await pool.connect();
    try {
        console.log(`A ligar a ${descreverLigacao()} ...`);
        await client.query('SELECT 1');
        console.log('Ligação OK.');

        const jaExiste = await tabelaExiste(client, 'clientes');
        if (jaExiste && !force) {
            console.log('Estrutura já existe (clinica.clientes) — schema/triggers/views não reaplicados.');
            console.log('Use --force apenas numa base nova ou para verificar divergências.');
        } else {
            await aplicarFicheiro(client, 'schema.sql');
            await aplicarFicheiro(client, 'triggers.sql');
            await aplicarFicheiro(client, 'views.sql');
        }

        // Tabela de utilizadores (autenticação) + admin inicial via env.
        await garantirUtilizadores(client);
        console.log('  ✓ clinica.usuarios (autenticação)');

        if (semSeeds) {
            console.log('Seeds ignoradas (--sem-seeds).');
        } else {
            const r = await client.query('SELECT COUNT(*)::int AS total FROM clinica.especialidades');
            if (r.rows[0].total > 0) {
                console.log('Seeds ignoradas: já existem dados (especialidades não está vazia).');
            } else {
                await aplicarFicheiro(client, 'seeds.sql');
            }
        }
        console.log('Setup concluído.');
    } finally {
        client.release();
        await pool.end();
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error('Erro no setup:', err.message);
        console.error('Verifique DATABASE_URL (ou DB_*) no .env e se a base está acessível.');
        process.exit(1);
    });
}

module.exports = { aplicarFicheiro, tabelaExiste };
