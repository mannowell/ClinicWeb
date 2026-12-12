// server.js — VetAdmin API (Express + PostgreSQL)
//
// Autenticação: todas as rotas /api/* exigem login (JWT), exceto
// /api/health e /api/auth/*. Ver auth.js e o README.
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { criarPool, descreverLigacao } = require('./db');
const { registarRotasAuth, garantirUtilizadores } = require('./auth');

// Carrega o .env (raiz do projeto ou backend/) sem dependência extra.
// process.loadEnvFile existe no Node 20.6+; em versões antigas, as
// variáveis têm de vir do ambiente.
for (const envPath of [path.join(__dirname, '..', '.env'), path.join(__dirname, '.env')]) {
    if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
        process.loadEnvFile(envPath);
        break;
    }
}

const STATUS_CONSULTA = ['agendado', 'em_atendimento', 'concluido', 'cancelado', 'nao_compareceu'];

// --- Helpers de validação/erro ---
const vazio = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const ouNull = (v) => (vazio(v) ? null : v);

function erroValidacao(res, mensagem) {
    return res.status(400).json({ error: mensagem });
}

// Não vaza detalhes internos (err.message) para o cliente; regista no servidor.
// Mapeia códigos conhecidos do PostgreSQL para respostas úteis e seguras.
function erroServidor(res, err, contexto) {
    console.error(contexto || 'Erro:', err);
    if (err && err.code === '23505') {
        return res.status(409).json({ error: 'Registro duplicado: já existe um registro com este valor único (ex.: CPF, e-mail, CRMV ou microchip).' });
    }
    if (err && err.code === '23503') {
        return res.status(400).json({ error: 'Referência inválida: o registro relacionado não existe.' });
    }
    if (err && (err.code === '23514' || err.code === '23502' || err.code === '22P02' || err.code === '22007')) {
        return res.status(400).json({ error: 'Dados inválidos: verifique os campos obrigatórios e os formatos enviados.' });
    }
    return res.status(500).json({ error: 'Erro interno do servidor' });
}

function idValido(req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        erroValidacao(res, 'ID inválido.');
        return null;
    }
    return id;
}

function camposObrigatorios(res, body, campos) {
    const faltando = campos.filter((c) => vazio(body[c]));
    if (faltando.length > 0) {
        erroValidacao(res, `Campos obrigatórios em falta: ${faltando.join(', ')}.`);
        return false;
    }
    return true;
}

function descontoValido(res, desconto) {
    if (vazio(desconto)) return true;
    const d = Number(desconto);
    if (!Number.isFinite(d) || d < 0 || d > 100) {
        erroValidacao(res, 'desconto_pct deve ser um número entre 0 e 100.');
        return false;
    }
    return true;
}

