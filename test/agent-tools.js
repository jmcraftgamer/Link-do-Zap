'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const AppAgent = require('../src/js/app-agent');
const AIResponder = require('../src/js/ai-responder');
const { redactText, hasExplicitRequest } = require('../src/js/agent-security');
const { readBackupHealth, readBackupHealthAsync } = require('../src/core/backup-health');
const { createHttpClient } = require('../src/js/api-client');

const root = path.join(__dirname, '..');
const pending = [];
let passed = 0;
const failures = [];
function testAsync(name, fn) { pending.push({ name, fn }); }

const now = new Date('2026-11-29T12:00:00.000Z');
const zaps = [
  { id: 'z1', name: 'Alpha', phone: '5511999990001', enabled: true, autoReply: true, blockedContacts: [], billingPlan: { startMonth: '2026-11', monthlyAmount: 349, dueDay: 10, graceDays: 3 } },
  { id: 'z2', name: 'Beta', phone: '5511999990002', enabled: true, autoReply: true, blockedContacts: [], billingPlan: { startMonth: '2026-11', monthlyAmount: 500, dueDay: 5, graceDays: 3 } },
  { id: 'z3', name: 'Gamma', phone: '5511999990003', enabled: true, autoReply: true, blockedContacts: [], billingPlan: { startMonth: '2026-11', monthlyAmount: 200, dueDay: 1, graceDays: 3 } },
  { id: 'z4', name: 'Interno', phone: '5511999990004', enabled: true, autoReply: false, blockedContacts: [], billingPlan: { enabled: false, disabledForOwnUse: true, startMonth: '2026-11', monthlyAmount: 0 } }
];
const ledger = {
  version: 1,
  payments: [
    { zapId: 'z1', period: '2026-11', paidAt: '2026-11-05T10:00:00.000Z', amountCents: 34900, amount: 349, currency: 'BRL', signature: 'data:image/png;base64,ASSINATURA' },
    { zapId: 'z2', period: '2026-10', paidAt: '2026-10-06T10:00:00.000Z', amountCents: 50000, amount: 500, currency: 'BRL', signature: 'data:image/png;base64,OUTRA' }
  ],
  extensions: [],
  cancellations: [
    { zapId: 'z2', period: '2026-11', cancelledAt: '2026-11-02T10:00:00.000Z', amountCents: 50000, reason: 'isento' }
  ]
};
const providers = [
  { id: 'p1', name: 'Provedor Um', apiKey: 'sk-SEGREDO-UM', models: [{ id: 'm1' }, { id: 'm2' }] },
  { id: 'p2', name: 'Provedor Dois', apiKey: 'sk-SEGREDO-DOIS', models: [{ id: 'm3' }] }
];
const overview = {
  level: 'warn', label: 'Com erros', hint: '2 erros e 1 Zap desconectado', mode: 'Servidor 24h',
  running: true, paused: false, vpsOnline: true, remoteMissing: false, uptime: 7200, systemUptime: 86400,
  connected: 2, total: 3, errorCount: 2, lastError: 'motor local indisponivel',
  resources: {
    ram: { totalMB: 12288, usedMB: 10240, availableMB: 2048, totalGB: 12, usedGB: 10, usedPct: 83 },
    swap: { totalMB: 8192, usedMB: 512 }, disk: { totalGB: 100, usedGB: 80, freeGB: 20, usedPct: 80 },
    cpus: 4, loadavg: [1.2, 1.1, 1.0], processMB: 900
  },
  transcription: { engine: { healthy: false, lastError: 'ECONNREFUSED 127.0.0.1:8191' } },
  zaps: [
    { id: 'z1', name: 'Alpha', status: 'ready' },
    { id: 'z2', name: 'Beta', status: 'disconnected' },
    { id: 'z3', name: 'Gamma', status: 'ready' }
  ]
};
const commands = [];
let backendRestarts = 0;
let sttRestarts = 0;
let audioRetries = 0;

