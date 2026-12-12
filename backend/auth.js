// auth.js — autenticação simples e funcional, sem dependências novas.
//
// - Senhas guardadas com scrypt (crypto do Node) + salt aleatório.
// - Sessão por JWT HS256 assinado com JWT_SECRET (crypto HMAC).
// - Tabela clinica.usuarios criada de forma idempotente no arranque
//   e pelo script de setup; nenhum utilizador fictício é semeado.
// - Registo: aberto apenas para o PRIMEIRO utilizador (bootstrap) ou
//   quando AUTH_ALLOW_REGISTER=true. Assim, expor a API não permite
//   que estranhos criem contas.
// - Admin inicial opcional via ADMIN_EMAIL/ADMIN_PASSWORD no .env:
//   criado no arranque se ainda não existir. Remova a senha do .env
//   depois do primeiro arranque.
// - Logout: o JWT é stateless; o cliente apaga o token. Tokens têm
//   validade de 12h (AUTH_TOKEN_TTL_HORAS).
const crypto = require('crypto');

const SQL_TABELA_USUARIOS = `
CREATE SCHEMA IF NOT EXISTS clinica;
CREATE TABLE IF NOT EXISTS clinica.usuarios (
    id         SERIAL PRIMARY KEY,
    nome       VARCHAR(150) NOT NULL,
    email      VARCHAR(200) NOT NULL,
    senha_hash TEXT NOT NULL,
    criado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_usuario_email UNIQUE (email)
);`;

// --- Senhas (scrypt) ---
function hashSenha(senha) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(senha, salt, 64);
    return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verificarSenha(senha, guardado) {
    try {
        const [alg, saltB64, hashB64] = String(guardado).split('$');
        if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
        const esperado = Buffer.from(hashB64, 'base64');
        const calculado = crypto.scryptSync(senha, Buffer.from(saltB64, 'base64'), esperado.length);
        return crypto.timingSafeEqual(calculado, esperado);
    } catch {
        return false;
    }
}

// --- JWT HS256 (implementação mínima, só o que usamos) ---
const b64url = (buf) => Buffer.from(buf).toString('base64url');

function assinarToken(payload, segredo, ttlSegundos) {
    const agora = Math.floor(Date.now() / 1000);
    const cabecalho = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const corpo = b64url(JSON.stringify({ ...payload, iat: agora, exp: agora + ttlSegundos }));
    const assinatura = crypto.createHmac('sha256', segredo).update(`${cabecalho}.${corpo}`).digest('base64url');
    return `${cabecalho}.${corpo}.${assinatura}`;
}

function verificarToken(token, segredo) {
    try {
        const [cabecalho, corpo, assinatura] = String(token).split('.');
        if (!cabecalho || !corpo || !assinatura) return null;
        const esperada = crypto.createHmac('sha256', segredo).update(`${cabecalho}.${corpo}`).digest('base64url');
        const a = Buffer.from(assinatura);
        const b = Buffer.from(esperada);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
        const payload = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8'));
        if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
        return payload;
    } catch {
        return null;
    }
}

function segredoJwt(env = process.env) {
    if (env.JWT_SECRET) return env.JWT_SECRET;
    // Sem JWT_SECRET, gera um segredo efémero: funciona, mas as sessões
    // caem a cada reinício do servidor. Defina JWT_SECRET no .env.
    console.warn('AVISO: JWT_SECRET não definido — a usar segredo efémero (sessões caem ao reiniciar). Defina JWT_SECRET no .env.');
    return crypto.randomBytes(32).toString('hex');
}

// --- Limite de tentativas de login (em memória, por IP+email) ---
function criarLimitadorLogin({ maxTentativas = 5, janelaMs = 15 * 60 * 1000 } = {}) {
    const tentativas = new Map();
    return {
        bloqueado(chave) {
            const registo = tentativas.get(chave);
            if (!registo) return false;
            if (Date.now() - registo.desde > janelaMs) { tentativas.delete(chave); return false; }
            return registo.contagem >= maxTentativas;
        },
        falhou(chave) {
            const agora = Date.now();
            const registo = tentativas.get(chave);
            if (!registo || agora - registo.desde > janelaMs) {
                tentativas.set(chave, { contagem: 1, desde: agora });
            } else {
                registo.contagem += 1;
            }
        },
        sucesso(chave) { tentativas.delete(chave); },
    };
}

const emailValido = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '');

// Middleware: exige Authorization: Bearer <token> válido.
function exigirAutenticacao(segredo) {
    return (req, res, next) => {
        const cabecalho = req.headers.authorization || '';
        const token = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7) : null;
        const payload = token ? verificarToken(token, segredo) : null;
        if (!payload) {
            return res.status(401).json({ error: 'Não autenticado. Faça login para continuar.' });
        }
        req.usuario = { id: payload.sub, nome: payload.nome, email: payload.email };
        return next();
    };
}

