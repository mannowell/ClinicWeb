// auth.js — sessão do frontend VetAdmin.
//
// - Guarda o token JWT em sessionStorage (cai ao fechar o separador).
// - Sem token, redireciona para login.html antes de qualquer chamada.
// - Envolve o fetch para enviar Authorization: Bearer <token> nas
//   chamadas à API e, se a API responder 401, limpa a sessão e volta
//   ao login. As páginas existentes não precisam de alterações.
// - Adiciona o botão "Sair" à barra lateral.
(function () {
    var CHAVE_TOKEN = 'vetadmin_token';
    var CHAVE_USUARIO = 'vetadmin_usuario';
    var naPaginaLogin = /login\.html$/.test(window.location.pathname);

    window.API_BASE = window.API_BASE || 'http://localhost:3000';

    window.sessao = {
        token: function () { return sessionStorage.getItem(CHAVE_TOKEN); },
        usuario: function () {
            try { return JSON.parse(sessionStorage.getItem(CHAVE_USUARIO) || 'null'); }
            catch (e) { return null; }
        },
        guardar: function (token, usuario) {
            sessionStorage.setItem(CHAVE_TOKEN, token);
            sessionStorage.setItem(CHAVE_USUARIO, JSON.stringify(usuario || null));
        },
        limpar: function () {
            sessionStorage.removeItem(CHAVE_TOKEN);
            sessionStorage.removeItem(CHAVE_USUARIO);
        },
        sair: function () {
            var token = window.sessao.token();
            window.sessao.limpar();
            if (token) {
                fetch(window.API_BASE + '/api/auth/logout', {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + token },
                }).catch(function () { /* logout local já feito */ });
            }
            window.location.replace('login.html');
        },
    };

    if (!naPaginaLogin && !window.sessao.token()) {
        window.location.replace('login.html');
        return;
    }

    var fetchOriginal = window.fetch.bind(window);
    window.fetch = function (url, opcoes) {
        opcoes = opcoes || {};
        var destino = typeof url === 'string' ? url : (url && url.url) || '';
        var ehApi = destino.indexOf(window.API_BASE + '/api/') === 0;
        if (ehApi && window.sessao.token()) {
            var headers = new Headers(opcoes.headers || {});
            if (!headers.has('Authorization')) {
                headers.set('Authorization', 'Bearer ' + window.sessao.token());
            }
            opcoes = Object.assign({}, opcoes, { headers: headers });
        }
        return fetchOriginal(url, opcoes).then(function (resposta) {
            if (ehApi && resposta.status === 401 && !naPaginaLogin) {
                window.sessao.limpar();
                window.location.replace('login.html');
            }
            return resposta;
        });
    };

    document.addEventListener('DOMContentLoaded', function () {
        var nav = document.querySelector('.nav-links');
        if (!nav || naPaginaLogin) return;
        var usuario = window.sessao.usuario();
        var li = document.createElement('li');
        li.style.marginTop = '1rem';
        li.style.borderTop = '1px solid rgba(255,255,255,0.1)';
        li.style.paddingTop = '1rem';
        var botao = document.createElement('button');
        botao.className = 'nav-link';
        botao.style.background = 'none';
        botao.style.border = 'none';
        botao.style.cursor = 'pointer';
        botao.style.font = 'inherit';
        botao.style.textAlign = 'left';
        botao.style.width = '100%';
        botao.textContent = usuario && usuario.nome ? 'Sair (' + usuario.nome + ')' : 'Sair';
        botao.addEventListener('click', window.sessao.sair);
        li.appendChild(botao);
        nav.appendChild(li);
    });
})();
