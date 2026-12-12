// Teste de integração com PostgreSQL real (PGlite — Postgres em WASM,
// devDependency). Aplica schema/triggers/views/seeds e exercita a API
// completa com autenticação e histórico/vacinas. Se o PGlite não
// estiver instalado, o teste é saltado (npm install instala-o).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createApp } = require('../server');
const { garantirUtilizadores } = require('../auth');

let db;
let server;
let base;
let token;
let disponivel = true;

before(async () => {
    let PGlite;
    try {
        ({ PGlite } = await import('@electric-sql/pglite'));
    } catch {
        disponivel = false;
        return;
    }
    db = new PGlite();
    await db.waitReady;
    const pool = {
        async query(sql, params) {
            if (params && params.length > 0) {
                const r = await db.query(sql, params);
                return { rows: r.rows };
            }
            const resultados = await db.exec(sql);
            const ultimo = resultados[resultados.length - 1];
            return { rows: ultimo ? ultimo.rows : [] };
        },
    };
    for (const ficheiro of ['schema.sql', 'triggers.sql', 'views.sql', 'seeds.sql']) {
        await pool.query(fs.readFileSync(path.join(__dirname, '..', ficheiro), 'utf8'));
    }
    await garantirUtilizadores(pool, {
        ADMIN_NOME: 'Admin Teste',
        ADMIN_EMAIL: 'admin@teste.com',
        ADMIN_PASSWORD: 'senha-de-teste-123',
    });
    server = createApp(pool, { jwtSecret: 'segredo-de-teste' }).listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) server.close();
    if (db) await db.close();
});

async function req(metodo, caminho, corpo, comToken = true) {
    const headers = { 'Content-Type': 'application/json' };
    if (comToken && token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + caminho, {
        method: metodo, headers,
        body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
}

test('integração PostgreSQL real: setup, auth, histórico e vacinas', async (t) => {
    if (!disponivel) return t.skip('@electric-sql/pglite não instalado');

    let r = await req('GET', '/api/health', undefined, false);
    assert.equal(r.status, 200);

    r = await req('GET', '/api/clientes', undefined, false);
    assert.equal(r.status, 401, 'sem token bloqueia');

    r = await req('POST', '/api/auth/login',
        { email: 'admin@teste.com', senha: 'senha-de-teste-123' }, false);
    assert.equal(r.status, 200, 'login do admin criado via env');
    token = r.json.token;

    r = await req('GET', '/api/pets');
    assert.equal(r.status, 200);
    assert.ok(r.json.length > 0, 'pets das seeds');
    const pet = r.json[0];

    r = await req('GET', '/api/medicos');
    const medico = r.json[0];
    assert.ok(medico);

    r = await req('POST', `/api/pets/${pet.id}/vacinas`, {
        medico_id: medico.id, nome_vacina: 'Vacina Teste Integração',
        fabricante: 'Lab Teste', lote: 'L-001',
        data_aplicacao: '2026-12-12', data_reforco: '2027-12-12',
    });
    assert.equal(r.status, 201);

    r = await req('GET', `/api/pets/${pet.id}/historico`);
    assert.equal(r.status, 200);
    assert.ok(r.json.vacinas.some((v) => v.nome_vacina === 'Vacina Teste Integração'));
    assert.ok(Array.isArray(r.json.consultas));

    r = await req('GET', '/api/faturamento');
    assert.equal(r.status, 200, 'view de faturamento responde');
});