// Regista as rotas /api/auth/* na app. Devolve o middleware de proteção.
function registarRotasAuth(app, pool, opcoes = {}) {
    const env = opcoes.env || process.env;
    const segredo = opcoes.jwtSecret || segredoJwt(env);
    const ttlSegundos = parseInt(env.AUTH_TOKEN_TTL_HORAS || '12', 10) * 3600;
    const limitador = criarLimitadorLogin();
    const erroServidor = opcoes.erroServidor || ((res, err) => {
        console.error('Erro de autenticação:', err);
        return res.status(500).json({ error: 'Erro interno do servidor' });
    });

    const emitirSessao = (res, usuario, status = 200) => {
        const token = assinarToken(
            { sub: usuario.id, nome: usuario.nome, email: usuario.email }, segredo, ttlSegundos,
        );
        return res.status(status).json({
            token,
            usuario: { id: usuario.id, nome: usuario.nome, email: usuario.email },
        });
    };

    app.post('/api/auth/register', async (req, res) => {
        try {
            const { nome, email, senha } = req.body || {};
            if (!nome || !String(nome).trim()) return res.status(400).json({ error: 'Nome é obrigatório.' });
            if (!emailValido(email)) return res.status(400).json({ error: 'E-mail inválido.' });
            if (!senha || String(senha).length < 8) {
                return res.status(400).json({ error: 'A senha deve ter pelo menos 8 caracteres.' });
            }
            const emailNorm = String(email).trim().toLowerCase();

            if (env.AUTH_ALLOW_REGISTER !== 'true') {
                const existentes = await pool.query('SELECT COUNT(*)::int AS total FROM clinica.usuarios');
                if (existentes.rows[0].total > 0) {
                    return res.status(403).json({
                        error: 'Registo fechado: já existe um utilizador. Peça acesso ao administrador ou defina AUTH_ALLOW_REGISTER=true no servidor.',
                    });
                }
            }

            const result = await pool.query(
                `INSERT INTO clinica.usuarios (nome, email, senha_hash) VALUES ($1, $2, $3)
                 RETURNING id, nome, email`,
                [String(nome).trim(), emailNorm, hashSenha(String(senha))],
            );
            return emitirSessao(res, result.rows[0], 201);
        } catch (err) {
            if (err && err.code === '23505') {
                return res.status(409).json({ error: 'Já existe uma conta com este e-mail.' });
            }
            return erroServidor(res, err, 'Erro ao registar utilizador:');
        }
    });

    app.post('/api/auth/login', async (req, res) => {
        try {
            const { email, senha } = req.body || {};
            if (!emailValido(email) || !senha) {
                return res.status(400).json({ error: 'Informe e-mail e senha.' });
            }
            const emailNorm = String(email).trim().toLowerCase();
            const chave = `${req.ip || 'sem-ip'}|${emailNorm}`;
            if (limitador.bloqueado(chave)) {
                return res.status(429).json({ error: 'Demasiadas tentativas falhadas. Aguarde 15 minutos e tente de novo.' });
            }
            const result = await pool.query(
                'SELECT id, nome, email, senha_hash FROM clinica.usuarios WHERE email = $1', [emailNorm],
            );
            const usuario = result.rows[0];
            // Mensagem genérica: não revela se o e-mail existe.
            if (!usuario || !verificarSenha(String(senha), usuario.senha_hash)) {
                limitador.falhou(chave);
                return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
            }
            limitador.sucesso(chave);
            return emitirSessao(res, usuario);
        } catch (err) {
            return erroServidor(res, err, 'Erro ao fazer login:');
        }
    });

    // JWT stateless: o logout efetivo é o cliente apagar o token.
    app.post('/api/auth/logout', (req, res) => res.json({ ok: true }));

    app.get('/api/auth/me', exigirAutenticacao(segredo), (req, res) => {
        res.json({ usuario: req.usuario });
    });

    return exigirAutenticacao(segredo);
}

// Cria a tabela de utilizadores (idempotente) e o admin inicial via env.
async function garantirUtilizadores(pool, env = process.env) {
    await pool.query(SQL_TABELA_USUARIOS);
    if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
        if (!emailValido(env.ADMIN_EMAIL)) throw new Error('ADMIN_EMAIL inválido.');
        if (String(env.ADMIN_PASSWORD).length < 8) throw new Error('ADMIN_PASSWORD deve ter pelo menos 8 caracteres.');
        const result = await pool.query(
            `INSERT INTO clinica.usuarios (nome, email, senha_hash) VALUES ($1, $2, $3)
             ON CONFLICT (email) DO NOTHING RETURNING id`,
            [env.ADMIN_NOME || 'Administrador', String(env.ADMIN_EMAIL).trim().toLowerCase(),
             hashSenha(String(env.ADMIN_PASSWORD))],
        );
        if (result.rows.length > 0) {
            console.log(`Utilizador administrador criado (${env.ADMIN_EMAIL}). Remova ADMIN_PASSWORD do .env.`);
        }
    }
}

module.exports = {
    SQL_TABELA_USUARIOS,
    hashSenha,
    verificarSenha,
    assinarToken,
    verificarToken,
    criarLimitadorLogin,
    exigirAutenticacao,
    registarRotasAuth,
    garantirUtilizadores,
};
