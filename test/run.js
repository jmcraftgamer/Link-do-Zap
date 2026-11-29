const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const resolver = require(path.join(root, 'src', 'js', 'media-resolver'));
const AIResponder = require(path.join(root, 'src', 'js', 'ai-responder'));
const ConversationStore = require(path.join(root, 'src', 'js', 'conversation-store'));
const WhatsAppManager = require(path.join(root, 'src', 'js', 'whatsapp-manager'));
const { BotMonitor } = require(path.join(root, 'src', 'js', 'monitor'));

let passed = 0;
const failures = [];
const pending = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push({ name, error: e.message });
  }
}

function testAsync(name, fn) {
  pending.push({ name, fn });
}

test('whatsapp: erro de pareamento sobrevive sem cliente ativo', () => {
  const manager = new WhatsAppManager(null);
  manager.setPairingError('zap-pair', 'contexto perdido apos destroy');
  assert.strictEqual(manager.getStatus('zap-pair').pairingError, 'contexto perdido apos destroy');
  manager.clearPairingError('zap-pair');
  assert.strictEqual(manager.getStatus('zap-pair').pairingError, null);
});

test('whatsapp: status expoe codigo e erro de pareamento', () => {
  const manager = new WhatsAppManager(null);
  manager.clients.set('zap-pair', {
    client: {},
    status: 'pairing_error',
    qrCode: null,
    pairingCode: null,
    pairingError: 'contexto do WhatsApp perdido',
    method: 'pairing'
  });
  const status = manager.getStatus('zap-pair');
  assert.strictEqual(status.pairingCode, null);
  assert.strictEqual(status.pairingError, 'contexto do WhatsApp perdido');
  manager.clients.get('zap-pair').pairingCode = 'ABC123';
  manager.clients.get('zap-pair').pairingError = null;
  assert.strictEqual(manager.getStatus('zap-pair').pairingCode, 'ABC123');
});

testAsync('whatsapp: connectZap pairing nao reinicia sessao conectada', async () => {
  const manager = new WhatsAppManager(null);
  manager.saveCheckpointBeforeOperation = async () => {};
  manager.disconnectZap = async () => { throw new Error('sessao conectada nao pode ser destruida'); };
  manager.logToApp = () => {};
  for (const status of ['ready', 'authenticated']) {
    manager.clients.set('zap-pair', { client: {}, status, pairingCode: null });
    const result = await manager.connectZap('zap-pair', '5511999999999', 'pairing');
    assert.strictEqual(result.status, status);
  }
});

test('whatsapp: falha antiga nao sobrescreve cliente ou codigo atual', () => {
  const manager = new WhatsAppManager(null);
  const oldClient = {};
  const currentClient = {};
  const current = { client: currentClient, status: 'connecting', pairingCode: null, pairingError: null };
  manager.clients.set('zap-pair', current);
  assert.strictEqual(manager._recordPairingError('zap-pair', oldClient, new Error('falha antiga')), false);
  assert.strictEqual(manager.getStatus('zap-pair').pairingError, null);

  current.status = 'waiting_pairing';
  current.pairingCode = 'NOVO';
  assert.strictEqual(manager._recordPairingError('zap-pair', currentClient, new Error('falha da renovacao')), false);
  assert.strictEqual(manager.getStatus('zap-pair').pairingError, null);

  for (const status of ['ready', 'authenticated']) {
    current.status = status;
    current.pairingCode = null;
    assert.strictEqual(manager._recordPairingError('zap-pair', currentClient, new Error('falha tardia')), false);
    assert.strictEqual(manager.getStatus('zap-pair').pairingError, null);
  }

  current.status = 'connecting';
  assert.strictEqual(manager._recordPairingError('zap-pair', currentClient, new Error('falha real')), true);
  manager.clients.delete('zap-pair');
  assert.strictEqual(manager.getStatus('zap-pair').pairingError, 'falha real');
});

const TR = [{
  enabled: true,
  title: 'Dikassa Acai',
  images: [
    { id: 'img_1', filename: 'p1.png', name: 'Cardapio salgados', description: 'Parte 1 do cardapio' },
    { id: 'img_2', filename: 'p2.png', name: 'Cardapio doces', description: 'Parte 2 do cardapio' }
  ],
  links: [
    { id: 'lnk_1', url: 'https://loja.com/cardapio', description: 'Cardapio digital' },
    { id: 'lnk_2', url: 'https://loja.com/regras', description: 'Regras da loja' }
  ]
}];

const TR1 = [TR[0].images.length ? {
  enabled: true,
  title: 'Teste',
  images: [{ id: 'img_a', filename: 'menu.png', name: 'Cardapio', description: 'Cardapio da loja' }],
  links: [{ id: 'lnk_a', url: 'https://loja.com/menu', description: 'Cardapio digital' }]
} : null].filter(Boolean);

const ids = (r) => r.images.map(i => i.id);

test('marcador simples de imagem', () => {
  assert.deepStrictEqual(resolver.parseImageMarkers('[SEND_IMAGE:img_1]').ids, ['img_1']);
  assert.strictEqual(resolver.parseImageMarkers('[SEND_IMAGE:img_1]').clean, '');
});

test('marcador com espaco e aspas e normalizado', () => {
  assert.deepStrictEqual(resolver.parseImageMarkers('[SEND_IMAGE: img_1 ]').ids, ['img_1']);
  assert.deepStrictEqual(resolver.parseImageMarkers('[SEND_IMAGE:`img_1`]').ids, ['img_1']);
});

test('marcador truncado nao vira id e sai do texto', () => {
  const r = resolver.parseImageMarkers('Claro, aqui esta a foto [SEND_IMAGE:img_17');
  assert.deepStrictEqual(r.ids, []);
  assert.strictEqual(r.clean, 'Claro, aqui esta a foto');
});

test('marcadores repetidos viram um id so', () => {
  const r = resolver.parseImageMarkers('[SEND_IMAGE:img_1] x [SEND_IMAGE:img_1]');
  assert.deepStrictEqual([...new Set(r.ids)], ['img_1']);
});

test('id inexistente nao resolvem imagem', () => {
  assert.strictEqual(resolver.findTrainingImageById(TR, 'img123'), null);
  assert.strictEqual(resolver.findTrainingImageById(TR, ' img_1 ').id, 'img_1');
});

test('REGRESSAO: 4 marcadores invalidos + intencao envia UMA imagem', () => {
  const r = resolver.resolveReplyMedia(
    'Claro, aqui esta o cardapio: [SEND_IMAGE:img123][SEND_IMAGE:img123][SEND_IMAGE:img123][SEND_IMAGE:img123]',
    'me mande o cardapio', TR1, () => {});
  assert.strictEqual(r.images.length, 1);
  assert.strictEqual(r.images[0].id, 'img_a');
});

test('REGRESSAO: marcadores invalidos sem intencao nao envia imagem', () => {
  const r = resolver.resolveReplyMedia('[SEND_IMAGE:bogus] e mais [SEND_IMAGE:outro]', 'qual seu nome?', TR1, () => {});
  assert.strictEqual(r.images.length, 0);
});

test('cardapio em 2 partes: dois marcadores validos = 2 imagens', () => {
  const r = resolver.resolveReplyMedia('Segue: [SEND_IMAGE:img_1] [SEND_IMAGE:img_2]', 'me mande o cardapio', TR, () => {});
  assert.deepStrictEqual(ids(r), ['img_1', 'img_2']);
});

test('marcador repetido do mesmo id envia 1 imagem', () => {
  const r = resolver.resolveReplyMedia('[SEND_IMAGE:img_1] [SEND_IMAGE:img_1]', 'me mande o cardapio', TR, () => {});
  assert.deepStrictEqual(ids(r), ['img_1']);
});

test('sem marcador + pedido de imagem: fallback anexa 1 imagem', () => {
  const r = resolver.resolveReplyMedia('Claro, aqui esta', 'me mande a foto do cardapio', TR1, () => {});
  assert.strictEqual(r.images.length, 1);
});

test('sem marcador e sem intencao: nada e anexado', () => {
  const r = resolver.resolveReplyMedia('Oi, em que posso ajudar?', 'oi', TR1, () => {});
  assert.strictEqual(r.images.length, 0);
  assert.strictEqual(r.links.length, 0);
});

test('pergunta normal com "cardapio" so no treinamento nao anexa', () => {
  const r = resolver.resolveReplyMedia('Sai por R$ 20, quer que eu reserve?', 'o preco ta bom', TR1, () => {});
  assert.strictEqual(r.images.length, 0);
});

test('link marcado vira URL no texto', () => {
  const r = resolver.resolveReplyMedia('Aqui esta: [SEND_LINK:lnk_1]', 'me mande o link do cardapio', TR, () => {});
  assert.strictEqual(r.text, 'Aqui esta: https://loja.com/cardapio');
  assert.strictEqual(r.links.length, 1);
});

