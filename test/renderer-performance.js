'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'js', 'app.js'), 'utf8');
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

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push({ name, error: error.message });
    console.log(`FAIL - ${name}\n      ${error.message}`);
  }
}

function functionSource(name) {
  const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}`));
  if (!match) throw new Error(`funcao ${name} nao encontrada`);
  return match[0];
}

function createContext(extra = {}) {
  const context = {
    String,
    Number,
    RegExp,
    Set,
    Map,
    Promise,
    setTimeout,
    queueMicrotask,
    ...extra
  };
  vm.createContext(context);
  return context;
}

(async () => {
  const contacts = createContext();
  vm.runInContext([
    'phoneKeyVariants',
    'contactKeyMatch',
    'buildBlockedContactIndex',
    'contactAliases',
    'contactIsBlocked',
    'setContactAliasesBlocked',
    'setContactsBlocked'
  ].map(functionSource).join('\n'), contacts);

  test('renderer performance: variantes de telefone continuam equivalentes', () => {
    assert.deepStrictEqual(Array.from(contacts.phoneKeyVariants('5511999999999@c.us')), ['5511999999999', '11999999999']);
    assert.deepStrictEqual(Array.from(contacts.phoneKeyVariants('11999999999')), ['11999999999', '5511999999999']);
    assert.strictEqual(contacts.contactKeyMatch('5511999999999@c.us', '11999999999'), true);
    assert.strictEqual(contacts.contactKeyMatch('5511999999999@c.us', '11888888888'), false);
  });

  test('renderer performance: indice de bloqueados aceita JID e numero nacional', () => {
    const zap = { blockedContacts: ['5511999999999@c.us'] };
    const conv = { chatId: '11999999999@c.us', contact: { id: '11999999999@c.us', number: '11999999999' } };
    assert.strictEqual(contacts.contactIsBlocked(zap, conv), true);
    const index = contacts.buildBlockedContactIndex(zap);
    assert.strictEqual(contacts.contactIsBlocked(zap, conv, index), true);
  });

  test('renderer performance: bloqueio em massa nao duplica aliases', () => {
    const zap = { blockedContacts: [] };
    const conversations = [
      { chatId: '5511999999999@c.us', contact: { id: '5511999999999@c.us', number: '5511999999999' } },
      { chatId: '5511999999999@c.us', contact: { id: '5511999999999@c.us', number: '5511999999999' } },
      { chatId: '5511888887777@c.us', contact: { id: '5511888887777@c.us', number: '5511888887777' } }
    ];
    contacts.setContactsBlocked(zap, conversations, true);
    assert.strictEqual(new Set(zap.blockedContacts).size, zap.blockedContacts.length);
    assert.strictEqual(contacts.contactIsBlocked(zap, conversations[0]), true);
    assert.strictEqual(contacts.contactIsBlocked(zap, conversations[2]), true);
    contacts.setContactsBlocked(zap, conversations, false);
    assert.deepStrictEqual(Array.from(zap.blockedContacts), []);
  });

  const requests = createContext({
    contactConversationsPending: new Map(),
    window: { electronAPI: {} }
  });
  vm.runInContext(functionSource('fetchZapConversations'), requests);

  await testAsync('renderer performance: requisicoes simultaneas do mesmo Zap sao deduplicadas', async () => {
    let calls = 0;
    let release;
    requests.window.electronAPI.whatsappConversations = () => {
      calls++;
      return new Promise((resolve) => { release = resolve; });
    };
    const first = requests.fetchZapConversations('zap-1');
    const second = requests.fetchZapConversations('zap-1');
    await Promise.resolve();
    assert.strictEqual(calls, 1);
    release([{ chatId: '1@c.us' }]);
    assert.deepStrictEqual(await first, await second);
    assert.strictEqual(requests.contactConversationsPending.size, 0);
  });

  const channel = {
    port1: {},
    port2: { postMessage() { queueMicrotask(() => channel.port1.onmessage()); } }
  };
  const scheduler = createContext({
    MessageChannel: function MessageChannel() { return channel; },
    uiYieldChannel: channel,
    uiYieldQueue: []
  });
  channel.port1.onmessage = () => {
    const callbacks = scheduler.uiYieldQueue.splice(0);
    for (const resolve of callbacks) resolve();
  };
  vm.runInContext(functionSource('yieldToUI'), scheduler);

  await testAsync('renderer performance: lotes liberam o thread sem depender de timers', async () => {
    await Promise.all([scheduler.yieldToUI(), scheduler.yieldToUI(), scheduler.yieldToUI()]);
    assert.strictEqual(scheduler.uiYieldQueue.length, 0);
  });

  const dates = createContext({
    TIME_FORMATTER: new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' })
  });
  vm.runInContext(functionSource('formatTime'), dates);

  test('renderer performance: formatacao de horario preserva o texto', () => {
    const timestamp = 1700000000;
    const expected = new Date(timestamp * 1000).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    assert.strictEqual(dates.formatTime(timestamp), expected);
    assert.strictEqual(dates.formatTime(0), '');
    assert.strictEqual(dates.formatTime('invalido'), '');
  });

  test('renderer performance: listas usam lotes e delegacao de eventos', () => {
    assert.ok(source.includes('container.insertAdjacentHTML(\'beforeend\', html)'));
    assert.ok(source.includes('container.onchange = (event) =>'));
    assert.ok(source.includes('container.onclick = (event) =>'));
    assert.ok(source.includes('filterConversationsDOM(container)'));
  });

  const activity = createContext();
  vm.runInContext([
    'buildDailyActivity',
    'formatActivityPeak',
    'smoothLinePath'
  ].map(functionSource).join('\n'), activity);

  test('renderer UI: log usa eventos canonicos e renderizacao segura', () => {
    assert.ok(source.includes('window.electronAPI.onZapLog'));
    assert.ok(source.includes('zapLogBuffer.groups(zapId)'));
    assert.ok(source.includes('message.textContent = event.content || event.msg;'));
    assert.strictEqual(source.includes('onWhatsAppLog'), false);
  });

  test('renderer UI: atividade diaria tem 24 horas e acumulado correto', () => {
    const hourly = new Array(24).fill(0);
    hourly[0] = 2;
    hourly[9] = 3;
    hourly[23] = 1;
    const buckets = activity.buildDailyActivity(hourly);
    assert.strictEqual(buckets.length, 24);
    assert.strictEqual(buckets[0].cumulative, 2);
    assert.strictEqual(buckets[9].cumulative, 5);
    assert.strictEqual(buckets[23].cumulative, 6);
    assert.strictEqual(activity.formatActivityPeak(buckets), 'Pico às 09h: 3 respostas');
  });

  test('renderer UI: curva suave nao ultrapassa a direita do grafico', () => {
    const controls = [];
    const ctx = {
      moveTo() {},
      bezierCurveTo(...args) { controls.push(args); }
    };
    activity.smoothLinePath(ctx, [
      { x: 0, y: 50 },
      { x: 90, y: 20 },
      { x: 100, y: 80 }
    ], 0, 100);
    assert.ok(controls.length > 0);
    for (const control of controls) {
      assert.ok(control[0] >= 0 && control[0] <= 100, 'controle X ultrapassou os limites');
      assert.ok(control[2] >= 0 && control[2] <= 100, 'controle X ultrapassou os limites');
    }
  });

  test('renderer UI: grafico vazio continua com os rotulos de 00:00 a 23:00', () => {
    const labels = [];
    const canvas = {
      style: {},
      getBoundingClientRect: () => ({ width: 960, height: 180 }),
      getContext: () => ({
        setTransform() {},
        clearRect() {},
        fillRect() {},
        fillText(text) { labels.push(text); }
      })
    };
    const chart = createContext({
      document: { getElementById: (id) => id === 'usageChart' ? canvas : null },
      window: { devicePixelRatio: 1 }
    });
    vm.runInContext([
      'buildDailyActivity',
      'drawActivityChart'
    ].map(functionSource).join('\n'), chart);
    chart.drawActivityChart('usageChart', 'usageTooltip', new Array(24).fill(0));
    const hourLabels = labels.filter((label) => /^\d{2}:\d{2}$/.test(label));
    assert.strictEqual(hourLabels.length, 24);
    assert.strictEqual(hourLabels[0], '00:00');
    assert.strictEqual(hourLabels[23], '23:00');
  });

  test('renderer UI: trocar de pagina fecha os seletores abertos', () => {
    assert.ok(/function navigateTo\(page\) \{\s+closeAllCselects\(\);/.test(source));
  });

  test('renderer UI: seletores atualizam o valor e movem a lista para fora do modal', () => {
    assert.ok(/select\.value = opt\.dataset\.value;\s+syncCselect\(select\);/.test(source));
    assert.ok(source.includes('if (list.parentNode !== document.body) document.body.appendChild(list);'));
    assert.ok(source.includes('if (list.parentNode !== wrap) wrap.appendChild(list);'));
  });

  test('renderer UI: ditado segmenta a gravacao e insere o texto no campo', () => {
    assert.ok(source.includes('AGENT_DICTATION_SEGMENT_MS = 5000'));
    assert.ok(source.includes('session.transcription = session.transcription'));
    assert.ok(source.includes("input.dispatchEvent(new Event('input', { bubbles: true }));"));
    assert.ok(source.includes("btn.title = 'Parar ditado';"));
  });

  const billing = createContext({
    billingStatusMeta: () => ({ className: 'pending', label: 'Pendente' }),
    escapeHtml: (value) => String(value == null ? '' : value),
    formatBillingPeriod: (value) => String(value),
    formatBillingDate: (value) => String(value || '--'),
    formatBillingMoney: () => 'R$ 349,00',
    BILLING_ACTION_ICONS: { pay: 'P', extend: 'E', cancel: 'C' }
  });
  vm.runInContext(functionSource('billingInvoiceHtml'), billing);

  test('renderer UI: acoes da fatura ficam ocultas fora da janela de pagamento', () => {
    const future = billing.billingInvoiceHtml({ period: '2026-12', status: 'pending', paid: false, cancelled: false, payable: false }, []);
    assert.strictEqual(future.includes('billing-invoice-action'), false);
    const payable = billing.billingInvoiceHtml({ period: '2026-11', status: 'pending', paid: false, cancelled: false, payable: true }, []);
    assert.strictEqual((payable.match(/class="billing-invoice-action /g) || []).length, 3);
  });

  test('renderer UI: expandir assinatura oculta os demais cards', () => {
    assert.ok(source.includes('billingExpandedIds.clear();'));
    assert.ok(source.includes('subscriptions.filter((item) => billingExpandedIds.has(String(item.zap.id)))'));
  });

  const transcript = createContext({
    Event,
    document: {
      getElementById: () => ({
        value: 'Olá',
        focus() {},
        setSelectionRange() {},
        dispatchEvent() { transcript.dispatched++; }
      })
    },
    dispatched: 0
  });
  vm.runInContext(functionSource('appendDashTranscript'), transcript);

  test('renderer UI: transcricao preserva espaco e dispara atualizacao do campo', () => {
    transcript.appendDashTranscript('tudo bem?');
    assert.strictEqual(transcript.dispatched, 1);
  });

  console.log(`\n${passed} teste(s) passaram`);
  if (failures.length) {
    console.error(`${failures.length} teste(s) falharam`);
    process.exit(1);
  }
  console.log('TODOS OS TESTES DE PERFORMANCE DO RENDERER PASSARAM');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
