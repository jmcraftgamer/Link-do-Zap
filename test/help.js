'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const help = require('../src/js/help-content');

const root = path.join(__dirname, '..');
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push({ name, error: error.message });
    console.log(`FAIL - ${name}\n      ${error.message}`);
  }
}

test('ajuda: categorias e artigos sao completos e unicos', () => {
  assert.ok(help.categories.length >= 12);
  assert.ok(help.articles.length >= 35);
  assert.strictEqual(new Set(help.articles.map(article => article.id)).size, help.articles.length);
  const categoryIds = new Set(help.categories.map(category => category.id));
  for (const article of help.articles) {
    assert.ok(categoryIds.has(article.category), `${article.id}: categoria invalida`);
    assert.ok(article.title && article.summary && article.keywords.length);
    assert.ok(article.sections.length >= 2, `${article.id}: poucas secoes`);
  }
});

test('ajuda: links relacionados apontam para artigos existentes', () => {
  const ids = new Set(help.articles.map(article => article.id));
  for (const article of help.articles) {
    for (const related of article.related || []) assert.ok(ids.has(related), `${article.id}: ${related}`);
  }
});

test('ajuda: busca ignora acentos e encontra provedores e faturas', () => {
  assert.strictEqual(help.search('conectar provedor')[0].id, 'provedores');
  assert.strictEqual(help.search('fatura vencimento')[0].id, 'faturas');
  assert.ok(help.search('transcricao').some(article => article.id === 'audio-transcricao'));
  assert.ok(help.search('nao conecta').some(article => article.category === 'troubleshooting'));
  assert.ok(help.articleText(help.getArticle('servidor-vps')).includes('comandos destrutivos podem apagar dados'));
  const imageText = help.articleText(help.getArticle('imagens-links'));
  assert.ok(imageText.includes('até 10 imagens'));
  assert.ok(imageText.includes('5 MB'));
  assert.ok(imageText.includes('até 10 links'));
  assert.deepStrictEqual(help.search('zzzzzzzzzz'), []);
});

test('ajuda: cobertura inclui todos os fluxos principais do app', () => {
  const required = [
    'visao-geral', 'primeiros-passos', 'criar-editar-zap', 'conectar-whatsapp',
    'provedores', 'chaves-api', 'modelos', 'personalidade', 'treinamentos',
    'contatos', 'horarios', 'audio-transcricao', 'dashboard-estatisticas',
    'assinaturas', 'faturas', 'pagamento', 'mensagem-automatica', 'agente-ia',
    'servidor-vps', 'backup-seguranca', 'privacidade-lgpd', 'log-zaps',
    'problemas-conexao', 'problemas-ia', 'problemas-audio', 'problemas-assinatura',
    'problemas-app', 'glossario'
  ];
  const ids = new Set(help.articles.map(article => article.id));
  for (const id of required) assert.ok(ids.has(id), `artigo obrigatorio ausente: ${id}`);
});

test('ajuda: conteudo nao expoe endereco privado ou senhas', () => {
  const text = help.articles.map(help.articleText).join('\n');
  assert.strictEqual(text.includes('143.95.187.70'), false);
  assert.strictEqual(text.includes('linknozap.duckdns.org'), false);
  assert.strictEqual(/ADMIN_PASSWORD\s*=/.test(text), false);
});

test('ajuda: interface esta integrada e usa renderizacao segura', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'src', 'js', 'help.js'), 'utf8');
  assert.ok(html.includes('id="helpNavBtn"'));
  assert.ok(html.includes('id="helpOverlay"'));
  assert.ok(html.includes('js/help-content.js'));
  assert.ok(html.includes('js/help.js'));
  assert.strictEqual(html.includes('id="page-ajuda"'), false);
  assert.ok(script.includes('window.HelpCenter'));
  assert.ok(script.includes('node.textContent = text'));
  assert.strictEqual(script.includes('.innerHTML'), false);
});

console.log(`\n${passed} teste(s) passaram`);
if (failures.length) {
  console.error(`${failures.length} teste(s) falharam`);
  process.exit(1);
}
console.log('TODOS OS TESTES DA AJUDA PASSARAM');