function makeAgent(aiResponder) {
  return new AppAgent({
    aiResponder: aiResponder || { callAI: async () => 'ok' },
    getProviders: () => providers,
    resolveProviderKey: provider => provider,
    loadZaps: () => zaps,
    saveZaps: () => {},
    loadTrainings: () => ({}),
    saveTrainings: () => {},
    getConversationStore: () => ({ conversations: [] }),
    whatsapp: { getStatus: id => ({ status: id === 'z2' ? 'disconnected' : 'ready' }) },
    getServerOverview: async () => overview,
    getResources: () => overview.resources,
    getServerLogs: async () => [
      { ts: '2026-11-29T11:00:00.000Z', level: 'error', source: 'STT', msg: 'motor local indisponivel ECONNREFUSED 127.0.0.1:8191 API_KEY=sk-SEGREDO-LOG' },
      { ts: '2026-11-29T11:30:00.000Z', level: 'info', source: 'SISTEMA', msg: 'servidor ativo' }
    ],
    getZapLogs: async () => [
      { zapId: 'z1', ts: 1, type: 'error', category: 'error', msg: 'falha ao enviar' },
      { zapId: 'z1', ts: 2, type: 'ai', category: 'ai.event', msg: 'resposta gerada' }
    ],
    getAudioHealth: async () => ({ ok: true, audio: { store: { total: 5, deadLetters: 2, states: { DEAD_LETTER: 2 } } }, transcription: overview.transcription }),
    retryFailedAudio: async () => { audioRetries++; return { attempted: 2, retried: 2, remainingDeadLetters: 0 }; },
    getConfigHealth: () => ({ ok: true, checks: [{ name: 'zaps.json', ok: true }] }),
    getBackupHealth: () => ({ ok: true, latest: { encrypted: true }, stale: false }),
    getBillingLedger: () => ledger,
    restartServer: async () => ({ ok: true, restarting: true }),
    restartBackendService: async () => { backendRestarts++; return { ok: true, restarting: true }; },
    restartTranscriptionService: async () => { sttRestarts++; return { ok: true, restarting: true }; },
    runServerCommand: async command => { commands.push(command); return { ok: true, saida: 'comando aceito' }; },
    now: () => now,
    random: () => 0.999
  });
}

const agent = makeAgent();

testAsync('agente: catalogo possui mais de 15 ferramentas novas e cinco financeiras', () => {
  const names = Object.keys(agent._tools);
  assert.ok(names.length >= 45, `catalogo curto: ${names.length}`);
  const security = [
    'system_health_report', 'diagnose_server', 'safe_repair_plan', 'server_resources', 'upgrade_assessment',
    'recent_server_errors', 'server_log_summary', 'zap_health', 'zap_log_summary', 'audio_health',
    'retry_failed_audio', 'provider_health', 'backup_health', 'config_health', 'connectivity_health',
    'whatsapp_sessions', 'explain_error', 'reconnect_zap', 'reconnect_all_zaps', 'sync_server_config',
    'restart_transcription_service', 'restart_backend_service', 'restart_vps', 'resume_server', 'pause_server'
  ];
  for (const name of security) assert.ok(names.includes(name), `ferramenta ausente: ${name}`);
  assert.ok(names.filter(name => name.startsWith('billing_')).length >= 5);
});

testAsync('agente: confirmacao descartavel bloqueia reinicio ambiguo e nao aceita replay', async () => {
  backendRestarts = 0;
  const blocked = await agent.execute('restart_backend_service', {}, { message: 'Reinicie o backend do servidor' });
  assert.strictEqual(blocked.needsConfirmation, true);
  assert.ok(blocked.confirmation && blocked.confirmation.token);
  assert.strictEqual(backendRestarts, 0);
  const restartAgent = makeAgent({ callAI: async () => '{"tool":"restart_backend_service","args":{},"plan":"Reiniciar backend"}' });
  const pending = await restartAgent.run({ message: 'Reinicie o backend do servidor' });
  assert.strictEqual(pending.awaitingConfirmation, true);
  assert.ok(pending.runId);
  const confirmed = await restartAgent.run({ message: 'confirmar', confirmationToken: pending.confirmation.token });
  assert.strictEqual(confirmed.ok, true);
  assert.strictEqual(backendRestarts, 1);
  const replay = await restartAgent.run({ message: 'confirmar', confirmationToken: pending.confirmation.token });
  assert.strictEqual(replay.error, true);
  assert.strictEqual(backendRestarts, 1);
});

