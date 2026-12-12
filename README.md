# VetAdmin — Sistema de Gestão Veterinária

> **Painel Administrativo** para controle total de prontuários, faturamento e saúde animal. Sistema completo com backend Node.js, frontend vanilla e banco PostgreSQL normalizado em 3NF.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15+-336791.svg)](https://www.postgresql.org/)
[![Node.js](https://img.shields.io/badge/Node.js-18+-339933.svg)](https://nodejs.org/)
[![JavaScript](https://img.shields.io/badge/JavaScript-ES6+-F7DF1E.svg)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)

---

## Funcionalidades Principais

### Modulo Clinico & Atendimento
- **Prontuario Digital:** Registro completo de anamnese, exame fisico e evolucao clinica
- **Prescricoes Inteligentes:** Emissao de receitas com dosagem e frequencia integradas
- **Historico e Vacinas do Pet:** Tela com carteirinha de vacinacao, registro de vacinas e consultas anteriores
- **Autenticacao:** Login com JWT; todas as rotas da API protegidas (exceto health)

### Gestao Financeira & Agendamentos
- **Calculo em Tempo Real:** Visualizacao de valores com descontos dinamicos
- **Auditoria Financeira:** Registro do valor cobrado no momento da conclusao
- **Filtros Inteligentes:** Status (Agendado, Em Atendimento, Concluido, Cancelado)

### UX & Inteligencia
- **Dashboard Interativo:** Cards de resumo clicaveis
- **Automacoes:** ViaCEP API, mascaras CPF/Telefone, calculo de idade automatico
- **Design Glassmorphism:** Interface moderna com transparencias e desfoque

---

## Tecnologias

| Camada | Tecnologia |
|--------|------------|
| Frontend | HTML5, CSS3 (Vanilla), JavaScript (ES6+) |
| Backend | Node.js, Express |
| Banco de Dados | PostgreSQL 15+ (3NF) |
| Graficos | Chart.js |
| API Externa | ViaCEP (busca de endereco) |

---

## Instalacao

### Pre-requisitos
- Node.js 18+
- PostgreSQL 15+

### 1. Banco de Dados (nuvem gratuita ou local)

**Opcao A — Supabase ou Neon (gratuito, recomendado para demonstrar):**
1. Crie conta gratuita em [supabase.com](https://supabase.com) ou [neon.tech](https://neon.tech) e crie um projeto/base PostgreSQL.
2. Copie a **string de ligacao** (connection string) que o painel mostrar
   (no Supabase: Project Settings > Database > Connection string, modo URI;
   no Neon: Dashboard > Connection Details).
3. Cole-a como `DATABASE_URL` no `.env` (passo 2). O SSL e ativado
   automaticamente para estes fornecedores.

**Opcao B — PostgreSQL local:** crie a base `veterinaria` e preencha as
variaveis `DB_*` no `.env`.

### 2. Backend
```bash
cd backend
npm install
cp ../.env.example ../.env   # preencha DATABASE_URL (ou DB_*), JWT_SECRET
npm run setup-db             # cria schema/triggers/views (+ seeds de exemplo)
npm start
```

O `setup-db` e idempotente: pode correr outra vez sem duplicar tabelas
nem dados. Use `npm run setup-db -- --sem-seeds` para uma base limpa,
sem os dados de exemplo.

### 3. Primeiro utilizador
A API exige login. Crie a primeira conta de uma destas formas:
- **Pela tela de login:** abra o frontend, clique em "Criar a primeira
  conta" e registe-se. O registo fecha automaticamente a seguir
  (so reabre com `AUTH_ALLOW_REGISTER=true` no `.env`).
- **Via .env:** defina `ADMIN_EMAIL` e `ADMIN_PASSWORD` antes do
  primeiro arranque; o administrador e criado automaticamente.
  Remova `ADMIN_PASSWORD` do `.env` depois disso.

### 4. Frontend
Sirva a pasta `frontend/` por HTTP (abrir via `file://` nao funciona:
a API usa CORS restrito as origens de `FRONTEND_ORIGIN`).

```bash
# Opcao 1: Live Server (VSCode) em http://localhost:5500
# Instalar extensao Live Server e clicar em "Go Live"

# Opcao 2: servidor estatico qualquer na porta 5500
npx serve frontend -l 5500
```

### Testes
```bash
cd backend
npm test   # testes unitarios + integracao com PostgreSQL real (PGlite/WASM)
```

> **Seguranca:** todas as rotas `/api/*` exigem login (JWT), exceto
> `/api/health`. Senhas sao guardadas com hash scrypt, o registo fecha
> apos o primeiro utilizador e o login tem limite de tentativas.
> Defina um `JWT_SECRET` longo e aleatorio no `.env` e nunca faca
> commit do `.env` real.

---

## Arquitetura de Dados (3NF)

O projeto segue rigorosamente a **Terceira Forma Normal**:
- Eliminacao de redundancias
- Integridade referencial forte
- Desempenho otimizado com indices estrategicos

### Tabelas do Sistema

| Tabela | Descricao |
|--------|-----------|
| `especialidades` | Dominio de especialidades medicas veterinarias |
| `clientes` | Tutores/responsaveis pelos animais |
| `especies` | Especies animais (canino, felino, ave...) |
| `racas` | Racas vinculadas a especie |
| `pets` | Animais cadastrados na clinica |
| `medicos` | Veterinarios da equipe |
| `servicos` | Catalogo de servicos e procedimentos |
| `consultas` | Agendamentos e atendimentos |
| `prontuarios` | Registro clinico detalhado (1:1 com consulta) |
| `receitas` | Prescricoes medicas (N por prontuario) |
| `vacinas` | Carteirinha de vacinacao do pet |
| `usuarios` | Contas de acesso a API (senha com hash scrypt) |

---

## Estrutura do Projeto

```
ClinicWeb/
├── .env.example
├── backend/
│   ├── server.js          # Express API
│   ├── auth.js            # Autenticacao (scrypt + JWT)
│   ├── db.js              # Ligacao PostgreSQL (DATABASE_URL/SSL ou DB_*)
│   ├── setup-db.js        # Setup idempotente da base (npm run setup-db)
│   ├── package.json
│   ├── schema.sql         # DDL (criacao de tabelas)
│   ├── seeds.sql          # Dados de exemplo
│   ├── triggers.sql       # Automacoes no banco
│   └── views.sql          # Views para relatorios
├── frontend/
│   ├── index.html         # Dashboard principal
│   ├── agendamentos.html  # Gerenciamento de consultas
│   ├── pets.html          # Gerenciamento de animais
│   ├── clientes.html      # Gerenciamento de clientes
│   ├── medicos.html       # Gerenciamento de medicos
│   ├── servicos.html      # Gerenciamento de servicos
│   ├── historico.html     # Historico e vacinas do pet
│   ├── login.html         # Tela de login/registo
│   ├── app.js             # Logica de agendamentos
│   ├── auth.js            # Sessao no frontend (token + guarda de rotas)
│   ├── util.js            # Helpers (escape de HTML)
│   └── style.css          # Estilos (Glassmorphism)
└── README.md
```

---

## API Endpoints

| Metodo | Rota | Descricao |
|--------|------|-----------|
| GET | `/api/health` | Saude da API e do banco (publico) |
| POST | `/api/auth/register` | Criar conta (so primeiro utilizador, por omissao) |
| POST | `/api/auth/login` | Login (devolve token JWT) |
| POST | `/api/auth/logout` | Logout (o cliente apaga o token) |
| GET | `/api/auth/me` | Utilizador da sessao atual |
| GET | `/api/stats` | Estatisticas do dashboard |
| GET | `/api/faturamento` | Dados do grafico de receita |
| GET/POST | `/api/clientes` | Listar/criar clientes |
| PUT | `/api/clientes/:id` | Atualizar cliente |
| GET/POST | `/api/pets` | Listar/criar pets |
| PUT | `/api/pets/:id` | Atualizar pet |
| GET/POST | `/api/medicos` | Listar/criar medicos |
| PUT | `/api/medicos/:id` | Atualizar medico |
| GET/POST | `/api/servicos` | Listar/criar servicos |
| PUT | `/api/servicos/:id` | Atualizar servico |
| GET/POST | `/api/consultas` | Listar/criar consultas |
| PUT | `/api/consultas/:id` | Atualizar consulta |
| GET/POST | `/api/consultas/:id/prontuario` | Obter/criar ou atualizar prontuario (1:1) |
| GET/POST | `/api/prontuarios/:id/receitas` | Listar/criar receitas |
| GET | `/api/pets/:id/historico` | Historico completo do pet |
| POST | `/api/pets/:id/vacinas` | Registrar vacina |
| GET | `/api/especies` | Listar especies |
| GET | `/api/especialidades` | Listar especialidades |
| GET | `/api/racas` | Listar racas (filtrar por especie_id) |

---

## Licenca

Distribuido sob licenca **MIT**.

---

## Autor

**Wellison Oliveira (Mannowell)** — Desenvolvedor Full Stack & AI Automation Developer

- [GitHub](https://github.com/mannowell)
- [LinkedIn](https://linkedin.com/in/wellison-nascimento-79ba6b65/)
- [Email](mailto:manofama@gmail.com)

---

> Projeto de portfolio — Demonstracao de habilidades em modelagem de dados (3NF), desenvolvimento fullstack e design de interfaces.