test('link marcado invalido sai do texto e nao gera link', () => {
  const r = resolver.resolveReplyMedia('x [SEND_LINK:bogus] y', 'qual seu nome?', TR, () => {});
  assert.strictEqual(r.text, 'x y');
  assert.strictEqual(r.links.length, 0);
});

test('link invalido + pedido de link: fallback preenche a lacuna', () => {
  const r = resolver.resolveReplyMedia('x [SEND_LINK:bogus] y', 'manda o link', TR, () => {});
  assert.strictEqual(r.text, 'x y https://loja.com/cardapio');
  assert.strictEqual(r.links.length, 1);
});

test('link marcado repetido aparece uma vez', () => {
  const r = resolver.resolveReplyMedia('[SEND_LINK:lnk_1] [SEND_LINK:lnk_1]', 'manda o link', TR, () => {});
  assert.strictEqual(r.text, 'https://loja.com/cardapio');
  assert.strictEqual(r.links.length, 1);
});

test('sem marcador de link + pedido de link: fallback anexa a URL', () => {
  const r = resolver.resolveReplyMedia('Claro', 'manda o link do cardapio', TR, () => {});
  assert.strictEqual(r.links.length, 1);
  assert.ok(r.text.includes('https://loja.com/cardapio'));
});

test('pedido de imagem sem imagem cadastrada anexa o link', () => {
  const onlyLink = [{ enabled: true, title: 'T', images: [], links: [{ id: 'l1', url: 'https://loja.com/m', description: 'Cardapio digital' }] }];
  const r = resolver.resolveReplyMedia('Claro', 'me mande o cardapio', onlyLink, () => {});
  assert.strictEqual(r.images.length, 0);
  assert.strictEqual(r.links.length, 1);
});

test('sem link cadastrado o fallback nao faz nada', () => {
  const onlyImg = [{ enabled: true, title: 'T', images: [{ id: 'i1', filename: 'a.png' }], links: [] }];
  const r = resolver.resolveReplyMedia('Oi', 'manda o link da loja', onlyImg, () => {});
  assert.strictEqual(r.links.length, 0);
});

test('normalizeUrl aceita sem protocolo e recusa lixo', () => {
  assert.strictEqual(resolver.normalizeUrl('loja.com/m'), 'https://loja.com/m');
  assert.strictEqual(resolver.normalizeUrl('http://loja.com'), 'http://loja.com');
  assert.strictEqual(resolver.normalizeUrl('nada'), '');
  assert.strictEqual(resolver.normalizeUrl(''), '');
});

test('pickTrainingImage usa nome e descricao', () => {
  assert.strictEqual(resolver.pickTrainingImage(TR, 'manda o cardapio doces', '').id, 'img_2');
  assert.strictEqual(resolver.pickTrainingImage(TR, 'manda o cardapio salgados', '').id, 'img_1');
});

test('pickTrainingLink usa descricao', () => {
  assert.strictEqual(resolver.pickTrainingLink(TR, 'manda o link do cardapio', '').id, 'lnk_1');
  assert.strictEqual(resolver.pickTrainingLink(TR, 'manda o link das regras', '').id, 'lnk_2');
});

test('wantsImageAttachment: positivos e negativos', () => {
  assert.strictEqual(resolver.wantsImageAttachment('me mande o cardapio', ''), true);
  assert.strictEqual(resolver.wantsImageAttachment('voce tem cardápio?', ''), true);
  assert.strictEqual(resolver.wantsImageAttachment('QUAL é seu nome?', ''), false);
  assert.strictEqual(resolver.wantsImageAttachment('oi', ''), false);
  assert.strictEqual(resolver.wantsImageAttachment('qual o valor', 'Aqui esta o cardapio:'), true);
  assert.strictEqual(resolver.wantsImageAttachment('qual o valor', 'Aqui esta: R$ 20'), false);
});

test('wantsLinkAttachment: positivos e negativos', () => {
  assert.strictEqual(resolver.wantsLinkAttachment('manda o link', '', false), true);
  assert.strictEqual(resolver.wantsLinkAttachment('me manda o cardapio digital', '', false), true);
  assert.strictEqual(resolver.wantsLinkAttachment('me manda o cardapio', '', false), true);
  assert.strictEqual(resolver.wantsLinkAttachment('me manda o cardapio', '', true), false);
  assert.strictEqual(resolver.wantsLinkAttachment('qual o valor', '', false), false);
  assert.strictEqual(resolver.wantsLinkAttachment('oi', '', false), false);
});

test('treinamento desativado nao entra', () => {
  const off = [{ enabled: false, images: [{ id: 'x', filename: 'f.png' }], links: [] }];
  assert.strictEqual(resolver.pickTrainingImage(off, 'cardapio', ''), null);
  assert.strictEqual(resolver.resolveReplyMedia('[SEND_IMAGE:x]', 'cardapio', off, () => {}).images.length, 0);
});

test('prompt: imagem sai com nome e descricao', () => {
  const s = new AIResponder().buildTrainingsSection(TR);
  assert.ok(s.includes('[SEND_IMAGE:img_1]'));
  assert.ok(s.includes('nome: Cardapio salgados'));
  assert.ok(s.includes('sobre: Parte 1 do cardapio'));
});

test('prompt: link sai com marcador e descricao', () => {
  const s = new AIResponder().buildTrainingsSection(TR);
  assert.ok(s.includes('[SEND_LINK:lnk_1]'));
  assert.ok(s.includes('sobre: Cardapio digital'));
  assert.ok(!s.includes('https://loja.com/cardapio'), 'URL nao deve aparecer no prompt');
});

test('prompt: regra de varias imagens existe', () => {
  const s = new AIResponder().buildTrainingsSection(TR);
  assert.ok(s.includes('MAIS DE UMA imagem'));
  assert.ok(s.includes('UM marcador apenas'));
});

test('prompt final: excecao dos marcadores existe e vem depois da proibicao', () => {
  const s = new AIResponder().getSystemPrompt({ personality: 'atendente', trainings: TR });
  const proib = s.indexOf('nao use marcadores');
  const exc = s.indexOf('UNICA EXCECAO');
  assert.ok(proib >= 0, 'regra de nao usar marcadores ausente');
  assert.ok(exc > proib, 'excecao deve vir depois da proibicao');
  assert.ok(s.includes('[SEND_IMAGE:id]'));
  assert.ok(s.includes('[SEND_LINK:id]'));
});

test('fonte: sendMedia so da retry em excecao (bug das 4 imagens)', () => {
  const src = fs.readFileSync(path.join(root, 'src', 'js', 'whatsapp-manager.js'), 'utf8');
  // Envio robusto: sucesso RETORNA na hora (sem retry); so repete em excecao
  assert.ok(src.includes('async _sendRobust('), '_sendRobust ausente');
  assert.ok(src.includes('return await doSend(cd.client, id);'), 'sucesso deve retornar sem dar retry');
  assert.ok(src.includes('const attempts = 3;'), 'limite de 3 tentativas ausente');
  assert.ok(!/for \(let attempt = 1; attempt <= 3 && !sentMsg;/.test(src));
});

test('fonte: codigo injetado nao usa Msg.get quebrado e tem o strip de midia', () => {
  const p = path.join(root, 'node_modules', 'wwebjs-electron', 'src', 'util', 'Injected', 'Utils.js');
  const src = fs.readFileSync(p, 'utf8');
  assert.ok(!src.includes('Msg.get(newMsgKey._serialized)'), 'Msg.get com _serialized continua no codigo');
  assert.ok(src.includes('mediaFields'), 'strip de mediaOptions ausente');
  assert.ok(!src.includes('...mediaOptions,'), 'spread cru de mediaOptions continua');
  assert.ok(src.includes('return null;'), 'sendMessage precisa retornar null seguro');
});

test('fonte: main.js usa o modulo de resolucao', () => {
  const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(root, 'src', 'core', 'messaging', 'pipeline.js'), 'utf8');
  assert.ok(src.includes("require('./src/js/media-resolver')"));
  assert.ok(!src.includes('function parseImageMarkers'));
  assert.ok(coreSrc.includes('resolveReplyMedia('));
});

test('modulo carrega e exporta tudo que o main usa', () => {
  const r = resolver.resolveReplyMedia('oi', 'oi', [], () => {});
  assert.deepStrictEqual(Object.keys(r).sort(), ['images', 'links', 'text']);
  assert.strictEqual(r.text, 'oi');
});