function createApp(pool, opcoes = {}) {
    const app = express();

    // FRONTEND_ORIGIN aceita lista separada por vírgulas.
    // Abrir o frontend via file:// não funciona (origem "null"); sirva-o
    // por HTTP (ex.: Live Server em http://localhost:5500).
    const origens = (process.env.FRONTEND_ORIGIN || 'http://localhost:5500,http://127.0.0.1:5500')
        .split(',').map((o) => o.trim()).filter(Boolean);
    app.use(cors({ origin: origens }));
    app.use(express.json({ limit: '100kb' }));

    // --- SAÚDE (pública, para monitorização) ---
    app.get('/api/health', async (req, res) => {
        try {
            await pool.query('SELECT 1');
            res.json({ status: 'ok', database: 'ok' });
        } catch (err) {
            console.error('Health check: banco inacessível:', err.message);
            res.status(503).json({ status: 'degraded', database: 'unavailable' });
        }
    });

    // --- AUTENTICAÇÃO ---
    // /api/auth/register|login|logout|me; tudo o resto em /api/*
    // passa a exigir Authorization: Bearer <token>.
    const exigirAutenticacao = registarRotasAuth(app, pool, { ...opcoes, erroServidor });
    app.use('/api', exigirAutenticacao);

    // Endpoint para o Gráfico de Faturamento (Consumindo sua View)
    app.get('/api/faturamento', async (req, res) => {
        try {
            const result = await pool.query('SELECT mes_ano, receita_liquida FROM clinica.vw_faturamento_mensal_por_especialidade ORDER BY mes_referencia ASC');
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar faturamento:'); }
    });

    // --- CONSULTAS (LISTAGEM) ---
    // Filtros: ?status=agendado | ?data=hoje | ?data=AAAA-MM-DD
    app.get('/api/consultas', async (req, res) => {
        try {
            const { status, data } = req.query;
            if (status && status !== 'todos' && !STATUS_CONSULTA.includes(status)) {
                return erroValidacao(res, `Status inválido. Valores aceitos: ${STATUS_CONSULTA.join(', ')}.`);
            }
            let query = `
                SELECT
                    c.id, c.pet_id, c.medico_id, c.servico_id,
                    c.data_hora, c.status, c.motivo, c.observacoes,
                    c.desconto_pct, c.valor_cobrado,
                    p.nome as pet_nome,
                    cl.nome as tutor_nome,
                    m.nome as medico_nome,
                    s.nome as servico_nome,
                    s.duracao_min,
                    s.valor_base,
                    COALESCE(c.valor_cobrado, (s.valor_base * (1 - COALESCE(c.desconto_pct, 0)/100.0))) as valor_calculado
                FROM clinica.consultas c
                JOIN clinica.pets p ON c.pet_id = p.id
                JOIN clinica.clientes cl ON p.cliente_id = cl.id
                JOIN clinica.medicos m ON c.medico_id = m.id
                JOIN clinica.servicos s ON c.servico_id = s.id
            `;
            const values = [];
            const condicoes = [];
            if (status && status !== 'todos') {
                values.push(status);
                condicoes.push(`c.status = $${values.length}`);
            }
            if (data === 'hoje') {
                condicoes.push('c.data_hora::date = CURRENT_DATE');
            } else if (data) {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) {
                    return erroValidacao(res, 'Parâmetro data deve ser "hoje" ou AAAA-MM-DD.');
                }
                values.push(data);
                condicoes.push(`c.data_hora::date = $${values.length}::date`);
            }
            if (condicoes.length > 0) query += ` WHERE ${condicoes.join(' AND ')}`;
            query += ` ORDER BY c.data_hora DESC`;

            const result = await pool.query(query, values);
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar consultas:'); }
    });

    // --- SUPORTE / CONFIGURAÇÃO (CRUD) ---
    app.get('/api/medicos', async (req, res) => {
        try {
            const result = await pool.query('SELECT m.*, e.nome as especialidade_nome FROM clinica.medicos m JOIN clinica.especialidades e ON m.especialidade_id = e.id ORDER BY m.nome');
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar médicos:'); }
    });

    app.post('/api/medicos', async (req, res) => {
        try {
            const { especialidade_id, nome, crmv, email, telefone } = req.body || {};
            if (!camposObrigatorios(res, req.body || {}, ['especialidade_id', 'nome', 'crmv', 'email'])) return;
            const result = await pool.query(
                `INSERT INTO clinica.medicos (especialidade_id, nome, crmv, email, telefone) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
                [especialidade_id, nome, crmv, ouNull(email), ouNull(telefone)]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao criar médico:'); }
    });

    app.put('/api/medicos/:id', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const { especialidade_id, nome, crmv, email, telefone, ativo } = req.body || {};
            const result = await pool.query(
                `UPDATE clinica.medicos SET
                    especialidade_id = COALESCE($1, especialidade_id),
                    nome = COALESCE($2, nome),
                    crmv = COALESCE($3, crmv),
                    email = $4, telefone = $5,
                    ativo = COALESCE($6, ativo)
                 WHERE id = $7 RETURNING *`,
                [ouNull(especialidade_id), ouNull(nome), ouNull(crmv), ouNull(email), ouNull(telefone),
                 typeof ativo === 'boolean' ? ativo : null, id]
            );
            if (result.rows.length === 0) return res.status(404).json({ error: 'Médico não encontrado.' });
            res.json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao atualizar médico:'); }
    });

    app.get('/api/servicos', async (req, res) => {
        try {
            const result = await pool.query('SELECT * FROM clinica.servicos ORDER BY nome');
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar serviços:'); }
    });

    app.post('/api/servicos', async (req, res) => {
        try {
            const { nome, descricao, valor_base, duracao_min } = req.body || {};
            if (!camposObrigatorios(res, req.body || {}, ['nome', 'valor_base', 'duracao_min'])) return;
            const result = await pool.query(
                `INSERT INTO clinica.servicos (nome, descricao, valor_base, duracao_min) VALUES ($1, $2, $3, $4) RETURNING *`,
                [nome, ouNull(descricao), valor_base, duracao_min]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao criar serviço:'); }
    });

    app.put('/api/servicos/:id', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const { nome, descricao, valor_base, duracao_min, ativo } = req.body || {};
            const result = await pool.query(
                `UPDATE clinica.servicos SET
                    nome = COALESCE($1, nome),
                    descricao = $2,
                    valor_base = COALESCE($3, valor_base),
                    duracao_min = COALESCE($4, duracao_min),
                    ativo = COALESCE($5, ativo)
                 WHERE id = $6 RETURNING *`,
                [ouNull(nome), ouNull(descricao), ouNull(valor_base), ouNull(duracao_min),
                 typeof ativo === 'boolean' ? ativo : null, id]
            );
            if (result.rows.length === 0) return res.status(404).json({ error: 'Serviço não encontrado.' });
            res.json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao atualizar serviço:'); }
    });

    app.get('/api/especies', async (req, res) => {
        try {
            const result = await pool.query('SELECT id, nome FROM clinica.especies ORDER BY nome');
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar espécies:'); }
    });

    app.get('/api/especialidades', async (req, res) => {
        try {
            const result = await pool.query('SELECT id, nome FROM clinica.especialidades ORDER BY nome');
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar especialidades:'); }
    });

    app.get('/api/racas', async (req, res) => {
        try {
            const { especie_id } = req.query;
            let query = 'SELECT id, nome, especie_id FROM clinica.racas';
            const params = [];
            if (especie_id) {
                if (!/^\d+$/.test(especie_id)) return erroValidacao(res, 'especie_id deve ser um número inteiro.');
                query += ' WHERE especie_id = $1';
                params.push(especie_id);
            }
            query += ' ORDER BY nome';
            const result = await pool.query(query, params);
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar raças:'); }
    });

    // Endpoint para Estatísticas do Dashboard
    app.get('/api/stats', async (req, res) => {
        try {
            const stats = await pool.query(`
                SELECT
                    (SELECT COUNT(*) FROM clinica.pets) as total_pets,
                    (SELECT COUNT(*) FROM clinica.clientes WHERE ativo) as total_clientes,
                    (SELECT COUNT(*) FROM clinica.consultas WHERE status = 'agendado') as total_agendados,
                    (SELECT COUNT(*) FROM clinica.consultas WHERE data_hora::date = CURRENT_DATE) as consultas_hoje
            `);
            res.json(stats.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar estatísticas:'); }
    });

    // Endpoint para Listagem de Pets
    app.get('/api/pets', async (req, res) => {
        try {
            const result = await pool.query(`
                SELECT p.*, c.nome as tutor_nome, e.nome as especie_nome, r.nome as raca_nome
                FROM clinica.pets p
                JOIN clinica.clientes c ON p.cliente_id = c.id
                JOIN clinica.especies e ON p.especie_id = e.id
                LEFT JOIN clinica.racas r ON p.raca_id = r.id
                ORDER BY p.nome ASC
            `);
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar pets:'); }
    });

    // Endpoint para Listagem de Clientes
    app.get('/api/clientes', async (req, res) => {
        try {
            const result = await pool.query('SELECT * FROM clinica.clientes ORDER BY nome ASC');
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar clientes:'); }
    });

    // --- CLIENTES CRUD ---
    app.post('/api/clientes', async (req, res) => {
        try {
            const body = req.body || {};
            if (!camposObrigatorios(res, body, ['nome', 'cpf', 'email', 'telefone'])) return;
            // Normalização para o Banco (3NF strict constraints)
            const cpf = String(body.cpf).replace(/\D/g, ''); // Apenas números
            if (!/^\d{11}$/.test(cpf)) {
                return erroValidacao(res, 'CPF inválido: deve ter 11 dígitos.');
            }
            const estado = vazio(body.estado) ? null : String(body.estado).toUpperCase().trim();
            if (estado !== null && !/^[A-Z]{2}$/.test(estado)) {
                return erroValidacao(res, 'Estado inválido: use a UF com 2 letras (ex.: SP).');
            }
            const cep = vazio(body.cep) ? null : String(body.cep).replace(/\D/g, '');
            if (cep !== null && !/^\d{8}$/.test(cep)) {
                return erroValidacao(res, 'CEP inválido: deve ter 8 dígitos.');
            }
            const result = await pool.query(
                `INSERT INTO clinica.clientes (nome, cpf, email, telefone, logradouro, numero, bairro, cidade, estado, cep)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
                [body.nome, cpf, body.email, body.telefone, ouNull(body.logradouro), ouNull(body.numero),
                 ouNull(body.bairro), ouNull(body.cidade), estado, cep]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao inserir cliente:'); }
    });

    app.put('/api/clientes/:id', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const { nome, email, telefone, logradouro, numero, bairro, cidade, estado, cep, ativo } = req.body || {};
            const estadoNorm = vazio(estado) ? null : String(estado).toUpperCase().trim();
            if (estadoNorm !== null && !/^[A-Z]{2}$/.test(estadoNorm)) {
                return erroValidacao(res, 'Estado inválido: use a UF com 2 letras (ex.: SP).');
            }
            const cepNorm = vazio(cep) ? null : String(cep).replace(/\D/g, '');
            if (cepNorm !== null && !/^\d{8}$/.test(cepNorm)) {
                return erroValidacao(res, 'CEP inválido: deve ter 8 dígitos.');
            }
            const result = await pool.query(
                `UPDATE clinica.clientes SET
                    nome = COALESCE($1, nome),
                    email = COALESCE($2, email),
                    telefone = COALESCE($3, telefone),
                    logradouro = COALESCE($4, logradouro),
                    numero = COALESCE($5, numero),
                    bairro = COALESCE($6, bairro),
                    cidade = COALESCE($7, cidade),
                    estado = COALESCE($8, estado),
                    cep = COALESCE($9, cep),
                    ativo = COALESCE($10, ativo)
                 WHERE id = $11 RETURNING *`,
                [ouNull(nome), ouNull(email), ouNull(telefone), ouNull(logradouro), ouNull(numero),
                 ouNull(bairro), ouNull(cidade), estadoNorm, cepNorm,
                 typeof ativo === 'boolean' ? ativo : null, id]
            );
            if (result.rows.length === 0) return res.status(404).json({ error: 'Cliente não encontrado.' });
            res.json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao atualizar cliente:'); }
    });

    // --- PETS CRUD ---
    app.post('/api/pets', async (req, res) => {
        try {
            const body = req.body || {};
            if (!camposObrigatorios(res, body, ['cliente_id', 'especie_id', 'nome', 'sexo'])) return;
            if (!vazio(body.sexo) && !['M', 'F'].includes(body.sexo)) {
                return erroValidacao(res, 'Sexo inválido: use "M" ou "F".');
            }
            const result = await pool.query(
                `INSERT INTO clinica.pets (cliente_id, especie_id, raca_id, nome, data_nascimento, sexo, peso_kg, cor_pelagem, microchip)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
                [body.cliente_id, body.especie_id, ouNull(body.raca_id), body.nome,
                 ouNull(body.data_nascimento), ouNull(body.sexo), ouNull(body.peso_kg),
                 ouNull(body.cor_pelagem), ouNull(body.microchip)]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao criar pet:'); }
    });

    app.put('/api/pets/:id', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const { nome, peso_kg, cor_pelagem, microchip, data_nascimento, ativo } = req.body || {};
            const result = await pool.query(
                `UPDATE clinica.pets SET
                    nome = COALESCE($1, nome),
                    peso_kg = COALESCE($2, peso_kg),
                    cor_pelagem = COALESCE($3, cor_pelagem),
                    microchip = COALESCE($4, microchip),
                    data_nascimento = COALESCE($5, data_nascimento),
                    ativo = COALESCE($6, ativo)
                 WHERE id = $7 RETURNING *`,
                [ouNull(nome), ouNull(peso_kg), ouNull(cor_pelagem), ouNull(microchip),
                 ouNull(data_nascimento), typeof ativo === 'boolean' ? ativo : null, id]
            );
            if (result.rows.length === 0) return res.status(404).json({ error: 'Pet não encontrado.' });
            res.json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao atualizar pet:'); }
    });

    // --- CONSULTAS CRUD ---
    app.post('/api/consultas', async (req, res) => {
        try {
            const body = req.body || {};
            if (!camposObrigatorios(res, body, ['pet_id', 'medico_id', 'servico_id', 'data_hora', 'motivo'])) return;
            if (!descontoValido(res, body.desconto_pct)) return;
            const result = await pool.query(
                `INSERT INTO clinica.consultas (pet_id, medico_id, servico_id, data_hora, status, motivo, desconto_pct)
                 VALUES ($1, $2, $3, $4, 'agendado', $5, $6) RETURNING *`,
                [body.pet_id, body.medico_id, body.servico_id, body.data_hora, body.motivo,
                 vazio(body.desconto_pct) ? 0 : Number(body.desconto_pct)]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao criar consulta:'); }
    });

    app.put('/api/consultas/:id', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const { pet_id, medico_id, servico_id, data_hora, motivo, status, observacoes, desconto_pct } = req.body || {};
            if (!vazio(status) && !STATUS_CONSULTA.includes(status)) {
                return erroValidacao(res, `Status inválido. Valores aceitos: ${STATUS_CONSULTA.join(', ')}.`);
            }
            if (!descontoValido(res, desconto_pct)) return;

            // Ao concluir, regista o valor cobrado (auditoria financeira).
            let valor_cobrado = null;
            if (status === 'concluido') {
                const current = await pool.query(
                    `SELECT s.valor_base, c.desconto_pct FROM clinica.consultas c
                     JOIN clinica.servicos s ON c.servico_id = COALESCE($2, c.servico_id)
                     WHERE c.id = $1`, [id, ouNull(servico_id)]
                );
                if (current.rows.length === 0) {
                    return res.status(404).json({ error: 'Consulta não encontrada.' });
                }
                const base = parseFloat(current.rows[0].valor_base);
                const desc = vazio(desconto_pct)
                    ? (parseFloat(current.rows[0].desconto_pct) || 0)
                    : Number(desconto_pct);
                valor_cobrado = base * (1 - desc / 100);
            }

            const result = await pool.query(
                `UPDATE clinica.consultas SET
                    pet_id = COALESCE($1, pet_id),
                    medico_id = COALESCE($2, medico_id),
                    servico_id = COALESCE($3, servico_id),
                    data_hora = COALESCE($4, data_hora),
                    motivo = COALESCE($5, motivo),
                    status = COALESCE($6, status),
                    observacoes = COALESCE($7, observacoes),
                    desconto_pct = COALESCE($8, desconto_pct),
                    valor_cobrado = COALESCE($9, valor_cobrado)
                 WHERE id = $10 RETURNING *`,
                [ouNull(pet_id), ouNull(medico_id), ouNull(servico_id), ouNull(data_hora),
                 ouNull(motivo), ouNull(status), ouNull(observacoes),
                 vazio(desconto_pct) ? null : Number(desconto_pct), valor_cobrado, id]
            );
            if (result.rows.length === 0) return res.status(404).json({ error: 'Consulta não encontrada.' });
            res.json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao atualizar consulta:'); }
    });

    // --- MÓDULO CLÍNICO (PRONTUÁRIOS, RECEITAS, VACINAS) ---

    app.get('/api/consultas/:id/prontuario', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const result = await pool.query('SELECT * FROM clinica.prontuarios WHERE consulta_id = $1', [id]);
            res.json(result.rows[0] || null);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar prontuário:'); }
    });

    // Cria ou atualiza o prontuário da consulta (relação 1:1).
    app.post('/api/consultas/:id/prontuario', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const b = req.body || {};
            if (!camposObrigatorios(res, b, ['anamnese', 'diagnostico'])) return;
            const result = await pool.query(
                `INSERT INTO clinica.prontuarios (consulta_id, anamnese, exame_fisico, diagnostico, tratamento, retorno_em, peso_aferido_kg, temperatura_celsius, frequencia_cardiaca, frequencia_resp)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                 ON CONFLICT (consulta_id) DO UPDATE SET
                    anamnese = EXCLUDED.anamnese,
                    exame_fisico = EXCLUDED.exame_fisico,
                    diagnostico = EXCLUDED.diagnostico,
                    tratamento = EXCLUDED.tratamento,
                    retorno_em = EXCLUDED.retorno_em,
                    peso_aferido_kg = EXCLUDED.peso_aferido_kg,
                    temperatura_celsius = EXCLUDED.temperatura_celsius,
                    frequencia_cardiaca = EXCLUDED.frequencia_cardiaca,
                    frequencia_resp = EXCLUDED.frequencia_resp
                 RETURNING *`,
                [id, ouNull(b.anamnese), ouNull(b.exame_fisico), ouNull(b.diagnostico),
                 ouNull(b.tratamento), ouNull(b.retorno_em), ouNull(b.peso_aferido_kg),
                 ouNull(b.temperatura_celsius), ouNull(b.frequencia_cardiaca), ouNull(b.frequencia_resp)]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao salvar prontuário:'); }
    });

    app.get('/api/prontuarios/:id/receitas', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const result = await pool.query('SELECT * FROM clinica.receitas WHERE prontuario_id = $1', [id]);
            res.json(result.rows);
        } catch (err) { erroServidor(res, err, 'Erro ao buscar receitas:'); }
    });

    app.post('/api/prontuarios/:id/receitas', async (req, res) => {
        try {
            const id = idValido(req, res);
            if (id === null) return;
            const b = req.body || {};
            if (!camposObrigatorios(res, b, ['medicamento', 'dose', 'frequencia'])) return;
            const result = await pool.query(
                `INSERT INTO clinica.receitas (prontuario_id, medicamento, principio_ativo, dose, frequencia, duracao_dias, via_administracao, observacoes)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
                [id, b.medicamento, ouNull(b.principio_ativo), ouNull(b.dose), ouNull(b.frequencia),
                 ouNull(b.duracao_dias), ouNull(b.via_administracao), ouNull(b.observacoes)]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao criar receita:'); }
    });

    app.get('/api/pets/:id/historico', async (req, res) => {
        try {
            const pet_id = idValido(req, res);
            if (pet_id === null) return;
            const vacinas = await pool.query('SELECT * FROM clinica.vacinas WHERE pet_id = $1 ORDER BY data_aplicacao DESC', [pet_id]);
            const consultas = await pool.query(`
                SELECT c.*, s.nome as servico_nome, m.nome as medico_nome, pr.id as prontuario_id
                FROM clinica.consultas c
                JOIN clinica.servicos s ON c.servico_id = s.id
                JOIN clinica.medicos m ON c.medico_id = m.id
                LEFT JOIN clinica.prontuarios pr ON c.id = pr.consulta_id
                WHERE c.pet_id = $1 ORDER BY c.data_hora DESC`, [pet_id]);
            res.json({ vacinas: vacinas.rows, consultas: consultas.rows });
        } catch (err) { erroServidor(res, err, 'Erro ao buscar histórico do pet:'); }
    });

    app.post('/api/pets/:id/vacinas', async (req, res) => {
        try {
            const pet_id = idValido(req, res);
            if (pet_id === null) return;
            const b = req.body || {};
            if (!camposObrigatorios(res, b, ['medico_id', 'nome_vacina', 'data_aplicacao'])) return;
            const result = await pool.query(
                `INSERT INTO clinica.vacinas (pet_id, medico_id, nome_vacina, fabricante, lote, data_aplicacao, data_reforco)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
                [pet_id, ouNull(b.medico_id), b.nome_vacina, ouNull(b.fabricante), ouNull(b.lote),
                 b.data_aplicacao, ouNull(b.data_reforco)]
            );
            res.status(201).json(result.rows[0]);
        } catch (err) { erroServidor(res, err, 'Erro ao registrar vacina:'); }
    });

    // Rota desconhecida -> 404 em JSON (em vez da página HTML padrão).
    app.use((req, res) => {
        res.status(404).json({ error: 'Rota não encontrada.' });
    });

    // JSON malformado e outros erros do Express.
    app.use((err, req, res, next) => {
        if (err && err.type === 'entity.parse.failed') {
            return res.status(400).json({ error: 'JSON inválido no corpo da requisição.' });
        }
        if (err && err.type === 'entity.too.large') {
            return res.status(413).json({ error: 'Corpo da requisição demasiado grande.' });
        }
        console.error('Erro não tratado:', err);
        res.status(500).json({ error: 'Erro interno do servidor' });
    });

    return app;
}

if (require.main === module) {
    // Ligação via DATABASE_URL (Supabase/Neon) ou DB_* (local) — ver db.js.
    const pool = criarPool();
    const PORT = parseInt(process.env.PORT || '3000', 10);

    // Garante a tabela de utilizadores e o admin inicial (se configurado).
    // Se a base estiver inacessível, a API arranca na mesma e o
    // /api/health reporta 503 — sem fingir que está tudo bem.
    garantirUtilizadores(pool)
        .catch((err) => console.error('Não foi possível preparar utilizadores (base inacessível?):', err.message))
        .finally(() => {
            createApp(pool).listen(PORT, () => {
                console.log(`API rodando na porta ${PORT} (base: ${descreverLigacao()})`);
            });
        });
}

module.exports = { createApp, STATUS_CONSULTA };
