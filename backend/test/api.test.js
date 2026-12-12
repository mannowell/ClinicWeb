// Testes da API com pool falso injetável (sem PostgreSQL).
// Cobrem validação, 404, mapeamento de erros do banco e o upsert
// do prontuário. A integração real com PostgreSQL continua a
// precisar de um banco com schema.sql/triggers.sql/views.sql/seeds.sql.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { assinarToken } = require('../auth');

// Pool falso: responde conforme o SQL recebido e regista as chamadas.
// Utilizadores ficam em memória para o fluxo real de registo/login.
function criarPoolFalso(comportamento = {}) {
    const chamadas = [];
    const usuarios = [];
    return {
        chamadas,
        usuarios,
        async query(sql, params = []) {
            chamadas.push({ sql, params });
            if (comportamento.erro) throw comportamento.erro;
            if (/SELECT 1/.test(sql)) return { rows: [{ '?column?': 1 }] };
            if (/COUNT\(\*\)::int AS total FROM clinica\.usuarios/.test(sql)) {
                return { rows: [{ total: usuarios.length }] };
            }
            if (/INSERT INTO clinica\.usuarios/.test(sql)) {
                if (usuarios.some((u) => u.email === params[1])) {
                    throw Object.assign(new Error('duplicate'), { code: '23505' });
                }
                const usuario = { id: usuarios.length + 1, nome: params[0], email: params[1], senha_hash: params[2] };
                usuarios.push(usuario);
                return { rows: [{ id: usuario.id, nome: usuario.nome, email: usuario.email }] };
            }
            if (/FROM clinica\.usuarios WHERE email/.test(sql)) {
                return { rows: usuarios.filter((u) => u.email === params[0]) };
            }
            if (/INSERT INTO clinica\.clientes/.test(sql)) {
                return { rows: [{ id: 1, nome: params[0], cpf: params[1] }] };
            }
            if (/UPDATE clinica\.clientes/.test(sql)) {
                return params[10] === 999 ? { rows: [] } : { rows: [{ id: params[10], nome: params[0] }] };
            }
            if (/INSERT INTO clinica\.prontuarios/.test(sql)) {
                return { rows: [{ id: 7, consulta_id: params[0], anamnese: params[1] }] };
            }
            if (/FROM clinica\.consultas c/.test(sql) && /SELECT s\.valor_base/.test(sql)) {
                return { rows: [{ valor_base: '200.00', desconto_pct: '10' }] };
            }
            if (/UPDATE clinica\.consultas/.test(sql)) {
                return { rows: [{ id: params[9], status: params[5], valor_cobrado: params[8] }] };
            }
            if (/FROM clinica\.consultas c/.test(sql)) return { rows: [] };
            return { rows: [] };
        },
    };
}

let server;
let base;
let pool;
let token;

before(async () => {
    pool = criarPoolFalso();
    server = createApp(pool, { jwtSecret: 'segredo-de-teste' }).listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    // Primeiro utilizador (bootstrap) para autenticar os restantes testes.
    const registo = await req('POST', '/api/auth/register', {
        nome: 'Admin Teste', email: 'admin@teste.com', senha: 'senha-de-teste-123',
    }, null);
    assert.equal(registo.status, 201);
    token = registo.json.token;
    assert.ok(token);
});

after(() => server.close());

async function req(metodo, caminho, corpo, tokenOverride) {
    const headers = { 'Content-Type': 'application/json' };
    const usarToken = tokenOverride === undefined ? token : tokenOverride;
    if (usarToken) headers.Authorization = `Bearer ${usarToken}`;
    const res = await fetch(base + caminho, {
        method: metodo,
        headers,
        body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    const texto = await res.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* corpo não-JSON */ }
    return { status: res.status, json, texto };
}

test('GET /api/health responde ok com banco acessível', async () => {
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'ok');
});

test('rota desconhecida devolve 404 em JSON', async () => {
    const r = await req('GET', '/api/nao-existe');
    assert.equal(r.status, 404);
    assert.match(r.json.error, /não encontrada/i);
});