test('UI: campos de nome/descricao e secao de links estao ligados', () => {
  const app = fs.readFileSync(path.join(root, 'src', 'js', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  assert.ok(app.includes('modal-image-name-field'));
  assert.ok(app.includes('modalPendingLinks[idx].name') || app.includes('modalPendingImages[idx].name'));
  assert.ok(app.includes('renderModalLinks()'));
  assert.ok(app.includes('t.links = links'));
  assert.ok(app.includes('links,'));
  assert.ok(app.includes('addTrainingLinkFromInputs'));
  assert.ok(html.includes('trainingLinkUrl'));
  assert.ok(html.includes('trainingLinkDesc'));
  assert.ok(html.includes('trainingLinksList'));
  assert.ok(html.includes('addTrainingLink'));
});

test('UI: CSS dos novos elementos existe', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'css', 'styles.css'), 'utf8');
  for (const cls of ['.modal-image-name-field', '.link-add-row', '.modal-link-item', '.modal-link-url', '.modal-link-remove', '.training-item-links']) {
    assert.ok(css.includes(cls), `classe ausente no CSS: ${cls}`);
  }
});

test('smoke: dados reais de treinamento geram prompt e resolvem midia', () => {
  const p = path.join(process.env.APPDATA || '', 'link-no-whatsapp', 'link-no-whatsapp', 'trainings.json');
  if (!fs.existsSync(p)) return;
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const all = Object.values(data).flat().filter(Boolean);
  if (all.length === 0) return;

  const prompt = new AIResponder().buildTrainingsSection(all);
  const first = all[0];
  if ((first.images || []).length) {
    assert.ok(prompt.includes(`[SEND_IMAGE:${first.images[0].id}]`));
    const r = resolver.resolveReplyMedia(`Aqui esta: [SEND_IMAGE:${first.images[0].id}]`, 'me mande o cardapio', all, () => {});
    assert.strictEqual(r.images.length, 1);
    assert.strictEqual(r.text, 'Aqui esta:');
  }
  if ((first.links || []).length) {
    assert.ok(prompt.includes(`[SEND_LINK:${first.links[0].id}]`));
    const r = resolver.resolveReplyMedia(`Link: [SEND_LINK:${first.links[0].id}]`, 'manda o link', all, () => {});
    assert.strictEqual(r.text, `Link: ${first.links[0].url}`);
  }
});

function makeManager(sendImpl) {
  const mgr = new WhatsAppManager(null);
  const state = { calls: 0 };
  mgr.clients.set('zap1', {
    status: 'ready',
    selfNumber: '',
    messages: new Map(),
    pendingAiSends: [],
    aiSending: false,
    client: {
      pupPage: null,
      sendMessage: async () => {
        state.calls++;
        return sendImpl(state.calls);
      }
    }
  });
  return { mgr, state };
}

function makeWhatsAppPage(socket, hasSynced) {
  return {
    closed: false,
    isClosed: () => false,
    isClosed() { return this.closed; },
    async close() { this.closed = true; },
    async evaluate(fn) {
      return vm.runInNewContext(`(${fn.toString()})()`, {
        window: { require: () => ({ Socket: { state: socket, hasSynced } }) }
      });
    }
  };
}

testAsync('inicializacao: escolhe a pagina sincronizada e fecha abas restauradas', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.logToApp = () => {};
  const current = makeWhatsAppPage('UNLAUNCHED', false);
  const active = makeWhatsAppPage('CONNECTED', true);
  const extra = makeWhatsAppPage('UNLAUNCHED', false);
  const client = { pupPage: current, pupBrowser: { pages: async () => [current, active, extra] } };
  await mgr._prepareWhatsAppPage(client, 'zap1');
  assert.strictEqual(client.pupPage, active);
  assert.strictEqual(current.closed, true);
  assert.strictEqual(extra.closed, true);
  assert.strictEqual(active.closed, false);
});

testAsync('inicializacao: reexecuta o handler oficial se o sync ja aconteceu', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.logToApp = () => {};
  mgr.clients.set('zap1', { status: 'connecting' });
  let calls = 0;
  const windowMock = {
    require: () => ({ Socket: { state: 'CONNECTED', hasSynced: true } }),
    onAppStateHasSyncedEvent: async () => { calls++; windowMock.WWebJS = {}; }
  };
  const page = {
    isClosed: () => false,
    evaluate: async (fn) => vm.runInNewContext(`(${fn.toString()})()`, { window: windowMock })
  };
  await mgr._finalizeSyncedWhatsApp({ pupPage: page }, 'zap1');
  assert.strictEqual(calls, 1);
  assert.ok(windowMock.WWebJS);
});

testAsync('heartbeat: Zap conectado e ocioso permanece saudavel', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.logToApp = () => {};
  const page = makeWhatsAppPage('CONNECTED', true);
  mgr.clients.set('zap1', { status: 'ready', client: { pupPage: page } });
  mgr._lastHeartbeat.set('zap1', Date.now() - mgr._heartbeatTimeout - 1000);
  let reconnects = 0;
  mgr._forceReconnect = async () => { reconnects++; };

  await mgr._checkHeartbeat('zap1');

  assert.strictEqual(reconnects, 0);
  assert.ok(Date.now() - mgr._lastHeartbeat.get('zap1') < 1000);
});

testAsync('heartbeat: falha transitoria nao reinicia antes da janela de tolerancia', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.logToApp = () => {};
  mgr.clients.set('zap1', { status: 'ready', client: { pupPage: {
    isClosed: () => false,
    evaluate: async () => { throw new Error('pagina ocupada'); }
  } } });
  mgr._lastHeartbeat.set('zap1', Date.now());
  let reconnects = 0;
  mgr._forceReconnect = async () => { reconnects++; };

  await mgr._checkHeartbeat('zap1');

  assert.strictEqual(reconnects, 0);
});

testAsync('heartbeat: falha persistente reconecta depois do timeout real', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.logToApp = () => {};
  mgr.clients.set('zap1', { status: 'ready', client: { pupPage: {
    isClosed: () => false,
    evaluate: async () => { throw new Error('sem resposta'); }
  } } });
  mgr._lastHeartbeat.set('zap1', Date.now() - mgr._heartbeatTimeout - 1000);
  const critical = [];
  let reconnects = 0;
  mgr.logCriticalEvent = (zapId, type, details) => critical.push({ zapId, type, details });
  mgr._forceReconnect = async () => { reconnects++; };

  await mgr._checkHeartbeat('zap1');

  assert.strictEqual(reconnects, 1);
  assert.strictEqual(critical.length, 1);
  assert.strictEqual(critical[0].type, 'heartbeat_timeout');
});

testAsync('mensagem: reentrega simultanea gera um log, um historico e uma chamada de IA', async () => {
  const mgr = new WhatsAppManager(null);
  const logs = [];
  const rendered = [];
  let aiCalls = 0;
  mgr.logToApp = (zapId, level, msg, details) => logs.push({ level, msg, details });
  mgr.sendToRenderer = (...args) => rendered.push(args);
  mgr.persistContacts = () => {};
  mgr._setChatCursor = () => {};
  mgr.onMessageCallback = async () => { aiCalls++; };
  mgr.clients.set('zap-dedupe', {
    status: 'ready',
    client: {},
    messages: new Map(),
    chats: new Map(),
    processedMsgKeys: new Set(),
    newestMsgTs: 0,
    chatCursors: new Map()
  });
  const msg = {
    id: { fromMe: false, remote: 'remote-1', id: '1' },
    from: '5511999999999@c.us',
    to: '553299344496@c.us',
    body: 'oi',
    timestamp: Math.floor(Date.now() / 1000),
    type: 'chat',
    hasMedia: false,
    _data: {},
    getContact: async () => ({ name: 'Maria', pushname: '', id: { user: '5511999999999' } }),
    getChat: async () => ({ id: { _serialized: '5511999999999@c.us' }, name: 'Maria', isGroup: false })
  };

  await Promise.all([mgr.handleMessage('zap-dedupe', msg), mgr.handleMessage('zap-dedupe', msg)]);

  assert.strictEqual(aiCalls, 1);
  assert.strictEqual(logs.filter((entry) => entry.level === 'incoming' && entry.msg.startsWith('Recebido')).length, 1);
  assert.strictEqual(rendered.filter(([event]) => event === 'whatsapp-message').length, 1);
  assert.strictEqual(mgr.conversations.get('zap-dedupe').get('5511999999999@c.us').messages.length, 1);
});

test('mensagem: reentrega de mensagem propria tambem e descartada', () => {
  const mgr = new WhatsAppManager(null);
  const data = { processedMsgKeys: new Set() };
  const msg = { id: { fromMe: true, remote: 'remote-1', id: '2' } };
  assert.strictEqual(mgr._claimMessageKey(data, msg), true);
  assert.strictEqual(mgr._claimMessageKey(data, msg), false);
  assert.strictEqual(data.processedMsgKeys.size, 1);
});

