// db.js — configuração da ligação ao PostgreSQL.
//
// Duas formas de configurar (por esta ordem):
//   1. DATABASE_URL — string de ligação completa, como a que o
//      Supabase/Neon (planos gratuitos) fornecem:
//      postgresql://utilizador:senha@host:5432/base?sslmode=require
//   2. Variáveis separadas DB_USER/DB_HOST/DB_NAME/DB_PASSWORD/DB_PORT
//      (PostgreSQL local).
//
// SSL: ativado quando a URL traz sslmode=require (ou verify-ca/verify-full),
// quando PGSSLMODE=require, ou quando o host é de um fornecedor na nuvem
// conhecido (Supabase/Neon), que exige SSL. Em localhost fica desligado.
const { Pool } = require('pg');

const HOSTS_NUVEM = [/\.supabase\.co$/i, /\.pooler\.supabase\.com$/i, /\.neon\.tech$/i];

function sslParaUrl(url, env) {
    const sslmode = (url.searchParams.get('sslmode') || env.PGSSLMODE || '').toLowerCase();
    if (sslmode === 'disable') return false;
    if (['require', 'verify-ca', 'verify-full'].includes(sslmode)) {
        // Supabase/Neon apresentam certificados válidos, mas o pooler do
        // Supabase usa certificado próprio; rejectUnauthorized=false é o
        // modo documentado por ambos para ligações de aplicação. Para
        // verificação estrita, defina PGSSL_REJECT_UNAUTHORIZED=true e
        // forneça a CA via NODE_EXTRA_CA_CERTS.
        return { rejectUnauthorized: env.PGSSL_REJECT_UNAUTHORIZED === 'true' };
    }
    if (HOSTS_NUVEM.some((re) => re.test(url.hostname))) {
        return { rejectUnauthorized: env.PGSSL_REJECT_UNAUTHORIZED === 'true' };
    }
    return false;
}

// Função pura (testável): devolve a configuração para o Pool do `pg`.
function configuracaoPool(env = process.env) {
    if (env.DATABASE_URL) {
        let url;
        try {
            url = new URL(env.DATABASE_URL);
        } catch {
            throw new Error('DATABASE_URL inválida: não é um URL válido. Copie a string de ligação completa do Supabase/Neon.');
        }
        if (!/^postgres(ql)?:$/.test(url.protocol)) {
            throw new Error('DATABASE_URL inválida: deve começar por postgresql://');
        }
        return {
            connectionString: env.DATABASE_URL,
            ssl: sslParaUrl(url, env),
            max: parseInt(env.DB_POOL_MAX || '10', 10),
        };
    }
    return {
        user: env.DB_USER || 'postgres',
        host: env.DB_HOST || 'localhost',
        database: env.DB_NAME || 'veterinaria',
        password: env.DB_PASSWORD || 'postgres',
        port: parseInt(env.DB_PORT || '5432', 10),
        ssl: (env.PGSSLMODE || '').toLowerCase() === 'require'
            ? { rejectUnauthorized: env.PGSSL_REJECT_UNAUTHORIZED === 'true' }
            : false,
        max: parseInt(env.DB_POOL_MAX || '10', 10),
    };
}

function criarPool(env = process.env) {
    const pool = new Pool(configuracaoPool(env));
    pool.on('error', (err) => console.error('Erro inesperado no pool do PostgreSQL:', err.message));
    return pool;
}

// Descrição segura da ligação (sem senha) para logs.
function descreverLigacao(env = process.env) {
    if (env.DATABASE_URL) {
        try {
            const url = new URL(env.DATABASE_URL);
            return `${url.hostname}:${url.port || 5432}${url.pathname}`;
        } catch {
            return '(DATABASE_URL inválida)';
        }
    }
    return `${env.DB_HOST || 'localhost'}:${env.DB_PORT || '5432'}/${env.DB_NAME || 'veterinaria'}`;
}

module.exports = { configuracaoPool, criarPool, descreverLigacao };
