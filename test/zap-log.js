'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ZapLog = require('../src/js/zap-log');
const { ZapLogStore } = require('../src/core/zap-log-store');
const WhatsAppManager = require('../src/js/whatsapp-manager');
const { createMessagePipeline } = require('../src/core/messaging/pipeline');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push({ name, error: error.message });
    console.log(`FAIL - ${name}\n      ${error.message}`);
  }
}

function incoming(id, messageId, ts, content = 'oi') {
  return {
    id,
    zapId: 'zap-1',
    ts,
    seq: ts,
    type: 'incoming',
    category: 'message.incoming',
    actor: 'contact',
    chatId: '5511999999999@c.us',
    contactName: 'Maria',
    contactNumber: '5511999999999',
    messageId,
    content,
    msg: content
  };
}

function makeManager() {
  const manager = new WhatsAppManager(null);
  const logs = [];
  const rendered = [];
  manager.logToApp = (zapId, type, msg, details) => logs.push({ zapId, type, msg, details });
  manager.sendToRenderer = (...args) => rendered.push(args);
  manager.persistContacts = () => {};
  manager._setChatCursor = () => {};
  manager.clients.set('zap-1', {
    status: 'ready',
    messages: new Map(),
    chats: new Map(),
    loggedMessageKeys: new Set()
  });
  return { manager, logs, rendered };
}