testAsync('agente: server_command nao executa operacoes de escrita', async () => {
  commands.length = 0;
  const denied = await agent.execute('server_command', { comando: 'desligar' });
  assert.strictEqual(denied.ok, false);
  assert.deepStrictEqual(commands, []);
  const allowed = await agent.execute('server_command', { comando: 'status' });
  assert.strictEqual(allowed.ok, true);
  assert.deepStrictEqual(commands, ['status']);
});

testAsync('agente: diagnose_server e safe_repair_plan nao alteram nada', async () => {
  commands.length = 0;
  backendRestarts = 0;
  sttRestarts = 0;
  const diagnosis = await agent.execute('diagnose_server', {});
  assert.strictEqual(diagnosis.readOnly, true);
  assert.strictEqual(diagnosis.changed, false);
  assert.ok(diagnosis.findings.some(item => item.area === 'audio' && item.severity === 'critical'));
  assert.ok(diagnosis.findings.some(item => item.area === 'memoria'));
  const plan = await agent.execute('safe_repair_plan', {});
  assert.strictEqual(plan.readOnly, true);
  assert.ok(plan.allowedRepairs.includes('reconnect_zap'));
  assert.ok(plan.confirmationRequired.includes('restart_vps'));
  assert.ok(plan.forbidden.includes('shell arbitrario'));
  assert.deepStrictEqual(commands, []);
  assert.strictEqual(backendRestarts, 0);
  assert.strictEqual(sttRestarts, 0);
});

testAsync('agente: system_health_report reune RAM, disco, Zaps, audio e upgrade', async () => {
  const health = await agent.execute('system_health_report', {});
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.readOnly, true);
  assert.strictEqual(health.resources.ram.usedGB, 10);
  assert.strictEqual(health.server.totalZaps, 3);
  assert.strictEqual(health.audio.transcription.engine.healthy, false);
  assert.ok(health.upgrade.estimate.suggestedRAMGB >= 12);
  assert.ok(health.diagnosis.findings.length > 0);
});

testAsync('agente: ferramentas de reparo seguro executam apenas acoes permitidas', async () => {
  commands.length = 0;
  const retry = await agent.execute('retry_failed_audio', { limit: 2 });
  assert.strictEqual(retry.changed, true);
  assert.strictEqual(audioRetries, 1);
  const reconnect = await agent.execute('reconnect_all_zaps', {});
  assert.strictEqual(reconnect.attempted, 1);
  assert.deepStrictEqual(commands, ['conectar z2']);
  const sync = await agent.execute('sync_server_config', {});
  assert.strictEqual(sync.ok, true);
  assert.deepStrictEqual(commands, ['conectar z2', 'sincronizar']);
  const stt = await agent.execute('restart_transcription_service', {});
  assert.strictEqual(stt.ok, true);
  assert.strictEqual(sttRestarts, 1);
});

testAsync('agente: resultados de log e provedor nao vazam segredos', async () => {
  const errors = await agent.execute('recent_server_errors', {});
  const serialized = JSON.stringify(errors);
  assert.ok(!serialized.includes('sk-SEGREDO-LOG'));
  assert.ok(serialized.includes('[REDIGIDO]'));
  const providerHealth = await agent.execute('provider_health', {});
  assert.ok(!JSON.stringify(providerHealth).includes('sk-SEGREDO'));
  assert.strictEqual(providerHealth.providers[0].hasKey, true);
});