test('mensagem: recebidas e message_create usam deduplicacao independente', () => {
  const mgr = new WhatsAppManager(null);
  const data = { processedMsgKeys: new Set(), processedCreateKeys: new Set() };
  const msg = { id: { fromMe: true, remote: 'remote-1', id: '3' } };
  assert.strictEqual(mgr._claimMessageKey(data, msg, 'processedCreateKeys'), true);
  assert.strictEqual(mgr._claimMessageKey(data, msg), true);
  assert.strictEqual(mgr._claimMessageKey(data, msg, 'processedCreateKeys'), false);
  assert.strictEqual(mgr._claimMessageKey(data, msg), false);
});

function makeIncomingMessage(overrides) {
  return Object.assign({
    id: { fromMe: false, remote: 'remote-lid', id: '4' },
    from: '166687848546375@lid',
    to: '5532999344496@c.us',
    body: 'Oii',
    timestamp: Math.floor(Date.now() / 1000),
    type: 'chat',
    hasMedia: false,
    _data: {},
    getContact: async () => ({ name: 'Mae', pushname: '', id: { user: '166687848546375' } }),
    getChat: async () => ({ id: { _serialized: '166687848546375@lid' }, name: 'Mae', isGroup: false })
  }, overrides || {});
}

function makeIncomingManager(callback) {
  const mgr = new WhatsAppManager(null);
  const logs = [];
  const rendered = [];
  mgr.logToApp = (zapId, level, msg, details) => logs.push({ level, msg, details });
  mgr.sendToRenderer = (...args) => rendered.push(args);
  mgr.persistContacts = () => {};
  mgr._setChatCursor = () => {};
  mgr.onMessageCallback = callback;
  mgr.clients.set('zap-lid', {
    status: 'ready',
    client: {},
    messages: new Map(),
    chats: new Map(),
    processedMsgKeys: new Set(),
    processedCreateKeys: new Set(),
    newestMsgTs: 0,
    chatCursors: new Map(),
    selfNumber: '553299344496',
    selfNumberAlt: '5532999344496'
  });
  return { mgr, logs, rendered };
}

testAsync('mensagem: contato bloqueado continua registrando a interacao recebida', async () => {
  const { mgr, logs } = makeIncomingManager(async () => ({ ok: false, accepted: false, reason: 'blocked_contact' }));
  const result = await mgr.handleMessage('zap-lid', makeIncomingMessage());
  assert.strictEqual(result.accepted, false);
  const incoming = logs.filter((entry) => entry.level === 'incoming' && entry.msg.startsWith('Recebido'));
  assert.strictEqual(incoming.length, 1);
  assert.strictEqual(incoming[0].details.category, 'message.incoming');
  assert.strictEqual(incoming[0].details.content, 'Oii');
});

testAsync('mensagem: falha no callback libera a chave e nova tentativa nao duplica historico', async () => {
  let calls = 0;
  const { mgr, logs, rendered } = makeIncomingManager(async () => {
    calls++;
    if (calls === 1) throw new Error('falha temporaria');
    return { ok: true, accepted: true };
  });
  const msg = makeIncomingMessage();
  const first = await mgr.handleMessage('zap-lid', msg);
  const second = await mgr.handleMessage('zap-lid', msg);
  assert.strictEqual(first.retry, true);
  assert.strictEqual(second.accepted, true);
  assert.strictEqual(calls, 2);
  assert.strictEqual(logs.filter((entry) => entry.level === 'incoming' && entry.msg.startsWith('Recebido')).length, 1);
  assert.strictEqual(rendered.filter(([event]) => event === 'whatsapp-message').length, 1);
  assert.strictEqual(mgr.conversations.get('zap-lid').get('166687848546375@lid').messages.length, 1);
});

testAsync('mensagem: LID usa o numero real do cache e atualiza o contato', async () => {
  let received = null;
  const { mgr } = makeIncomingManager(async (messageData) => {
    received = messageData;
    return { ok: true, accepted: true };
  });
  mgr.conversations.set('zap-lid', new Map([['166687848546375@lid', {
    contact: { id: '166687848546375@lid', name: 'Mae', number: '553299203662' },
    messages: [],
    lastMessage: null
  }]]));
  await mgr.handleMessage('zap-lid', makeIncomingMessage());
  assert.strictEqual(received.contact.number, '553299203662');
  assert.strictEqual(received.contact.id, '553299203662@s.whatsapp.net');
  assert.strictEqual(received.chat.id, '166687848546375@lid');
  assert.strictEqual(mgr.conversations.get('zap-lid').get('166687848546375@lid').contact.id, '553299203662@s.whatsapp.net');
});

testAsync('mensagem: autochat continua sendo enviado para a IA', async () => {
  let received = null;
  const { mgr, logs } = makeIncomingManager(async (messageData) => {
    received = messageData;
    return { ok: true, accepted: true };
  });
  const msg = makeIncomingMessage({
    id: { fromMe: true, remote: '553299344496@c.us', id: '5' },
    from: '553299344496@c.us',
    to: '553299344496@c.us',
    fromMe: true,
    getChat: async () => ({ id: { _serialized: '553299344496@c.us' }, name: 'Eu', isGroup: false })
  });
  await mgr.handleMessage('zap-lid', msg, { fromMessageCreate: true });
  assert.ok(received);
  assert.strictEqual(received.selfChat, true);
  const incoming = logs.filter((entry) => entry.level === 'incoming' && entry.msg.startsWith('Recebido'));
  assert.strictEqual(incoming.length, 1);
  assert.strictEqual(incoming[0].details.actor, 'owner');
});

const MEDIA = { data: 'aGVsbG8=', mimeType: 'image/png', name: 'menu.png' };

testAsync('REGRESSAO: sendMedia com retorno undefined chama sendMessage UMA vez', async () => {
  const { mgr, state } = makeManager(() => undefined);
  const r = await mgr.sendMedia('zap1', '5511999999999', MEDIA);
  assert.deepStrictEqual(r, { success: true });
  assert.strictEqual(state.calls, 1, `esperava 1 envio, houve ${state.calls}`);
});

testAsync('sendMedia: falha transitoria tenta de novo e envia 1 vez', async () => {
  const { mgr, state } = makeManager((n) => { if (n === 1) throw new Error('pagina recarregando'); return undefined; });
  const r = await mgr.sendMedia('zap1', '5511999999999', MEDIA);
  assert.deepStrictEqual(r, { success: true });
  assert.strictEqual(state.calls, 2, `esperava 2 chamadas, houve ${state.calls}`);
});

testAsync('sendMedia: falha total para em 3 tentativas (sem loop infinito)', async () => {
  const { mgr, state } = makeManager(() => { throw new Error('sempre falha'); });
  await assert.rejects(() => mgr.sendMedia('zap1', '5511999999999', MEDIA));
  assert.strictEqual(state.calls, 3, `esperava 3 chamadas, houve ${state.calls}`);
});

testAsync('sendMedia: zap desconectado lanca erro sem chamar a pagina', async () => {
  const mgr = new WhatsAppManager(null);
  await assert.rejects(() => mgr.sendMedia('naoexiste', '5511999999999', MEDIA), /nao esta conectado/);
});

// ============ RESPOSTA DO DONO (a IA nao responde por cima) ============
testAsync('dono: markOwnerReply guarda o horario e so vale DEPOIS da mensagem', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.clients.set('zap1', { status: 'ready', messages: new Map() });
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 0), false);
  mgr.markOwnerReply('zap1', '5511999999999@c.us', 1000);
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 999), true);
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 1000), false, 'resposta no mesmo segundo nao conta');
  mgr.markOwnerReply('zap1', '5511999999999@c.us', 500); // mais antigo: nao regride
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 0), true);
});

testAsync('dono: getChat falho nao perde historico e reentrega nao duplica', async () => {
  const mgr = new WhatsAppManager(null);
  const lid = '142958774997157@lid';
  mgr.conversations.set('zap1', new Map([[lid, {
    contact: { id: '553299344496@s.whatsapp.net', name: 'Maria', number: '553299344496' },
    messages: [],
    lastMessage: null
  }]]));
  mgr.persistContacts = () => {};
  mgr.sendToRenderer = () => {};
  const msg = {
    id: 'owner-1',
    body: 'oi',
    hasMedia: false,
    timestamp: 123,
    getChat: async () => { throw new Error('r'); }
  };

  await mgr._recordOwnerMessage('zap1', msg, lid);
  await mgr._recordOwnerMessage('zap1', msg, lid);

  const conv = mgr.conversations.get('zap1').get(lid);
  assert.strictEqual(conv.messages.length, 1);
  assert.strictEqual(conv.messages[0].origin, 'owner');
  assert.strictEqual(conv.messages[0].chat.id, lid);
  assert.strictEqual(conv.messages[0].contact.number, '553299344496');
});

