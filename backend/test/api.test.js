// Testes da API com pool falso injetável (sem PostgreSQL).
// Cobrem validação, 404, mapeamento de erros do banco e o upsert
// do prontuário. A integração real com PostgreSQL continua a
// precisar de um banco com schema.sql/triggers.sql/views.sql/seeds.sql.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');

// Pool falso: responde conforme o SQL recebido e regista as chamadas.
function criarPoolFalso(comportamento = {}) {
    const chamadas = [];
    return {
        chamadas,
        async query(sql, params = []) {
            chamadas.push({ sql, params });
            if (comportamento.erro) throw comportamento.erro;
            if (/SELECT 1/.test(sql)) return { rows: [{ '?column?': 1 }] };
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

before(async () => {
    pool = criarPoolFalso();
    server = createApp(pool).listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function req(metodo, caminho, corpo) {
    const res = await fetch(base + caminho, {
        method: metodo,
        headers: { 'Content-Type': 'application/json' },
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
    const srv = createApp(poolErro).listen(0);
    await new Promise((resolve) => srv.once('listening', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/clientes`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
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
    const srv = createApp(poolErro).listen(0);
    await new Promise((resolve) => srv.once('listening', resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/health`);
        assert.equal(res.status, 503);
    } finally {
        srv.close();
    }
});