test('POST /api/clientes sem CPF devolve 400 (não rebenta)', async () => {
    const r = await req('POST', '/api/clientes', { nome: 'Ana', email: 'ana@exemplo.com', telefone: '11999999999' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /cpf/);
});

test('POST /api/clientes com CPF inválido devolve 400', async () => {
    const r = await req('POST', '/api/clientes', {
        nome: 'Ana', cpf: '123', email: 'ana@exemplo.com', telefone: '11999999999',
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /CPF inválido/);
});

test('POST /api/clientes válido normaliza CPF/estado/CEP', async () => {
    const r = await req('POST', '/api/clientes', {
        nome: 'Ana', cpf: '123.456.789-01', email: 'ana@exemplo.com',
        telefone: '11999999999', estado: 'sp', cep: '01310-100',
    });
    assert.equal(r.status, 201);
    const insert = pool.chamadas.find((c) => /INSERT INTO clinica\.clientes/.test(c.sql));
    assert.equal(insert.params[1], '12345678901');
    assert.equal(insert.params[8], 'SP');
    assert.equal(insert.params[9], '01310100');
});

test('PUT /api/clientes/:id inexistente devolve 404', async () => {
    const r = await req('PUT', '/api/clientes/999', { nome: 'Ana' });
    assert.equal(r.status, 404);
});

test('ID não numérico devolve 400', async () => {
    const r = await req('PUT', '/api/pets/abc', { nome: 'Rex' });
    assert.equal(r.status, 400);
});

test('GET /api/consultas com status inválido devolve 400', async () => {
    const r = await req('GET', '/api/consultas?status=inventado');
    assert.equal(r.status, 400);
});

test('GET /api/consultas?data=hoje filtra pelo dia atual', async () => {
    await req('GET', '/api/consultas?data=hoje');
    const chamada = pool.chamadas.at(-1);
    assert.match(chamada.sql, /CURRENT_DATE/);
});

test('POST /api/consultas com desconto > 100 devolve 400', async () => {
    const r = await req('POST', '/api/consultas', {
        pet_id: 1, medico_id: 1, servico_id: 1,
        data_hora: '2026-12-20T10:00', motivo: 'Check-up', desconto_pct: 150,
    });
    assert.equal(r.status, 400);
});

test('PUT /api/consultas/:id concluído calcula valor_cobrado com desconto', async () => {
    const r = await req('PUT', '/api/consultas/5', { status: 'concluido', desconto_pct: 25 });
    assert.equal(r.status, 200);
    assert.equal(r.json.valor_cobrado, 150); // 200 * (1 - 25/100)
});

test('POST prontuário sem anamnese/diagnóstico devolve 400', async () => {
    const r = await req('POST', '/api/consultas/5/prontuario', { exame_fisico: 'ok' });
    assert.equal(r.status, 400);
});

test('POST prontuário usa upsert (re-salvar não duplica nem falha)', async () => {
    const r = await req('POST', '/api/consultas/5/prontuario', {
        anamnese: 'Sem apetite', diagnostico: 'Gastrite',
    });
    assert.equal(r.status, 201);
    const chamada = pool.chamadas.at(-1);
    assert.match(chamada.sql, /ON CONFLICT \(consulta_id\) DO UPDATE/);
});

test('erro de unicidade do banco vira 409 sem vazar detalhes internos', async () => {
    const poolErro = criarPoolFalso({ erro: Object.assign(new Error('duplicate key value violates unique constraint "uq_cliente_cpf"'), { code: '23505' }) });
    const srv = createApp(poolErro, { jwtSecret: 'segredo-de-teste' }).listen(0);
    await new Promise((resolve) => srv.once('listening', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/clientes`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${assinarToken({ sub: 1, nome: 'Teste', email: 't@t.com' }, 'segredo-de-teste', 3600)}`,
            },
            body: JSON.stringify({ nome: 'Ana', cpf: '12345678901', email: 'a@e.com', telefone: '1' }),
        });
        const json = await res.json();
        assert.equal(res.status, 409);
        assert.doesNotMatch(json.error, /uq_cliente_cpf|duplicate key/);
    } finally {
        srv.close();
    }
});

test('banco inacessível: health devolve 503', async () => {
    const poolErro = criarPoolFalso({ erro: new Error('connect ECONNREFUSED') });
    const srv = createApp(poolErro, { jwtSecret: 'segredo-de-teste' }).listen(0);
    await new Promise((resolve) => srv.once('listening', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/health`);
        assert.equal(res.status, 503);
    } finally {
        srv.close();
    }
});

// --- Autenticação ---

test('rota protegida sem token devolve 401', async () => {
    const r = await req('GET', '/api/clientes', undefined, null);
    assert.equal(r.status, 401);
});

test('token inválido devolve 401', async () => {
    const r = await req('GET', '/api/clientes', undefined, 'token.inventado.aqui');
    assert.equal(r.status, 401);
});

test('health continua público sem token', async () => {
    const r = await req('GET', '/api/health', undefined, null);
    assert.equal(r.status, 200);
});

test('login com senha errada devolve 401 genérico', async () => {
    const r = await req('POST', '/api/auth/login',
        { email: 'admin@teste.com', senha: 'senha-errada' }, null);
    assert.equal(r.status, 401);
    assert.match(r.json.error, /incorretos/);
});

test('login correto devolve token e /me identifica o utilizador', async () => {
    const login = await req('POST', '/api/auth/login',
        { email: 'admin@teste.com', senha: 'senha-de-teste-123' }, null);
    assert.equal(login.status, 200);
    assert.ok(login.json.token);
    const me = await req('GET', '/api/auth/me', undefined, login.json.token);
    assert.equal(me.status, 200);
    assert.equal(me.json.usuario.email, 'admin@teste.com');
});

test('segundo registo é recusado (registo fechado após bootstrap)', async () => {
    const r = await req('POST', '/api/auth/register',
        { nome: 'Estranho', email: 'estranho@teste.com', senha: 'senha-de-teste-456' }, null);
    assert.equal(r.status, 403);
});

test('registo com senha curta devolve 400', async () => {
    const r = await req('POST', '/api/auth/register',
        { nome: 'Curto', email: 'curto@teste.com', senha: '123' }, null);
    assert.equal(r.status, 400);
});

test('senha nunca é guardada em texto simples', () => {
    assert.equal(pool.usuarios.length, 1);
    assert.match(pool.usuarios[0].senha_hash, /^scrypt\$/);
    assert.doesNotMatch(pool.usuarios[0].senha_hash, /senha-de-teste/);
});