testAsync('dono: hasOwnerReplied confere ao vivo (fromMe nao-web)', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.clients.set('zap1', { status: 'ready', messages: new Map(), client: {
    getChatById: async () => ({ fetchMessages: async () => ([
      { id: { fromMe: false, remote: 'x', id: 'a' }, fromMe: false, timestamp: 100, body: 'oi' },
      { id: { fromMe: true, remote: 'x', id: 'b' }, fromMe: true, deviceType: 'android', timestamp: 200, body: 'ja respondi' }
    ]) })
  } });
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 150, { live: true }), true);
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 250, { live: true }), false);
});

testAsync('dono: envio da propria sessao web NAO conta como resposta do dono', async () => {
  const mgr = new WhatsAppManager(null);
  mgr.clients.set('zap1', { status: 'ready', messages: new Map(), client: {
    getChatById: async () => ({ fetchMessages: async () => ([
      { id: { fromMe: true, remote: 'x', id: 'c' }, fromMe: true, deviceType: 'web', timestamp: 200 }
    ]) })
  } });
  assert.strictEqual(await mgr.hasOwnerReplied('zap1', '5511999999999@c.us', 100, { live: true }), false);
});

testAsync('dono: replyMessage cita a mensagem em cache', async () => {
  const mgr = new WhatsAppManager(null);
  let replied = null;
  const quoted = { reply: async (t) => { replied = t; return { id: { fromMe: true, remote: 'x', id: 'z' } }; } };
  mgr.clients.set('zap1', { status: 'ready', messages: new Map([['false_1@c.us', quoted]]), pendingAiSends: [] });
  const r = await mgr.replyMessage('zap1', '5511999999999', 'Beleza', 'false_1@c.us');
  assert.strictEqual(replied, 'Beleza');
  assert.strictEqual(r.quoted, true);
});

testAsync('dono: replyMessage sem mensagem em cache cai no envio normal', async () => {
  const { mgr, state } = makeManager(() => undefined);
  const r = await mgr.replyMessage('zap1', '5511999999999', 'oi', 'nao_existe');
  assert.strictEqual(state.calls, 1);
  assert.strictEqual(r.success, true);
});

// ================= HORARIO DE ATENDIMENTO =================
const { isWithinWorkHours } = require(path.join(root, 'src', 'js', 'work-hours'));
const { isContactBlocked } = require(path.join(root, 'src', 'core', 'messaging', 'pipeline'));

test('bloqueio: lista vazia ou sem candidatos nunca bloqueia', () => {
  assert.strictEqual(isContactBlocked(['5511999999999@c.us'], []), false);
  assert.strictEqual(isContactBlocked([], ['5511999999999@s.whatsapp.net']), false);
  assert.strictEqual(isContactBlocked(['', null, undefined], ['5511999999999@s.whatsapp.net']), false);
});

test('bloqueio: bate JID igual e formatos diferentes do mesmo numero', () => {
  const blocked = ['553299344496@s.whatsapp.net'];
  assert.strictEqual(isContactBlocked(['553299344496@c.us'], blocked), true, 'c.us vs s.whatsapp.net');
  assert.strictEqual(isContactBlocked(['553299344496@s.whatsapp.net'], blocked), true);
  assert.strictEqual(isContactBlocked(['553299344496'], blocked), true, 'so numero');
});

test('bloqueio: mensagem via @lid bate pelo numero do contato resolvido', () => {
  const blocked = ['553299344496@s.whatsapp.net'];
  // WhatsApp entrega por @lid (hash), mas o contact.number resolvido e o real.
  assert.strictEqual(isContactBlocked(['111222333444555@lid', '553299344496@s.whatsapp.net'], blocked), true);
  assert.strictEqual(isContactBlocked(['111222333444555@lid'], blocked), false, 'lid sozinho nao bate');
});

test('bloqueio: entrada salva como @lid bate quando a mensagem chega por @lid', () => {
  const blocked = ['111222333444555@s.whatsapp.net'];
  assert.strictEqual(isContactBlocked(['111222333444555@lid'], blocked), true);
});

test('bloqueio: sufixo de aparelho (:12) e DDI 55 nao quebram a comparacao', () => {
  const blocked = ['553299344496:12@c.us'];
  assert.strictEqual(isContactBlocked(['553299344496@c.us'], blocked), true);
  assert.strictEqual(isContactBlocked(['3299344496'], ['553299344496@s.whatsapp.net']), true, 'sem DDI');
  assert.strictEqual(isContactBlocked(['553299344496'], ['3299344496']), true, 'com DDI');
  assert.strictEqual(isContactBlocked(['553299344497@c.us'], ['553299344496@s.whatsapp.net']), false);
});

test('bloqueio: numero de outro zap nao bloqueia', () => {
  assert.strictEqual(isContactBlocked(['553299999999@c.us'], ['553288888888@s.whatsapp.net']), false);
});

test('horario: desativado nao bloqueia nunca', () => {
  assert.strictEqual(isWithinWorkHours(null), true);
  assert.strictEqual(isWithinWorkHours({ enabled: false, start: '08:00', end: '18:00' }), true);
});

test('horario: dentro e fora da janela normal', () => {
  const wh = { enabled: true, start: '08:00', end: '18:00' };
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 10, 0)), true);
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 7, 59)), false);
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 18, 0)), false, 'hora final e exclusiva');
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 17, 59)), true);
});

test('horario: janela que vira o dia (22:00 -> 06:00)', () => {
  const wh = { enabled: true, start: '22:00', end: '06:00' };
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 23, 0)), true);
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 5, 0)), true);
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 5, 12, 0)), false);
});

test('horario: dias da janela noturna incluem a madrugada do dia seguinte', () => {
  const wh = { enabled: true, start: '22:00', end: '06:00', days: [5] };
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 9, 23, 0)), true, 'sexta a noite');
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 10, 5, 0)), true, 'sabado de madrugada');
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 10, 23, 0)), false, 'sabado a noite');
  assert.strictEqual(isWithinWorkHours(wh, new Date(2026, 0, 9, 12, 0)), false, 'sexta de dia');
});

test('horario: dias da semana (vazio = todos)', () => {
  const seg = new Date(2026, 0, 5, 10, 0);
  const dom = new Date(2026, 0, 4, 10, 0);
  assert.strictEqual(seg.getDay(), 1);
  assert.strictEqual(dom.getDay(), 0);
  assert.strictEqual(isWithinWorkHours({ enabled: true, start: '00:00', end: '23:59', days: [1] }, seg), true);
  assert.strictEqual(isWithinWorkHours({ enabled: true, start: '00:00', end: '23:59', days: [1] }, dom), false);
  assert.strictEqual(isWithinWorkHours({ enabled: true, start: '00:00', end: '23:59', days: [] }, dom), true);
});

test('horario: configuracao invalida nao bloqueia', () => {
  assert.strictEqual(isWithinWorkHours({ enabled: true, start: 'xx', end: '18:00' }), true);
  assert.strictEqual(isWithinWorkHours({ enabled: true, start: '08:00', end: '08:00' }), true, 'janela de 24h');
});

test('horario: usa o fuso configurado (servidor roda em UTC)', () => {
  const wh = { enabled: true, start: '22:00', end: '23:30', days: [0], tz: 'America/Sao_Paulo' };
  assert.strictEqual(isWithinWorkHours(wh, new Date('2026-01-05T02:00:00Z')), true, 'domingo 23h em SP');
  assert.strictEqual(
    isWithinWorkHours({ enabled: true, start: '22:00', end: '23:30', days: [1], tz: 'UTC' }, new Date('2026-01-05T02:00:00Z')),
    false, 'mesmo instante em UTC seria segunda 02h');
  assert.strictEqual(
    isWithinWorkHours({ enabled: true, start: '08:00', end: '18:00', tz: 'Fuso/Invalido' }, new Date()),
    isWithinWorkHours({ enabled: true, start: '08:00', end: '18:00' }, new Date()),
    'fuso invalido cai para a hora do sistema');
});

test('horario: main.js e o painel usam o horario de atendimento', () => {
  const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(root, 'src', 'core', 'messaging', 'pipeline.js'), 'utf8');
  assert.ok((mainSrc + coreSrc).includes('isWithinWorkHours'), 'main.js nao checa o horario');
  assert.ok((mainSrc + coreSrc).includes('Fora do horario de atendimento'), 'sem log ao ignorar fora do horario');
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  assert.ok(html.includes('panelWorkHours'), 'painel sem opcao de horario');
  assert.ok(html.includes('panelWorkStart') && html.includes('panelWorkEnd'), 'painel sem campos de hora');
  const appSrc = fs.readFileSync(path.join(root, 'src', 'js', 'app.js'), 'utf8');
  assert.ok(appSrc.includes('workHours'), 'app.js nao persiste o horario');
  assert.ok(appSrc.includes('resolvedOptions'), 'app.js nao grava o fuso (servidor roda em UTC)');
});