testAsync('agente: faturamento mensal difere esperado, recebido, pendente e isento', async () => {
  const summary = await agent.execute('billing_monthly_summary', {});
  assert.strictEqual(summary.expectedCurrentCents, 104900);
  assert.strictEqual(summary.paidCurrentCents, 34900);
  assert.strictEqual(summary.pendingCurrentCents, 20000);
  assert.strictEqual(summary.overdueCurrentCents, 20000);
  assert.strictEqual(summary.cancelledCurrentCents, 50000);
  assert.strictEqual(summary.receivedInMonthCents, 34900);
  assert.strictEqual(summary.counts.ownUse, 1);
});

testAsync('agente: atrasos sao ordenados e historico nao inclui assinaturas', async () => {
  const overdue = await agent.execute('billing_overdue', {});
  assert.strictEqual(overdue.items.length, 1);
  assert.strictEqual(overdue.items[0].zapId, 'z3');
  assert.ok(overdue.items[0].daysOverdue >= 20);
  const history = await agent.execute('billing_payment_history', {});
  assert.strictEqual(history.payments.length, 2);
  assert.ok(!JSON.stringify(history).includes('ASSINATURA'));
  assert.ok(!JSON.stringify(history).includes('signature'));
  const detail = await agent.execute('billing_zap_detail', { zap: 'z1' });
  assert.ok(!JSON.stringify(detail).includes('ASSINATURA'));
});

testAsync('agente: fallback troca de modelo e selecao de provedor e respeitada', async () => {
  const calls = [];
  const fakeAi = {
    callAI: async (provider, model) => {
      calls.push(`${provider.id}/${model.id}`);
      if (provider.id === 'p1') throw new Error('modelo fora do ar');
      return 'resposta do provedor dois';
    }
  };
  const fallbackAgent = makeAgent(fakeAi);
  const reply = await fallbackAgent.callModels([{ role: 'user', content: 'oi' }]);
  assert.strictEqual(reply, 'resposta do provedor dois');
  assert.deepStrictEqual(calls, ['p1/m1', 'p1/m2', 'p2/m3']);
  calls.length = 0;
  await fallbackAgent.callModels([{ role: 'user', content: 'oi' }], { providerId: 'p2' });
  assert.deepStrictEqual(calls, ['p2/m3']);
});

testAsync('agente: tarefa longa passa de oito passos e emite progresso', async () => {
  let index = 0;
  const progress = [];
  const fakeAi = {
    callAI: async () => {
      index++;
      return index <= 12 ? `{"tool":"get_stats","args":{"step":${index}}}` : 'Conclui as 12 verificações.';
    }
  };
  const longAgent = makeAgent(fakeAi);
  const result = await longAgent.run({ message: 'Faça uma verificação longa em sequência' }, event => progress.push(event));
  assert.strictEqual(result.steps.length, 12);
  assert.strictEqual(result.reply, 'Conclui as 12 verificações.');
  assert.ok(progress.some(event => event.phase === 'tool'));
  assert.ok(progress.some(event => event.phase === 'model'));
});

testAsync('agente: habilidade de saude forcada a consultar dados atuais', async () => {
  const queue = [
    'Acho que esta tudo bem.',
    '{"tool":"system_health_report","args":{}}',
    'A saude atual mostra RAM em 83% e falha no motor de audio.'
  ];
  const healthAgent = makeAgent({ callAI: async () => queue.shift() });
  const result = await healthAgent.run({ message: 'Qual e a saude do sistema e da VPS?' });
  assert.strictEqual(result.skill, 'health');
  assert.strictEqual(result.steps.length, 1);
  assert.strictEqual(result.steps[0].tool, 'system_health_report');
});

testAsync('agente: pedido ambiguo de reparo nao reinicia backend', async () => {
  backendRestarts = 0;
  const repairAgent = makeAgent({ callAI: async () => '{"tool":"restart_backend_service","args":{}}' });
  const result = await repairAgent.run({ message: 'Resolva os problemas do servidor' });
  assert.strictEqual(result.awaitingConfirmation, true);
  assert.strictEqual(backendRestarts, 0);
});