(async () => {
  await test('zap log: mesma mensagem com IDs diferentes entra uma vez', () => {
    const buffer = ZapLog.createLogBuffer();
    assert.strictEqual(buffer.merge([incoming('a', 'm-1', 1000), incoming('b', 'm-1', 1001)]), 1);
    assert.strictEqual(buffer.list('zap-1').length, 1);
  });

  await test('zap log: cem mensagens identicas consecutivas viram um grupo com cem eventos internos', () => {
    const buffer = ZapLog.createLogBuffer();
    const events = Array.from({ length: 100 }, (_, index) => incoming(`e-${index}`, `m-${index}`, 1000 + index));
    buffer.merge(events);
    const groups = buffer.groups('zap-1');
    assert.strictEqual(groups.length, 1);
    assert.strictEqual(groups[0].count, 100);
    assert.strictEqual(groups[0].events.length, 100);
    assert.strictEqual(buffer.list('zap-1').length, 100);
  });

  await test('zap log: mensagem igual separada por outro evento nao volta ao grupo anterior', () => {
    const groups = ZapLog.groupEvents([
      incoming('a', 'm-1', 1000),
      incoming('b', 'm-2', 1001),
      { ...incoming('c', 'm-3', 1002), category: 'ai.response', content: 'resposta' },
      incoming('d', 'm-4', 1003)
    ]);
    assert.deepStrictEqual(groups.map(group => group.count), [2, 1, 1]);
  });

  await test('zap log: store persiste, deduplica e recarrega o historico', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-log-test-'));
    const file = path.join(dir, 'zap-logs.jsonl');
    try {
      const store = new ZapLogStore(file);
      assert.ok(store.append(incoming('a', 'm-1', 1000)));
      assert.strictEqual(store.append(incoming('b', 'm-1', 1001)), null);
      store.flush();
      const reloaded = new ZapLogStore(file);
      assert.strictEqual(reloaded.list('zap-1', 10).length, 1);
      assert.strictEqual(reloaded.list('zap-1', 10)[0].messageId, 'm-1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('zap log: auditoria registra opcoes sem expor prompt ou icone', () => {
    const changes = ZapLog.diffZap(
      { personality: 'jovem', blockedContacts: [], customPrompt: 'segredo', icon: 'data:image/png;base64,AAA' },
      { personality: 'especialista', blockedContacts: ['5511999999999'], customPrompt: 'outro segredo', icon: 'data:image/png;base64,BBB' }
    );
    const fields = new Map(changes.map(change => [change.field, change]));
    assert.strictEqual(fields.get('personality').afterText, 'especialista');
    assert.strictEqual(fields.get('blockedContacts').afterText, '1 contato(s)');
    assert.strictEqual(fields.get('customPrompt').before, null);
    assert.strictEqual(fields.get('customPrompt').after, null);
    assert.strictEqual(fields.get('icon').after, null);
  });

  await test('zap log: recebimento repetido pelo manager gera apenas um evento', () => {
    const { manager, logs } = makeManager();
    const msg = { id: { fromMe: false, remote: 'r', id: 'in-1' }, timestamp: 1000, type: 'chat' };
    const details = {
      category: 'message.incoming',
      actor: 'contact',
      chatId: '5511999999999@c.us',
      contactName: 'Maria',
      contactNumber: '5511999999999',
      content: 'oi',
      timestamp: 1000,
      msg: 'Recebido de Maria'
    };
    assert.strictEqual(manager._logIncomingOnce('zap-1', msg, details), true);
    assert.strictEqual(manager._logIncomingOnce('zap-1', msg, details), false);
    assert.strictEqual(logs.length, 1);
    assert.strictEqual(logs[0].details.category, 'message.incoming');
    assert.strictEqual(logs[0].details.ts, 1000000);
  });

  await test('zap log: envio da IA reentregue gera um evento canonico', () => {
    const { manager, logs, rendered } = makeManager();
    const sentMsg = { id: { fromMe: true, remote: 'r', id: 'out-1' } };
    manager._recordOutgoing('zap-1', '5511999999999@c.us', 'Resposta completa', 'ai', sentMsg);
    manager._recordOutgoing('zap-1', '5511999999999@c.us', 'Resposta completa', 'ai', sentMsg);
    const outgoing = logs.filter(entry => entry.details && entry.details.category === 'message.outgoing.ai');
    assert.strictEqual(outgoing.length, 1);
    assert.strictEqual(outgoing[0].details.content, 'Resposta completa');
    assert.strictEqual(rendered.filter(([event]) => event === 'whatsapp-message').length, 1);
  });

  await test('zap log: pipeline registra a resposta completa da IA antes do envio', async () => {
    const order = [];
    const logs = [];
    const manager = {
      sendMessage: async () => { order.push('send'); },
      hasOwnerReplied: async () => false
    };
    const provider = { name: 'Provedor', apiKey: 'chave' };
    const pipeline = createMessagePipeline({
      getWhatsapp: () => manager,
      getAiResponder: () => ({
        getModelsToTry: () => [{ provider, model: { id: 'modelo-1' } }],
        generateResponse: async () => 'Resposta completa da IA',
        isJunkResponse: () => false,
        splitMessages: (text) => [text]
      }),
      getConversationStore: () => null,
      loadZaps: () => [{ id: 'zap-1', enabled: true, autoReply: true, instantReply: true, model: 'modelo-1' }],
      loadProviders: () => [provider],
      loadTrainings: () => ({}),
      checkBillingActive: () => ({ active: true }),
      isServerPaused: () => false,
      isServerMode: () => false,
      log: (zapId, type, msg, details) => {
        logs.push({ zapId, type, msg, details });
        if (details && details.category === 'ai.response') order.push('ai.response');
      },
      typing: {
        send: async () => {},
        clear: async () => {},
        waitRealistic: async () => {}
      },
      paths: {}
    });
    const result = await pipeline.processMessage({
      zapId: 'zap-1',
      id: 'm-1',
      body: 'Oi',
      from: '5511999999999@c.us',
      to: '553299344496@c.us',
      fromMe: false,
      timestamp: Math.floor(Date.now() / 1000),
      type: 'chat',
      contact: { name: 'Maria', number: '5511999999999' },
      chat: { id: '5511999999999@c.us', isGroup: false }
    });
    assert.strictEqual(result.ok, true);
    const response = logs.find(entry => entry.details && entry.details.category === 'ai.response');
    assert.ok(response);
    assert.strictEqual(response.details.content, 'Resposta completa da IA');
    assert.deepStrictEqual(order, ['ai.response', 'send']);
  });

  await test('zap log: falha de disco mantem eventos pendentes para nova tentativa', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-log-fail-'));
    const store = new ZapLogStore(dir);
    try {
      assert.ok(store.append(incoming('a', 'm-1', 1000)));
      store.flush();
      assert.strictEqual(store.pending.length, 1);
      assert.strictEqual(store.list('zap-1', 10).length, 1);
    } finally {
      if (store.flushTimer) clearTimeout(store.flushTimer);
      store.flushTimer = null;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('zap log: fallback da resposta com citacao preserva o ator IA', async () => {
    const { manager } = makeManager();
    manager.clients.get('zap-1').messages = new Map();
    let sendArgs = null;
    manager.sendMessage = async (...args) => { sendArgs = args; return { success: true }; };
    await manager.replyMessage('zap-1', '5511999999999@c.us', 'Resposta', 'inexistente');
    assert.strictEqual(sendArgs[3].source, 'ai');
  });

  await test('zap log: auditoria cobre alteracoes completas e mantem historico por Zap aberto', () => {
    const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'js', 'app.js'), 'utf8');
    const ignoreSource = fs.readFileSync(path.join(__dirname, '..', 'data', '.gitignore'), 'utf8');
    assert.ok(mainSource.includes('providerAuditSnapshot'));
    assert.ok(mainSource.includes('trainingAuditSnapshot'));
    assert.ok(mainSource.includes('zapLogStore.flush();'));
    assert.ok(appSource.includes('zapLogBufferZapId !== openLogZapId'));
    assert.ok(ignoreSource.includes('**/zap-logs.jsonl'));
  });

  console.log(`\n${passed} teste(s) passaram`);
  if (failures.length) {
    console.error(`${failures.length} teste(s) falharam`);
    process.exit(1);
  }
  console.log('TODOS OS TESTES DE LOG DOS ZAPS PASSARAM');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