test('apagar zap: fluxo completo sem prompt (Electron nao suporta)', () => {
  const appSrc = fs.readFileSync(path.join(root, 'src', 'js', 'app.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const syncSrc = fs.readFileSync(path.join(root, 'src', 'js', 'server-sync.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  assert.ok(!/[^.\w]prompt\(/.test(appSrc), 'app.js usa prompt(), que nao funciona no Electron');
  assert.ok(appSrc.includes('deleteZapCompletely'), 'app.js sem fluxo completo de exclusao');
  assert.ok(appSrc.includes('serverSyncNow()'), 'exclusao nao sincroniza com o servidor');
  assert.ok(appSrc.includes('serverDeleteZapSession'), 'exclusao nao apaga a sessao');
  assert.ok(html.includes('deleteZapModal') && html.includes('confirmDeleteZap'), 'modal de exclusao ausente');
  assert.ok(mainSrc.includes("'server-delete-zap-session'"), 'main.js sem IPC de remocao de sessao');
  assert.ok(syncSrc.includes("'trainings', id"), 'server-sync nao remove treinos do zap');
});

// ================= MEMORIA / HISTORICO DE CONVERSAS =================
const os = require('os');
const TMP_CONV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-store-'));

function at(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

function newStore(options) {
  // As datas dos testes sao fixas (2026-09). Sem desligar a poda por idade,
  // as conversas passariam de 30 dias conforme o calendario real avanca e os
  // testes falhariam sozinhos. O teste especifico de poda passa suas opcoes.
  return new ConversationStore(null, Object.assign({ maxAgeDays: 3650 }, options || {}));
}

function convMsg(body) {
  return {
    zapId: 'z1',
    body,
    from: '551199999@c.us',
    chat: { id: 'c1' },
    contact: { name: 'Joao' }
  };
}

function convConfig(conversationInfo) {
  return {
    aiName: '',
    personality: 'padrao',
    area: '',
    customPrompt: '',
    provider: { name: 'Teste' },
    model: { id: 'm1' },
    trainings: [],
    conversationInfo: conversationInfo || null
  };
}

test('MEMORIA: primeira mensagem abre uma conversa nova', () => {
  const s = newStore();
  const r = s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  assert.strictEqual(r.created, true);
  assert.strictEqual(r.conversation.day, '2026-09-27');
  assert.strictEqual(r.conversation.endedAt, null);
  assert.strictEqual(r.conversation.messages.length, 0);
});

test('MEMORIA: mensagem seguinte no mesmo dia continua na MESMA conversa', () => {
  const s = newStore();
  const a = s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0)).conversation;
  s.append('z1', 'c1', 'user', 'oi');
  const b = s.ensure('z1', 'c1', at(2026, 9, 27, 23, 50)).conversation;
  assert.strictEqual(b.id, a.id);
  assert.strictEqual(b.messages.length, 1);
  assert.strictEqual(s.history('z1', 'c1').length, 1);
});

test('MEMORIA: apos 00:00 a conversa anterior fecha e abre outra vazia', () => {
  const s = newStore();
  const a = s.ensure('z1', 'c1', at(2026, 9, 27, 23, 0)).conversation;
  s.append('z1', 'c1', 'user', 'boa noite');
  const r = s.ensure('z1', 'c1', at(2026, 9, 28, 0, 5));
  assert.strictEqual(r.created, true);
  assert.notStrictEqual(r.conversation.id, a.id);
  assert.strictEqual(a.endedAt, at(2026, 9, 28, 0, 0), 'finalizada exatamente as 00:00');
  assert.strictEqual(s.history('z1', 'c1').length, 0, 'conversa nova comeca sem historico');
});

test('MEMORIA: rollOver das 00:00 fecha conversa mesmo com o app desligado', () => {
  const s = newStore();
  const a = s.ensure('z1', 'c1', at(2026, 9, 27, 23, 30)).conversation;
  assert.strictEqual(s.rollOver(at(2026, 9, 28, 0, 2)), true);
  assert.strictEqual(a.endedAt, at(2026, 9, 28, 0, 0));
  assert.strictEqual(s.rollOver(at(2026, 9, 28, 0, 3)), false, 'segunda chamada nao muda nada');
  const b = s.ensure('z1', 'c1', at(2026, 9, 28, 8, 0));
  assert.strictEqual(b.created, true);
});

test('MEMORIA: cada contato tem a sua propria conversa', () => {
  const s = newStore();
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  s.ensure('z1', 'c2', at(2026, 9, 27, 10, 0));
  s.append('z1', 'c1', 'user', 'fala do c1');
  assert.strictEqual(s.history('z1', 'c1').length, 1);
  assert.strictEqual(s.history('z1', 'c2').length, 0);
  assert.strictEqual(s.countFor('z1', 'c1'), 1);
  assert.strictEqual(s.countFor('z1', 'c2'), 1);
});

test('MEMORIA: historico persiste em disco e volta ao reiniciar o app', () => {
  const file = path.join(TMP_CONV_DIR, `conv-${Date.now()}.json`);
  const s1 = new ConversationStore(file, { maxAgeDays: 3650 });
  s1.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  s1.append('z1', 'c1', 'user', 'quanto custa?');
  s1.append('z1', 'c1', 'assistant', 'R$ 50');
  s1.flush();
  assert.ok(fs.existsSync(file));

  const s2 = new ConversationStore(file, { maxAgeDays: 3650 });
  assert.strictEqual(s2.history('z1', 'c1').length, 2);
  assert.deepStrictEqual(s2.history('z1', 'c1')[1], { role: 'assistant', content: 'R$ 50' });
  const r = s2.ensure('z1', 'c1', at(2026, 9, 27, 18, 0));
  assert.strictEqual(r.created, false, 'no mesmo dia reaproveita a conversa');
  const r2 = s2.ensure('z1', 'c1', at(2026, 9, 28, 18, 0));
  assert.strictEqual(r2.created, true, 'no dia seguinte abre conversa nova');
  fs.rmSync(file, { force: true });
});

test('MEMORIA: arquivo corrompido nao derruba o app', () => {
  const file = path.join(TMP_CONV_DIR, `broken-${Date.now()}.json`);
  fs.writeFileSync(file, 'nao e json {');
  const s = new ConversationStore(file);
  assert.strictEqual(s.conversations.length, 0);
  assert.strictEqual(s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0)).created, true);
  fs.rmSync(file, { force: true });
});

test('MEMORIA: historico do contato e cortado no limite configurado', () => {
  const s = newStore({ maxMessagesPerConversation: 4 });
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  for (let i = 1; i <= 10; i++) s.append('z1', 'c1', i % 2 ? 'user' : 'assistant', `msg ${i}`);
  const h = s.history('z1', 'c1');
  assert.strictEqual(h.length, 4);
  assert.strictEqual(h[3].content, 'msg 10');
  assert.strictEqual(h[0].content, 'msg 7');
});

test('MEMORIA: limpar historico por contato e por zap', () => {
  const s = newStore();
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  s.append('z1', 'c1', 'user', 'a');
  s.ensure('z2', 'c1', at(2026, 9, 27, 10, 0));
  s.append('z2', 'c1', 'user', 'b');
  assert.strictEqual(s.clearForChat('z1', 'c1'), 1);
  assert.strictEqual(s.history('z1', 'c1').length, 0);
  assert.strictEqual(s.history('z2', 'c1').length, 1);
  assert.strictEqual(s.clearForZap('z2'), 1);
  assert.strictEqual(s.history('z2', 'c1').length, 0);
});

test('MEMORIA: conversas em excesso sao removidas (guarda so as mais novas)', () => {
  const s = newStore({ maxConversationsPerChat: 2, maxAgeDays: 3650 });
  const createdIds = [];
  for (let d = 1; d <= 5; d++) {
    const r = s.ensure('z1', 'c1', at(2026, 9, d, 10, 0));
    createdIds.push(r.conversation.id);
    s.append('z1', 'c1', 'user', `dia ${d}`);
    r.conversation.endedAt = at(2026, 9, d + 1, 0, 0);
  }
  assert.strictEqual(s.countFor('z1', 'c1'), 2, 'so as 2 conversas mais novas ficam');
  const kept = s.conversations.filter(c => c.key === 'z1|c1').map(c => c.id);
  assert.ok(kept.includes(createdIds[4]));
  assert.ok(kept.includes(createdIds[3]));
  assert.ok(!kept.includes(createdIds[0]));
});

test('MEMORIA: endOfDay marca exatamente as 00:00 do dia seguinte', () => {
  assert.strictEqual(ConversationStore.endOfDay('2026-09-27'), at(2026, 9, 28, 0, 0));
  assert.strictEqual(ConversationStore.dayKey(at(2026, 9, 27, 23, 59)), '2026-09-27');
  assert.strictEqual(ConversationStore.dayKey(at(2026, 9, 28, 0, 1)), '2026-09-28');
});