testAsync('agente: habilidade financeira usa livro real sem alterar pagamentos', async () => {
  const before = JSON.stringify(ledger);
  const queue = ['{"tool":"billing_monthly_summary","args":{}}', 'O esperado do mes e R$ 1.049,00.'];
  const billingAgent = makeAgent({ callAI: async () => queue.shift() });
  const result = await billingAgent.run({ message: 'Quanto teremos de faturamento nesse mes?' });
  assert.strictEqual(result.skill, 'billing');
  assert.strictEqual(result.steps[0].tool, 'billing_monthly_summary');
  assert.strictEqual(JSON.stringify(ledger), before);
});

testAsync('agente: referencias parciais e frases negativas nao autorizam acoes', async () => {
  assert.strictEqual(agent.findZap('Alp', zaps), null);
  assert.strictEqual(hasExplicitRequest('Não reinicie a VPS', 'restart_vps'), false);
  assert.strictEqual(hasExplicitRequest('Reiniciar a VPS?', 'restart_vps'), false);
  const denied = await agent.execute('delete_zap', { zap: 'Alp' }, { message: 'Apague o Zap Alp' });
  assert.strictEqual(denied.ok, false);
  assert.ok(/ambigua|nao encontrado/i.test(denied.error));
});

testAsync('agente: bloqueio em massa usa somente chatIds estruturados', async () => {
  const localZaps = zaps.map(zap => ({ ...zap, blockedContacts: [] }));
  let saved = null;
  const blockAgent = makeAgent();
  blockAgent.loadZaps = () => localZaps;
  blockAgent.saveZaps = value => { saved = value; };
  blockAgent.whatsapp = {
    getConversations: () => [
      { chatId: '5511999990001@s.whatsapp.net' },
      { chatId: '5511999990002@c.us' },
      { chatId: '120363000000000000@g.us' },
      { chatId: '123456789@lid' },
      { chatId: 'CPF 123.456.789-00' }
    ]
  };
  const result = await blockAgent.execute('block_all_existing', { zap: 'z1' }, { trustedUserAction: true });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.encontrados, 2);
  assert.deepStrictEqual(saved[0].blockedContacts.sort(), ['5511999990001', '5511999990002']);
});

testAsync('agente: skill de saude nao aceita ferramenta generica como conclusao', async () => {
  const queue = [
    '{"tool":"list_zaps","args":{}}',
    '{"tool":"system_health_report","args":{}}',
    'A saude do sistema foi consultada.'
  ];
  const healthAgent = makeAgent({ callAI: async () => queue.shift() });
  const result = await healthAgent.run({ message: 'Qual é a saúde do sistema?' });
  assert.strictEqual(result.steps[0].tool, 'list_zaps');
  assert.strictEqual(result.steps[1].tool, 'system_health_report');
  assert.strictEqual(result.steps.length, 2);
});

