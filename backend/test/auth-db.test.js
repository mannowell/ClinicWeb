// Testes unitários de auth.js (hash/JWT/limitador) e db.js
// (configuração da ligação, incluindo DATABASE_URL com SSL).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    hashSenha, verificarSenha, assinarToken, verificarToken, criarLimitadorLogin,
} = require('../auth');
const { configuracaoPool, descreverLigacao } = require('../db');

test('hashSenha/verificarSenha: aceita a certa, rejeita a errada', () => {
    const hash = hashSenha('minha-senha-secreta');
    assert.match(hash, /^scrypt\$/);
    assert.ok(verificarSenha('minha-senha-secreta', hash));
    assert.equal(verificarSenha('outra-senha', hash), false);
    assert.equal(verificarSenha('minha-senha-secreta', 'lixo'), false);
});

test('JWT: token válido verifica; adulterado ou expirado não', () => {
    const token = assinarToken({ sub: 1, email: 'a@b.com' }, 'segredo', 3600);
    const payload = verificarToken(token, 'segredo');
    assert.equal(payload.sub, 1);
    assert.equal(verificarToken(token, 'segredo-errado'), null);
    assert.equal(verificarToken(token + 'x', 'segredo'), null);
    const expirado = assinarToken({ sub: 1 }, 'segredo', -10);
    assert.equal(verificarToken(expirado, 'segredo'), null);
});

test('limitador de login bloqueia após 5 falhas e liberta no sucesso', () => {
    const limitador = criarLimitadorLogin();
    for (let i = 0; i < 5; i++) limitador.falhou('ip|a@b.com');
    assert.ok(limitador.bloqueado('ip|a@b.com'));
    assert.equal(limitador.bloqueado('ip|outro@b.com'), false);
    limitador.sucesso('ip|a@b.com');
    assert.equal(limitador.bloqueado('ip|a@b.com'), false);
});

test('DATABASE_URL do Supabase ativa SSL', () => {
    const cfg = configuracaoPool({
        DATABASE_URL: 'postgresql://postgres.proj:senha@aws-0-sa-east-1.pooler.supabase.com:6543/postgres',
    });
    assert.ok(cfg.ssl);
    assert.equal(cfg.ssl.rejectUnauthorized, false);
});

test('DATABASE_URL do Neon com sslmode=require ativa SSL', () => {
    const cfg = configuracaoPool({
        DATABASE_URL: 'postgresql://user:senha@ep-exemplo.sa-east-1.aws.neon.tech/base?sslmode=require',
    });
    assert.ok(cfg.ssl);
});

test('DATABASE_URL local sem sslmode fica sem SSL', () => {
    const cfg = configuracaoPool({ DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/veterinaria' });
    assert.equal(cfg.ssl, false);
});

test('sslmode=disable desliga SSL mesmo na nuvem', () => {
    const cfg = configuracaoPool({
        DATABASE_URL: 'postgresql://user:senha@ep-exemplo.aws.neon.tech/base?sslmode=disable',
    });
    assert.equal(cfg.ssl, false);
});

test('DATABASE_URL inválida lança erro claro', () => {
    assert.throws(() => configuracaoPool({ DATABASE_URL: 'nao-e-url' }), /DATABASE_URL inválida/);
    assert.throws(() => configuracaoPool({ DATABASE_URL: 'mysql://host/base' }), /postgresql/);
});

test('sem DATABASE_URL usa variáveis DB_* locais', () => {
    const cfg = configuracaoPool({ DB_HOST: 'db.local', DB_NAME: 'clinica', DB_PORT: '5433' });
    assert.equal(cfg.host, 'db.local');
    assert.equal(cfg.database, 'clinica');
    assert.equal(cfg.port, 5433);
    assert.equal(cfg.ssl, false);
});

test('descreverLigacao nunca inclui a senha', () => {
    const descricao = descreverLigacao({
        DATABASE_URL: 'postgresql://user:senha-super-secreta@host.exemplo.com:5432/base',
    });
    assert.doesNotMatch(descricao, /senha-super-secreta/);
    assert.match(descricao, /host\.exemplo\.com/);
});