function makeStoreAiFixed(store, reply) {
  const ai = new AIResponder();
  ai.setHistoryStore(store);
  const calls = [];
  ai.callAI = async (provider, model, messages) => {
    calls.push(messages.map(m => ({ role: m.role, content: m.content })));
    return typeof reply === 'function' ? reply(calls.length) : (reply || 'Certo, ja anotei.');
  };
  return { ai, calls };
}

testAsync('MEMORIA IA: 1a resposta registra user + assistant no historico', async () => {
  const s = newStore();
  const { ai, calls } = makeStoreAiFixed(s);
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  const r = await ai.generateResponse(convMsg('oi'), convConfig(null), undefined);
  assert.strictEqual(r, 'Certo, ja anotei.');
  assert.deepStrictEqual(s.history('z1', 'c1'), [
    { role: 'user', content: 'oi' },
    { role: 'assistant', content: 'Certo, ja anotei.' }
  ]);
  assert.strictEqual(calls[0].length, 2, 'system + a mensagem atual');
  assert.strictEqual(calls[0][0].role, 'system');
  assert.strictEqual(calls[0][1].content, 'oi');
});

testAsync('MEMORIA IA: 2a mensagem leva o historico da 1a para o modelo', async () => {
  const s = newStore();
  const { ai, calls } = makeStoreAiFixed(s);
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  await ai.generateResponse(convMsg('oi'), convConfig(null), undefined);
  await ai.generateResponse(convMsg('quanto custa?'), convConfig({ label: '10:00', count: 2 }), undefined);

  assert.strictEqual(calls.length, 2);
  const msgs = calls[1];
  assert.strictEqual(msgs[msgs.length - 1].content, 'quanto custa?');
  assert.deepStrictEqual(msgs.slice(1).map(m => m.content),
    ['oi', 'Certo, ja anotei.', 'quanto custa?']);
  assert.ok(msgs[0].content.includes('MEMORIA DA CONVERSA ATUAL'), 'prompt explica a memoria');
  assert.strictEqual(s.history('z1', 'c1').length, 4);
});

testAsync('MEMORIA IA: falha total nao deixa mensagem pendurada no historico', async () => {
  const s = newStore();
  const { ai } = makeStoreAiFixed(s, () => { throw new Error('API fora do ar'); });
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  const r = await ai.generateResponse(convMsg('oi'), convConfig(null), undefined);
  assert.strictEqual(r, null);
  assert.strictEqual(s.history('z1', 'c1').length, 0, 'nada e memorizado sem resposta');
});

testAsync('MEMORIA IA: marcadores nao ficam gravados no historico', async () => {
  const s = newStore();
  const { ai } = makeStoreAiFixed(s, 'Aqui esta:[QUEBRA]Bom apetite! [SEND_IMAGE:img_1]');
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  await ai.generateResponse(convMsg('me mande o cardapio'), convConfig(null), undefined);
  ai.updateLastAssistant('z1', 'c1', 'Aqui esta: Bom apetite!');
  const h = s.history('z1', 'c1');
  assert.strictEqual(h.length, 2);
  assert.strictEqual(h[1].content, 'Aqui esta: Bom apetite!');
  assert.strictEqual(h[1].content.includes('[SEND_IMAGE'), false);
  assert.strictEqual(h[1].content.includes('[QUEBRA]'), false);
});

testAsync('MEMORIA IA: midia enviada vira registro legivel no historico', async () => {
  const s = newStore();
  const { ai } = makeStoreAiFixed(s, 'Aqui esta');
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  await ai.generateResponse(convMsg('me mande o cardapio'), convConfig(null), undefined);
  ai.updateLastAssistant('z1', 'c1', 'Aqui esta');
  s.append('z1', 'c1', 'assistant', '[enviou imagem: Cardapio salgados]');
  const h = s.history('z1', 'c1');
  assert.strictEqual(h.length, 3);
  assert.ok(h[2].content.includes('Cardapio salgados'));
  assert.strictEqual(s.info('z1', 'c1').count, 3);
});

test('MEMORIA IA: turnos cortados por quantidade mantem user/assistant', () => {
  const ai = new AIResponder();
  const hist = [];
  for (let i = 1; i <= 60; i++) {
    hist.push({ role: 'user', content: `u${i}` });
    hist.push({ role: 'assistant', content: `a${i}` });
  }
  const turns = ai.buildHistoryTurns(hist);
  assert.strictEqual(turns.length, ai.HISTORY_MAX_MESSAGES);
  assert.strictEqual(turns[0].role, 'user');
  assert.strictEqual(turns[turns.length - 1].content, 'a60');
  assert.ok(turns[0].content.startsWith('u'));
});

test('MEMORIA IA: turnos tambem cortados por quantidade de caracteres', () => {
  const ai = new AIResponder();
  ai.HISTORY_MAX_CHARS = 50;
  const turns = ai.buildHistoryTurns([
    { role: 'user', content: 'x'.repeat(30) },
    { role: 'assistant', content: 'y'.repeat(30) },
    { role: 'user', content: 'z'.repeat(30) }
  ]);
  assert.strictEqual(turns.length, 1);
  assert.strictEqual(turns[0].content, 'z'.repeat(30));
});

test('MEMORIA IA: historico nunca comeca com uma fala da IA', () => {
  const ai = new AIResponder();
  const turns = ai.buildHistoryTurns([
    { role: 'assistant', content: 'perdida' },
    { role: 'user', content: 'ola' },
    { role: 'assistant', content: 'oi!' }
  ]);
  assert.strictEqual(turns.length, 2);
  assert.strictEqual(turns[0].role, 'user');
});

test('MEMORIA IA: bloco de memoria so entra no prompt quando ja ha historico', () => {
  const ai = new AIResponder();
  const sem = ai.getSystemPrompt({ personality: 'padrao', trainings: [], conversationInfo: { label: '10:00', count: 0 } });
  const com = ai.getSystemPrompt({ personality: 'padrao', trainings: [], conversationInfo: { label: '10:00', count: 4 } });
  assert.strictEqual(sem.includes('MEMORIA DA CONVERSA ATUAL'), false);
  assert.ok(com.includes('MEMORIA DA CONVERSA ATUAL'));
  assert.ok(com.includes('4 mensagens'));
  assert.ok(com.indexOf('MEMORIA DA CONVERSA ATUAL') < com.indexOf('FORMATO DA RESPOSTA'),
    'memoria vem antes do formato, que continua por ultimo');
});

test('MEMORIA: main.js agenda a virada 00:00 e injeta a memoria no fluxo', () => {
  const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(root, 'src', 'core', 'messaging', 'pipeline.js'), 'utf8');
  assert.ok(src.includes('function scheduleMidnightRollover()'), 'agenda a virada de dia');
  assert.ok(src.includes('conversationStore.rollOver'), 'fecha conversas as 00:00');
  assert.ok(src.includes('initConversationStore()'), 'inicializa o store');
  assert.ok(/new AIResponder\(\);\s*\r?\n\s*initConversationStore\(\)/.test(src), 'inicializa depois de criar o AIResponder');
  assert.ok((src + coreSrc).includes('conversationInfo'), 'passa o contexto de memoria para o prompt');
  assert.ok(src.includes('setHistoryStore'), 'conecta o store ao AIResponder');
  assert.ok(src.includes('conversations.json'), 'grava o historico em disco');
  assert.ok(src.includes('conversationStore.flush()'), 'salva ao fechar o app');
});

// --------------------- MEMORIA DE CONVERSAS (3 DIAS) ---------------------
test('MEMORIA 3 DIAS: recentHistory junta dias anteriores e ignora a conversa atual', () => {
  const s = newStore();
  const now = at(2026, 9, 28, 12, 0);
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  s.append('z1', 'c1', 'user', 'quero acai', at(2026, 9, 27, 10, 0));
  s.append('z1', 'c1', 'assistant', 'temos sim', at(2026, 9, 27, 10, 1));
  s.rollOver(at(2026, 9, 28, 0, 1));
  s.ensure('z1', 'c1', at(2026, 9, 28, 9, 0));
  s.append('z1', 'c1', 'user', 'bom dia', at(2026, 9, 28, 9, 0));

  const rec = s.recentHistory('z1', 'c1', { days: 3, now });
  assert.strictEqual(rec.length, 2, 'so as mensagens de ontem entram na memoria');
  assert.strictEqual(rec[0].content, 'quero acai');
  assert.strictEqual(rec[1].role, 'assistant');
});

test('MEMORIA 3 DIAS: fora da janela de 3 dias fica de fora', () => {
  const s = newStore();
  const now = at(2026, 9, 28, 12, 0);
  s.ensure('z1', 'c1', at(2026, 9, 20, 10, 0));
  s.append('z1', 'c1', 'user', 'antiga', at(2026, 9, 20, 10, 0));
  s.rollOver(at(2026, 9, 21, 0, 1));
  s.ensure('z1', 'c1', at(2026, 9, 28, 9, 0));
  assert.strictEqual(s.recentHistory('z1', 'c1', { days: 3, now }).length, 0);
});