testAsync('agente: Gemini recebe imagens em inlineData e aborto por tentativa', () => {
  const ai = new AIResponder();
  const parts = ai.googleParts([
    { type: 'text', text: 'Analise' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
  ]);
  assert.deepStrictEqual(parts, [{ text: 'Analise' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }]);
});

testAsync('seguranca: redacao cobre JWT, JSON e credenciais em URL', () => {
  const secret = redactText('jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.assinatura {"apiKey":"sk-super-secreta"} https://user:pass@example.com/?token=abc');
  assert.ok(!secret.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!secret.includes('sk-super-secreta'));
  assert.ok(!secret.includes('user:pass'));
  assert.ok(!secret.includes('token=abc'));
});

testAsync('seguranca: interface escapa nomes e CSP bloqueia scripts inline', () => {
  const app = fs.readFileSync(path.join(root, 'src', 'js', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  const install = fs.readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
  assert.ok(app.includes('${escapeHtml(zap.name)}'));
  assert.ok(app.includes('${escapeHtml(provider.name)}'));
  assert.ok(!/<span class="zap-card-name">\$\{zap\.name\}/.test(app));
  assert.ok(!/script-src[^;]*unsafe-inline/.test(html));
  assert.ok(/img-src[^;]*blob:/.test(html));
  assert.ok(/media-src[^;]*blob:/.test(html));
  assert.ok(install.includes('/usr/local/sbin/link-backup >>'));
  assert.ok(!install.includes("BACKUP_PASSPHRASE='$BACKUP_PASS' /usr/bin/env bash"));
  assert.ok(!/localStorage\.setItem\('linknozap_providers', JSON\.stringify\(providersData\)\)/.test(app));
});

testAsync('agente: backup health detecta criptografia, corrupcao e arquivo antigo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-backup-health-'));
  try {
    const recent = path.join(dir, 'assistente-zap_20261129_010000.tar.gz.enc');
    fs.writeFileSync(recent, 'x');
    const health = readBackupHealth({ dir, now, passphraseConfigured: true, verifyIntegrity: false });
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.encrypted, 1);
    const corrupt = readBackupHealth({ dir, now, passphrase: 'frase-incorreta', passphraseConfigured: true });
    assert.strictEqual(corrupt.ok, false);
    assert.strictEqual(corrupt.integrity.verified, true);
    const corruptAsync = await readBackupHealthAsync({ dir, now, passphrase: 'frase-incorreta', passphraseConfigured: true });
    assert.strictEqual(corruptAsync.ok, false);
    assert.strictEqual(corruptAsync.integrity.verified, true);
    const old = new Date(now.getTime() - 72 * 3600000);
    fs.utimesSync(recent, old, old);
    const stale = readBackupHealth({ dir, now, passphraseConfigured: true, verifyIntegrity: false });
    assert.strictEqual(stale.ok, false);
    assert.strictEqual(stale.stale, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

testAsync('agente: timeout da transcricao cobre tambem o corpo da resposta', async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.LINK_TRANSCRIBE_TIMEOUT_MS;
  process.env.LINK_TRANSCRIBE_TIMEOUT_MS = '40';
  try {
    const port = server.address().port;
    await assert.rejects(new AIResponder()._fetchWithTimeout(`http://127.0.0.1:${port}/`, {}, 'transcricao'), /excedeu 40ms/);
  } finally {
    if (previous === undefined) delete process.env.LINK_TRANSCRIBE_TIMEOUT_MS;
    else process.env.LINK_TRANSCRIBE_TIMEOUT_MS = previous;
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

testAsync('agente: timeout zero da agente realmente desativa o timeout HTTP', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); }, 60);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const client = createHttpClient({ getBaseUrl: () => `http://127.0.0.1:${port}` });
    await assert.rejects(client.post('/agent/chat', {}, { timeoutMs: 10 }), /tempo esgotado/);
    const result = await client.post('/agent/chat', {}, { timeoutMs: 0 });
    assert.strictEqual(result.ok, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

testAsync('agente: interface integra seletor, cache, progresso e provedor no payload', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'css', 'styles.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'js', 'app.js'), 'utf8');
  assert.ok(html.indexOf('id="dashProviderToggle"') < html.indexOf('id="dashChatMic"'));
  assert.ok(app.includes("const AGENT_CACHE_KEY = 'linknozap_agent_chat_v1'"));
  assert.ok(app.includes('providerId: agentSelectedProvider'));
  assert.ok(app.includes('history: agentHistory.slice(-40)'));
  assert.ok(app.includes('window.electronAPI.onAgentProgress'));
  assert.ok(/\.dash-provider-toggle\s*\{[^}]*border:\s*0;/s.test(css));
});

(async () => {
  for (const item of pending) {
    try {
      await item.fn();
      passed++;
      console.log(`  ok - ${item.name}`);
    } catch (error) {
      failures.push({ name: item.name, error: error.message });
      console.log(`  FAIL - ${item.name}\n      ${error.stack || error.message}`);
    }
  }
  console.log(`\n${passed} teste(s) passaram`);
  if (failures.length) {
    console.log(`\n${failures.length} FALHA(S):`);
    for (const failure of failures) console.log(`  - ${failure.name}: ${failure.error}`);
    process.exitCode = 1;
  } else {
    console.log('TODOS OS TESTES DAS FERRAMENTAS DO AGENTE PASSARAM');
  }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
