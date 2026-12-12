// util.js — helpers partilhados do frontend VetAdmin.

// Escapa texto vindo da API antes de o inserir via innerHTML,
// para nomes/observações com <, > ou aspas não quebrarem a página
// nem executarem HTML/JS (XSS).
window.escapeHtml = function escapeHtml(valor) {
    return String(valor ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[c]));
};