test('MEMORIA 3 DIAS: memoryText formata com data/hora e quem falou', () => {
  const s = newStore();
  const now = at(2026, 9, 28, 12, 0);
  s.ensure('z1', 'c1', at(2026, 9, 27, 14, 32));
  s.append('z1', 'c1', 'user', 'oi, tudo bem?', at(2026, 9, 27, 14, 32));
  s.append('z1', 'c1', 'assistant', 'Tudo sim!', at(2026, 9, 27, 14, 33));
  s.rollOver(at(2026, 9, 28, 0, 1));
  s.ensure('z1', 'c1', at(2026, 9, 28, 9, 0));
  const txt = s.memoryText('z1', 'c1', { days: 3, now, maxChars: 6000 });
  assert.ok(txt.includes('[27/09 14:32] Cliente: oi, tudo bem?'), txt);
  assert.ok(txt.includes('[27/09 14:33] Atendente: Tudo sim!'), txt);
});

test('MEMORIA 3 DIAS: memoryText corta por tamanho mantendo o fim', () => {
  const s = newStore();
  const now = at(2026, 9, 28, 12, 0);
  s.ensure('z1', 'c1', at(2026, 9, 27, 10, 0));
  for (let i = 1; i <= 20; i++) s.append('z1', 'c1', 'user', `mensagem numero ${i}`, at(2026, 9, 27, 10, i));
  s.rollOver(at(2026, 9, 28, 0, 1));
  s.ensure('z1', 'c1', at(2026, 9, 28, 9, 0));
  const txt = s.memoryText('z1', 'c1', { days: 3, now, maxChars: 120 });
  assert.ok(txt.length <= 200, `memoria grande demais: ${txt.length}`);
  assert.ok(txt.includes('mensagem numero 20'), 'mantem as mais recentes');
});

test('MEMORIA IA: bloco MEMORIA DE CONVERSAS entra no prompt quando ha memoryText', () => {
  const ai = new AIResponder();
  const withMem = ai.getSystemPrompt({ personality: 'padrao', trainings: [], conversationInfo: { label: '10:00', count: 2, memoryText: '[27/09 14:32] Cliente: quero acai' } });
  assert.ok(withMem.includes('MEMORIA DE CONVERSAS'), 'bloco de memoria de dias anteriores ausente');
  assert.ok(withMem.includes('quero acai'), 'texto da memoria nao entrou no prompt');
  const sem = ai.getSystemPrompt({ personality: 'padrao', trainings: [], conversationInfo: { label: '10:00', count: 2 } });
  assert.strictEqual(sem.includes('MEMORIA DE CONVERSAS'), false);
});

test('MEMORIA 3 DIAS: main.js grava .txt e passa memoryText no prompt', () => {
  const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(root, 'src', 'core', 'messaging', 'pipeline.js'), 'utf8');
  const combined = src + coreSrc;
  assert.ok(combined.includes('MEMORY_DAYS'), 'janela de dias configuravel');
  assert.ok(combined.includes('conversationStore.memoryText'), 'usa o store para montar a memoria');
  assert.ok(combined.includes("'memorias'"), 'grava o arquivo .txt');
  assert.ok(combined.includes('memoryText'), 'injeta a memoria no prompt');
});

// --------------------- PONTUACAO HUMANA (SEM CARA DE IA) ---------------------
test('FORMATO: prompt proibe pontuacao de robo (! e ...) e "?" so em pergunta', () => {
  const ai = new AIResponder();
  const p = ai.getSystemPrompt({ personality: 'padrao', trainings: [] });
  assert.ok(p.includes('PONTUACAO HUMANA'), 'regra de pontuacao humana ausente no prompt');
  assert.ok(p.includes('NUNCA use ponto de exclamacao'), 'nao proibe o "!"');
  assert.ok(p.includes('NUNCA use "..."'), 'nao proibe o "..."');
  assert.ok(p.includes('"?" SOMENTE quando for pergunta'), 'nao limita o "?" a perguntas');
});

test('FORMATO: exemplos do prompt nao ensinam a IA a usar "!"', () => {
  const ai = new AIResponder();
  const secao = ai.buildNaturalTalkSection();
  assert.strictEqual(/Sim!|Beleza!|Entendi!|Tranquilo!|Bem-vindo!|Obrigado!|estamos abertos!/.test(secao), false,
    'exemplo com "!" ensina a IA a usar "!"');
});

test('monitor: verificacao saudavel e silenciosa e transicoes aparecem uma vez', () => {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  console.log = (...args) => lines.push(['log', ...args].join(' '));
  console.warn = (...args) => lines.push(['warn', ...args].join(' '));
  console.error = (...args) => lines.push(['error', ...args].join(' '));
  try {
    const health = { totalSessions: 1, healthySessions: 1, totalCriticalEvents: 99, sessions: [] };
    const monitor = new BotMonitor({ getSystemHealth: () => health });
    monitor.checkHealth();
    monitor.checkHealth();
    assert.strictEqual(lines.length, 0, 'verificacao saudavel nao pode poluir o log');

    health.totalSessions = 2;
    health.healthySessions = 1;
    monitor.checkHealth();
    monitor.checkHealth();
    assert.strictEqual(lines.length, 1, 'estado degradado repetido');
    assert.ok(lines[0].startsWith('warn [MONITOR] Sistema degradado'));

    health.healthySessions = 2;
    monitor.checkHealth();
    assert.strictEqual(lines.length, 2, 'recuperacao deve ser registrada uma vez');
    assert.ok(lines[1].startsWith('log [MONITOR] Sistema recuperado'));
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
});

test('criticos: eventos informativos nao entram no contador nem no console', () => {
  const mgr = new WhatsAppManager(null);
  mgr.sendToRenderer = () => {};
  const originalError = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try {
    ['session_ready', 'auto_reconnect_triggered', 'auto_reconnect_success', 'session_disconnected',
      'send_failed_retry', 'checkpoint_saved', 'session_recovery_started', 'session_recovery_success',
      'session_reconnect_success'].forEach((type) => mgr.logCriticalEvent('z1', type, type));
    assert.strictEqual(mgr.getCriticalEvents().length, 0);
    assert.strictEqual(lines.length, 0);

    mgr.logCriticalEvent('z1', 'heartbeat_timeout', 'WhatsApp sem resposta');
    assert.strictEqual(mgr.getCriticalEvents().length, 1);
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].includes('[CRITICAL][heartbeat_timeout]'));
  } finally {
    console.error = originalError;
  }
});

test('terminal: horario nao vira fonte do log critico', () => {
  const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const classifyMatch = src.match(/function classifyTerminalLevel\(msg\) \{[\s\S]*?\n\}/);
  const parseMatch = src.match(/function parseConsoleLine\(line\) \{[\s\S]*?\n\}/);
  assert.ok(classifyMatch && parseMatch, 'parser do terminal nao encontrado');
  const classify = vm.runInNewContext(`(${classifyMatch[0]})`);
  const parse = vm.runInNewContext(`(${parseMatch[0]})`, { classifyTerminalLevel: classify });
  const parsed = parse('2026-11-24T12:03:13.000Z [12:03:13][CRITICAL][heartbeat_timeout] Zap Z1: WhatsApp sem resposta');
  assert.strictEqual(parsed.source, 'CRITICAL');
  assert.strictEqual(parsed.level, 'error');
  assert.ok(parsed.msg.includes('[heartbeat_timeout] Zap Z1'));
});

test('terminal: alta demanda do provedor e pausa de fallback nao contam como erro', () => {
  const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const match = src.match(/function classifyTerminalLevel\(msg\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'classificador de terminal nao encontrado');
  const classify = vm.runInNewContext(`(${match[0]})`);
  assert.strictEqual(classify('Falha em Google AI Studio: This model is currently experiencing high demand.'), 'warn');
  assert.strictEqual(classify('Pulando Google AI Studio|gemini (falhou recentemente)'), 'info');
  assert.strictEqual(classify('Falha ao autenticar no WhatsApp'), 'error');
});

async function runPending() {
  for (const p of pending) {
    try {
      await p.fn();
      passed++;
    } catch (e) {
      failures.push({ name: p.name, error: e.message });
    }
  }

  console.log(`\n${passed} teste(s) passaram`);
  if (failures.length) {
    console.log(`\n${failures.length} FALHA(S):`);
    for (const f of failures) console.log(`  - ${f.name}\n      ${f.error}`);
    process.exitCode = 1;
  } else {
    console.log('TODOS OS TESTES PASSARAM');
  }
}

runPending();
