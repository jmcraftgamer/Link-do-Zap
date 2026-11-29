'use strict';

const { describeBilling, monthKeyOf } = require('../core/billing');

function clampLimit(value, fallback, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.min(max, Math.floor(number))) : fallback;
}

function text(value, max = 500) {
  return String(value == null ? '' : value).slice(0, max);
}

async function overviewOf(agent) {
  if (!agent.getServerOverview) throw new Error('Painel do servidor indisponivel neste ambiente.');
  const overview = await agent.getServerOverview();
  if (!overview) throw new Error('Sem informacoes do servidor agora.');
  return overview;
}

async function logsOf(agent, limit = 200) {
  if (!agent.getServerLogs) return [];
  const logs = await agent.getServerLogs(clampLimit(limit, 200, 1000));
  return Array.isArray(logs) ? logs : [];
}

function finding(severity, area, cause, evidence, safeActions) {
  return { severity, area, cause, evidence, safeActions: safeActions || [], autoFixSafe: (safeActions || []).length > 0 };
}

function assessUpgrade(resources, zaps) {
  const ram = resources && resources.ram || {};
  const disk = resources && resources.disk || null;
  const swap = resources && resources.swap || {};
  const list = Array.isArray(zaps) ? zaps : [];
  const connected = list.filter(zap => zap && zap.status === 'ready').length;
  const estimatedPerZapMB = 350;
  const estimatedZapMB = connected * estimatedPerZapMB;
  const targetZaps = Math.max(connected + 5, Math.ceil(connected * 1.5));
  const additionalZapsMB = Math.max(0, targetZaps - connected) * estimatedPerZapMB;
  const reserveMB = Math.max(2048, Math.round(Number(ram.totalMB || 0) * 0.2));
  const requiredMB = Number(ram.usedMB || 0) + additionalZapsMB + reserveMB;
  const reasons = [];
  if (Number(ram.usedPct || 0) >= 85) reasons.push(`RAM em ${ram.usedPct}% de uso`);
  if (Number(ram.availableMB || 0) < 1536) reasons.push(`apenas ${ram.availableMB} MB de RAM disponiveis`);
  if (Number(swap.usedMB || 0) >= 1024) reasons.push(`swap usando ${swap.usedMB} MB`);
  if (disk && Number(disk.usedPct || 0) >= 85) reasons.push(`disco em ${disk.usedPct}% de uso`);
  if (disk && Number(disk.freeGB || 0) < 5) reasons.push(`apenas ${disk.freeGB} GB livres no disco`);
  const totalMB = Number(ram.totalMB || 0);
  const suggestedRAMGB = Math.max(4, Math.ceil((requiredMB / 1024) / 4) * 4);
  const upgradeRecommended = reasons.length > 0 || (totalMB > 0 && requiredMB > totalMB);
  return {
    upgradeRecommended,
    horizon: '30-90 dias',
    current: { ram, disk, swap, connectedZaps: connected, totalZaps: list.length },
    estimate: {
      estimatedPerConnectedZapMB: estimatedPerZapMB,
      estimatedConnectedZapsMB: estimatedZapMB,
      targetConnectedZaps: targetZaps,
      additionalZapsMB,
      recommendedReserveMB: reserveMB,
      requiredWithReserveMB: requiredMB,
      suggestedRAMGB,
      note: 'Estimativa de capacidade, nao previsao exata. A memoria real por Zap varia com paginas e audios.'
    },
    reasons,
    recommendation: upgradeRecommended
      ? `Planeje upgrade de RAM para pelo menos ${suggestedRAMGB} GB e mantenha pelo menos 20% de disco livre. Revise a quantidade de Zaps antes de aumentar a carga.`
      : 'A capacidade atual tem folga para a quantidade de Zaps conectados. Monitore RAM, swap e disco antes de adicionar mais contas.'
  };
}

async function diagnose(agent, args = {}) {
  const overview = await overviewOf(agent);
  const [resources, audio, config, backups, providers, logs] = await Promise.all([
    agent.getResources ? agent.getResources() : overview.resources,
    agent.getAudioHealth ? agent.getAudioHealth() : { transcription: overview.transcription || null, audio: null },
    agent.getConfigHealth ? agent.getConfigHealth() : null,
    agent.getBackupHealth ? agent.getBackupHealth() : null,
    agent.getProviders ? agent.getProviders() : [],
    logsOf(agent, 500)
  ]);
  const findings = [];
  const zaps = Array.isArray(overview.zaps) ? overview.zaps : [];
  if (overview.vpsOnline === false) findings.push(finding('critical', 'conectividade', 'A VPS nao respondeu ao teste de saude.', { vpsOnline: false }, ['restart_vps']));
  if (overview.remoteMissing) findings.push(finding('critical', 'setup', 'O repositorio de dados do servidor nao foi encontrado.', { remoteMissing: true }, []));
  if (overview.paused) findings.push(finding('warning', 'operacao', 'O bot esta desligado.', { paused: true }, ['resume_server']));
  if (zaps.length && !zaps.some(zap => zap.status === 'ready')) {
    const authBroken = zaps.some(zap => ['auth_failure', 'pairing_error'].includes(zap.status));
    findings.push(finding('critical', 'whatsapp', authBroken ? 'As sessoes do WhatsApp perderam a autenticacao.' : 'Nenhum Zap esta conectado.', { zaps: zaps.map(zap => ({ id: zap.id, status: zap.status })) }, authBroken ? ['pairing_code'] : ['reconnect_all_zaps']));
  }
  const ram = resources && resources.ram || {};
  if (Number(ram.usedPct || 0) >= 90) findings.push(finding('critical', 'memoria', 'A RAM esta quase esgotada.', ram, ['upgrade_assessment']));
  else if (Number(ram.usedPct || 0) >= 80) findings.push(finding('warning', 'memoria', 'A RAM esta com pouca folga.', ram, ['upgrade_assessment']));
  const disk = resources && resources.disk;
  if (disk && (Number(disk.usedPct || 0) >= 90 || Number(disk.freeGB || 0) < 2)) findings.push(finding('critical', 'disco', 'O disco esta sem espaco suficiente.', disk, ['backup_health']));
  else if (disk && Number(disk.usedPct || 0) >= 80) findings.push(finding('warning', 'disco', 'O disco esta ficando cheio.', disk, ['backup_health']));
  const transcription = audio && audio.transcription || overview.transcription;
  const engine = transcription && transcription.engine;
  if (engine && engine.healthy === false) findings.push(finding('critical', 'audio', 'O motor de transcricao nao esta saudavel.', { lastError: engine.lastError || '' }, ['restart_transcription_service', 'audio_health']));
  const audioStore = audio && audio.audio && audio.audio.store;
  if (audioStore && Number(audioStore.deadLetters || 0) > 0) findings.push(finding('warning', 'audio', 'Ha audios na fila de falhas definitivas.', audioStore, ['retry_failed_audio']));
  if (config && config.ok === false) findings.push(finding('critical', 'configuracao', 'A configuracao precisa de atencao.', config, []));
  if (backups && backups.ok === false) findings.push(finding('warning', 'backup', 'Nao foi possivel validar os backups.', backups, ['backup_health']));
  const withKey = (providers || []).filter(provider => {
    const resolved = agent.resolveProviderKey ? agent.resolveProviderKey(provider) : provider;
    return !!(resolved && (resolved.apiKey || (resolved.apiKeys || []).length));
  });
  if (!withKey.length) findings.push(finding('critical', 'ia', 'Nenhum provedor de IA tem chave configurada.', { configured: (providers || []).length }, ['provider_health']));
  const errors = logs.filter(entry => entry && entry.level === 'error').slice(-5);
  if (errors.length) findings.push(finding('warning', 'logs', 'Ha erros recentes no log do servidor.', errors, ['recent_server_errors', 'explain_error']));
  if (!findings.length) findings.push(finding('info', 'geral', 'Nenhum problema critico foi encontrado nas verificacoes atuais.', { nivel: overview.level, zapsConectados: overview.connected, totalZaps: overview.total }, []));
  const focus = String(args.focus || 'todos').toLowerCase();
  const selected = focus === 'todos' ? findings : findings.filter(item => item.area === focus || (focus === 'server' && ['conectividade', 'setup', 'operacao', 'logs'].includes(item.area)));
  const rank = { critical: 0, warning: 1, info: 2 };
  selected.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return {
    ok: true,
    readOnly: true,
    changed: false,
    focus,
    status: overview.level,
    summary: overview.hint,
    findings: selected,
    nextStep: selected.some(item => item.severity === 'critical')
      ? 'Trate primeiro a causa critica. Use safe_repair_plan para conhecer as acoes permitidas sem executar.'
      : 'Continue monitorando. Execute uma correcao segura somente se a pessoa pedir.'
  };
}

function explainKnownError(message) {
  const value = String(message || '');
  if (/ECONNREFUSED.*8191|motor local indisponivel|whisper/i.test(value)) return { cause: 'O servico local de transcricao whisper.cpp nao respondeu.', action: 'Verifique audio_health e reinicie o servico de transcricao se o usuario autorizar.' };
  if (/401|403|api[_ ]?key|unauthorized|invalid.*key/i.test(value)) return { cause: 'Credencial do provedor de IA invalida, expirada ou sem permissao.', action: 'Revise ou substitua a chave no painel de Provedores; nao exponha a chave no chat.' };
  if (/auth_failure|pairing_error|sessao|autentic/i.test(value)) return { cause: 'A sessao do WhatsApp perdeu autenticacao ou precisa de novo pareamento.', action: 'Gere um novo codigo com pairing_code para o Zap afetado.' };
  if (/ENOSPC|no space|disco cheio/i.test(value)) return { cause: 'O disco da VPS esta sem espaco livre.', action: 'Verifique server_resources e backups antes de qualquer limpeza; nao apague arquivos automaticamente.' };
  if (/timeout|tempo excedido|ETIMEDOUT|ECONNRESET/i.test(value)) return { cause: 'Rede, provedor ou servico externo demorou alem do esperado.', action: 'Compare recent_server_errors e provider_health; tente outro modelo ou reconecte o Zap.' };
  if (/assinatura|billing|pagamento|atrasad/i.test(value)) return { cause: 'O acesso do Zap esta bloqueado por regra de assinatura.', action: 'Consulte billing_zap_detail e billing_overdue sem alterar a fatura.' };
  if (/page crashed|Target closed|puppeteer|chromium/i.test(value)) return { cause: 'A pagina do Chromium do WhatsApp falhou, possivelmente por memoria ou sessao instavel.', action: 'Verifique a RAM e reconecte somente o Zap afetado.' };
  return { cause: 'A causa exata exige correlacao com outros eventos do log.', action: 'Use explain_error com um trecho maior do erro e compare com zap_log_summary.' };
}

function billingSnapshot(agent) {
  if (!agent.getBillingLedger) throw new Error('Livro de pagamentos indisponivel neste ambiente.');
  const ledger = agent.getBillingLedger();
  if (!ledger || !Array.isArray(ledger.payments)) throw new Error('Livro de pagamentos invalido.');
  return ledger;
}

function billingRows(agent, args = {}) {
  const ledger = billingSnapshot(agent);
  const now = agent.now ? agent.now() : new Date();
  const zaps = agent.loadZaps ? agent.loadZaps() : [];
  const rows = zaps.map(zap => {
    const detail = describeBilling(zap, now, ledger);
    const ref = String(args.zap || '').trim();
    if (ref && agent.findZap) {
      const selected = agent.findZap(ref, zaps);
      if (!selected || String(selected.id) !== String(zap.id)) return null;
    }
    return { zap, detail };
  }).filter(Boolean);
  return { now, rows };
}

function monthlyBilling(agent) {
  const { now, rows } = billingRows(agent);
  const period = monthKeyOf(now);
  const items = rows.map(({ zap, detail }) => {
    const invoice = (detail.invoices || []).find(item => item.period === period) || null;
    return {
      zapId: zap.id,
      name: zap.name,
      enabled: detail.enabled,
      status: detail.enabled ? (invoice ? invoice.status : 'no_plan') : 'own_use',
      amountCents: invoice ? invoice.amountCents : 0,
      amount: invoice ? invoice.amount : 0,
      dueDate: invoice ? invoice.dueDate : null,
      daysOverdue: invoice ? invoice.daysOverdue : 0,
      arrearsCount: detail.arrearsCount,
      arrearsAmountCents: detail.arrearsAmountCents,
      currentPeriod: period
    };
  });
  const sum = field => items.reduce((total, item) => total + (Number(item[field]) || 0), 0);
  const receivedInMonth = rows.reduce((total, { detail }) => total + (detail.payments || [])
    .filter(payment => {
      const paidAt = new Date(payment.paidAt);
      return !Number.isNaN(paidAt.getTime()) && monthKeyOf(paidAt) === period;
    })
    .reduce((subtotal, payment) => subtotal + (Number(payment.amountCents) || 0), 0), 0);
  return {
    ok: true,
    readOnly: true,
    period,
    currency: 'BRL',
    expectedCurrentCents: sum('amountCents'),
    paidCurrentCents: items.filter(item => item.status === 'paid').reduce((total, item) => total + item.amountCents, 0),
    pendingCurrentCents: items.filter(item => ['pending', 'grace', 'overdue'].includes(item.status)).reduce((total, item) => total + item.amountCents, 0),
    overdueCurrentCents: items.filter(item => item.status === 'overdue').reduce((total, item) => total + item.amountCents, 0),
    cancelledCurrentCents: items.filter(item => item.status === 'cancelled').reduce((total, item) => total + item.amountCents, 0),
    receivedInMonthCents: receivedInMonth,
    totalArrearsCents: sum('arrearsAmountCents'),
    counts: {
      total: items.length,
      paid: items.filter(item => item.status === 'paid').length,
      pending: items.filter(item => item.status === 'pending').length,
      grace: items.filter(item => item.status === 'grace').length,
      overdue: items.filter(item => item.status === 'overdue').length,
      cancelled: items.filter(item => item.status === 'cancelled').length,
      ownUse: items.filter(item => item.status === 'own_use').length
    },
    items
  };
}

function createSecurityTools(agent) {
  return {
    system_health_report: async () => {
      const overview = await overviewOf(agent);
      const [resources, audio, config, backups, providers] = await Promise.all([
        agent.getResources ? agent.getResources() : overview.resources,
        agent.getAudioHealth ? agent.getAudioHealth() : { transcription: overview.transcription || null, audio: null },
        agent.getConfigHealth ? agent.getConfigHealth() : null,
        agent.getBackupHealth ? agent.getBackupHealth() : null,
        agent.getProviders ? agent.getProviders() : []
      ]);
      const diagnosis = await diagnose(agent);
      return {
        ok: true,
        readOnly: true,
        changed: false,
        at: new Date().toISOString(),
        server: {
          level: overview.level,
          label: overview.label,
          hint: overview.hint,
          mode: overview.mode,
          running: overview.running,
          uptimeSeconds: overview.uptime,
          systemUptimeSeconds: overview.systemUptime,
          vpsOnline: overview.vpsOnline,
          connectedZaps: overview.connected,
          totalZaps: overview.total,
          recentErrors: overview.errorCount,
          lastError: overview.lastError || null
        },
        resources,
        upgrade: assessUpgrade(resources, overview.zaps),
        audio,
        configuration: config,
        backups,
        providers: {
          total: (providers || []).length,
          withKey: (providers || []).filter(provider => {
            const resolved = agent.resolveProviderKey ? agent.resolveProviderKey(provider) : provider;
            return !!(resolved && (resolved.apiKey || (resolved.apiKeys || []).length));
          }).length,
          models: (providers || []).reduce((total, provider) => total + (provider.models || []).length, 0)
        },
        zaps: overview.zaps,
        diagnosis
      };
    },

    diagnose_server: async (args) => diagnose(agent, args),

    safe_repair_plan: async (args) => {
      const result = await diagnose(agent, args);
      return {
        ok: true,
        readOnly: true,
        changed: false,
        findings: result.findings,
        allowedRepairs: ['reconnect_zap', 'reconnect_all_zaps', 'retry_failed_audio', 'sync_server_config', 'restart_transcription_service'],
        confirmationRequired: ['resume_server', 'pause_server', 'restart_backend_service', 'restart_vps', 'delete_zap', 'delete_training', 'block_all_existing'],
        forbidden: ['shell arbitrario', 'editar .env ou segredos', 'alterar firewall/portas', 'instalar pacotes', 'apagar arquivos', 'alterar pagamentos']
      };
    },

    server_resources: async () => {
      const overview = await overviewOf(agent);
      const resources = agent.getResources ? await agent.getResources() : overview.resources;
      return { ok: true, readOnly: true, resources, upgrade: assessUpgrade(resources, overview.zaps) };
    },

    upgrade_assessment: async () => {
      const overview = await overviewOf(agent);
      const resources = agent.getResources ? await agent.getResources() : overview.resources;
      return { ok: true, readOnly: true, ...assessUpgrade(resources, overview.zaps) };
    },

    recent_server_errors: async (args) => {
      const logs = await logsOf(agent, clampLimit(args.limit, 80, 500));
      const errors = logs.filter(entry => entry && ['error', 'warn', 'warning'].includes(String(entry.level || '').toLowerCase())).slice(-clampLimit(args.limit, 30, 200));
      return { ok: true, readOnly: true, total: errors.length, errors };
    },

    server_log_summary: async () => {
      const logs = await logsOf(agent, 1000);
      const counts = {};
      const sources = {};
      for (const entry of logs) {
        const level = String(entry.level || 'info');
        const source = String(entry.source || 'SISTEMA');
        counts[level] = (counts[level] || 0) + 1;
        sources[source] = (sources[source] || 0) + 1;
      }
      return { ok: true, readOnly: true, analyzed: logs.length, counts, sources, lastErrors: logs.filter(entry => entry.level === 'error').slice(-10) };
    },

    zap_health: async (args) => {
      const zaps = agent.loadZaps ? agent.loadZaps() : [];
      const zap = args && args.zap ? agent.findZap(args.zap, zaps) : null;
      if (args && args.zap && !zap) return { ok: false, error: `Zap nao encontrado: ${args.zap}` };
      const overview = await overviewOf(agent);
      const selected = zap ? [zap] : zaps;
      const items = selected.map(item => {
        const state = (overview.zaps || []).find(entry => String(entry.id) === String(item.id)) || {};
        let status = null;
        try { status = agent.whatsapp && agent.whatsapp.getStatus ? agent.whatsapp.getStatus(String(item.id)) : null; } catch (_) {}
        return {
          id: item.id,
          name: item.name,
          enabled: item.enabled !== false,
          autoReply: item.autoReply !== false,
          status: state.status || (status && status.status) || 'disconnected',
          pairingError: text(status && status.pairingError, 300),
          blockedContacts: (item.blockedContacts || []).length,
          providers: (item.providers || []).length,
          selectedModels: (item.selectedModels || []).length,
          lastErrorAt: item.lastErrorAt || null
        };
      });
      return { ok: true, readOnly: true, zaps: items };
    },

    zap_log_summary: async (args) => {
      if (!agent.getZapLogs) return { ok: false, error: 'Historico de logs dos Zaps indisponivel.' };
      const zaps = agent.loadZaps ? agent.loadZaps() : [];
      const zap = args && args.zap ? agent.findZap(args.zap, zaps) : null;
      if (args && args.zap && !zap) return { ok: false, error: `Zap nao encontrado: ${args.zap}` };
      const targets = zap ? [zap] : zaps;
      const summaries = [];
      for (const item of targets) {
        const events = await agent.getZapLogs(String(item.id), clampLimit(args.limit, 300, 2000));
        const counts = {};
        for (const event of events) {
          const key = String(event.category || event.type || 'event');
          counts[key] = (counts[key] || 0) + 1;
        }
        summaries.push({
          zapId: item.id,
          name: item.name,
          analyzed: events.length,
          counts,
          lastErrors: events.filter(event => event.type === 'error').slice(-10).map(event => ({ at: event.ts, msg: text(event.msg, 500) })),
          lastEventAt: events.length ? events[events.length - 1].ts : null
        });
      }
      return { ok: true, readOnly: true, contentIncluded: false, zaps: summaries };
    },

    audio_health: async () => {
      const health = agent.getAudioHealth ? await agent.getAudioHealth() : { ok: false, error: 'Motor de audio indisponivel.' };
      return { ok: health.ok !== false, readOnly: true, ...health };
    },

    retry_failed_audio: async (args) => {
      if (!agent.retryFailedAudio) return { ok: false, error: 'Reprocessamento de audio indisponivel.' };
      const result = await agent.retryFailedAudio(clampLimit(args.limit, 20, 100));
      return { ok: true, changed: true, ...result };
    },

    provider_health: async () => {
      const providers = agent.getProviders ? agent.getProviders() : [];
      const items = providers.map(provider => {
        const resolved = agent.resolveProviderKey ? agent.resolveProviderKey(provider) : provider;
        return {
          id: provider.id,
          name: provider.name,
          type: provider.type || 'automatico',
          hasKey: !!(resolved && (resolved.apiKey || (resolved.apiKeys || []).length || (resolved.keys || []).length)),
          keyCount: resolved ? (resolved.apiKeys || resolved.keys || (resolved.apiKey ? [resolved.apiKey] : [])).length : 0,
          models: (provider.models || []).map(model => ({ id: model.id, name: model.name || model.id })),
          enabled: provider.enabled !== false
        };
      });
      return { ok: true, readOnly: true, providers: items, note: 'Chaves nao sao incluidas. Esta verificacao nao faz chamadas cobraveis aos provedores.' };
    },

    backup_health: async () => {
      if (!agent.getBackupHealth) return { ok: false, error: 'Verificacao de backups indisponivel.' };
      const health = await agent.getBackupHealth();
      return { ok: health.ok !== false, readOnly: true, ...health };
    },

    config_health: async () => {
      if (!agent.getConfigHealth) return { ok: false, error: 'Verificacao de configuracao indisponivel.' };
      const health = await agent.getConfigHealth();
      return { ok: health.ok !== false, readOnly: true, ...health };
    },

    connectivity_health: async () => {
      const overview = await overviewOf(agent);
      return {
        ok: true,
        readOnly: true,
        vpsOnline: overview.vpsOnline,
        remoteMissing: overview.remoteMissing,
        mode: overview.mode,
        running: overview.running,
        remoteAgeSec: overview.remoteAgeSec,
        lastSyncAt: overview.lastSyncAt,
        sync: overview.sync,
        interpretation: overview.vpsOnline === false
          ? 'A VPS nao respondeu ao healthcheck. O agente so consegue diagnosticar quando o backend esta alcancavel; apos o deploy, o watchdog pode reiniciar o backend sem depender do agente.'
          : 'A comunicacao atual com o servidor respondeu.'
      };
    },

    whatsapp_sessions: async () => {
      const overview = await overviewOf(agent);
      return { ok: true, readOnly: true, connected: overview.connected, total: overview.total, sessions: overview.zaps };
    },

    explain_error: async (args) => {
      const query = text(args.query || args.error || args.termo, 300).toLowerCase();
      if (!query) return { ok: false, error: 'Informe o trecho do erro (query).' };
      const logs = await logsOf(agent, 1000);
      const matches = logs.filter(entry => String(entry.msg || '').toLowerCase().includes(query)).slice(-20);
      if (!matches.length) return { ok: true, readOnly: true, found: false, message: 'Nenhum erro correspondente foi encontrado no historico recente.' };
      const explanation = explainKnownError(matches.map(entry => entry.msg).join('\n'));
      return { ok: true, readOnly: true, changed: false, found: true, explanation, matches };
    },

    reconnect_zap: async (args) => {
      const zaps = agent.loadZaps ? agent.loadZaps() : [];
      const zap = agent.findZap(args.zap, zaps);
      if (!zap) return { ok: false, error: `Zap nao encontrado: ${args.zap}` };
      if (!agent.runServerCommand) return { ok: false, error: 'Comando de conexao indisponivel.' };
      const id = String(zap.id).replace(/\s+/g, '');
      const result = await agent.runServerCommand(`conectar ${id}`);
      return { ok: !(result && result.ok === false), changed: true, zap: zap.name, command: 'conectar', output: text(result && result.saida, 1200) };
    },

    reconnect_all_zaps: async () => {
      if (!agent.runServerCommand) return { ok: false, error: 'Comando de conexao indisponivel.' };
      const overview = await overviewOf(agent);
      const targets = (overview.zaps || []).filter(zap => zap.status !== 'ready');
      const results = [];
      for (const zap of targets) {
        const id = String(zap.id).replace(/\s+/g, '');
        const result = await agent.runServerCommand(`conectar ${id}`);
        results.push({ zapId: zap.id, name: zap.name, ok: !(result && result.ok === false), output: text(result && result.saida, 500) });
      }
      return { ok: true, changed: true, attempted: results.length, results };
    },

    sync_server_config: async () => {
      if (!agent.runServerCommand) return { ok: false, error: 'Sincronizacao indisponivel.' };
      const result = await agent.runServerCommand('sincronizar');
      return { ok: !(result && result.ok === false), changed: true, output: text(result && result.saida, 1200) };
    },

    restart_transcription_service: async () => {
      if (!agent.restartTranscriptionService) return { ok: false, error: 'Reinicio da transcricao indisponivel. O helper seguro precisa estar instalado na VPS.' };
      const result = await agent.restartTranscriptionService();
      return { ok: !(result && result.ok === false), changed: true, restarting: !!(result && result.restarting), message: text(result && result.message, 500) || 'Reinicio da transcricao solicitado.' };
    },

    resume_server: async () => {
      if (!agent.runServerCommand) return { ok: false, error: 'Controle de energia indisponivel.' };
      const result = await agent.runServerCommand('ligar');
      return { ok: !(result && result.ok === false), changed: true, output: text(result && result.saida, 1200) };
    },

    pause_server: async () => {
      if (!agent.runServerCommand) return { ok: false, error: 'Controle de energia indisponivel.' };
      const result = await agent.runServerCommand('desligar');
      return { ok: !(result && result.ok === false), changed: true, output: text(result && result.saida, 1200) };
    },

    restart_backend_service: async () => {
      if (!agent.restartBackendService) return { ok: false, error: 'Reinicio do backend indisponivel. O helper seguro precisa estar instalado na VPS.' };
      const result = await agent.restartBackendService();
      if (result && result.ok === false) return { ok: false, error: result.error || 'Nao foi possivel reiniciar o backend.' };
      return { ok: true, changed: true, restarting: true, message: 'Reinicio do backend iniciado. A conexao pode cair por alguns segundos.' };
    },

    restart_vps: async () => {
      if (!agent.restartServer) return { ok: false, error: 'Reinicio da VPS indisponivel.' };
      const result = await agent.restartServer();
      if (result && result.ok === false) return { ok: false, error: result.error || 'Nao foi possivel reiniciar a VPS.' };
      return { ok: true, changed: true, restarting: true, message: 'Reinicio da VPS iniciado. Ela volta sozinha pelo systemd.' };
    }
  };
}

function createBillingTools(agent) {
  return {
    billing_monthly_summary: async () => monthlyBilling(agent),

    billing_overdue: async (args) => {
      const { now, rows } = billingRows(agent, args);
      const items = rows.map(({ zap, detail }) => ({
        zapId: zap.id,
        name: zap.name,
        status: detail.status,
        arrearsCount: detail.arrearsCount,
        arrearsAmountCents: detail.arrearsAmountCents,
        oldestUnpaidPeriod: detail.oldestUnpaidPeriod,
        daysOverdue: (detail.overdueMonths || []).reduce((max, invoice) => Math.max(max, invoice.daysOverdue || 0), 0),
        overdueMonths: (detail.overdueMonths || []).map(invoice => ({ period: invoice.period, dueDate: invoice.dueDate, amountCents: invoice.amountCents, daysOverdue: invoice.daysOverdue }))
      })).filter(item => item.arrearsCount > 0).sort((a, b) => b.daysOverdue - a.daysOverdue || b.arrearsAmountCents - a.arrearsAmountCents);
      return { ok: true, readOnly: true, at: now.toISOString(), totalArrearsCents: items.reduce((total, item) => total + item.arrearsAmountCents, 0), items };
    },

    billing_upcoming: async (args) => {
      const { now, rows } = billingRows(agent, args);
      const days = clampLimit(args.days, 60, 365);
      const limitAt = now.getTime() + days * 24 * 60 * 60 * 1000;
      const items = [];
      for (const { zap, detail } of rows) {
        for (const invoice of detail.invoices || []) {
          const due = Date.parse(invoice.dueAt);
          if (!invoice.paid && !invoice.cancelled && due >= now.getTime() && due <= limitAt) {
            items.push({ zapId: zap.id, name: zap.name, period: invoice.period, dueDate: invoice.dueDate, amountCents: invoice.amountCents, status: invoice.status, paymentOpensAt: invoice.paymentOpensAt });
          }
        }
      }
      items.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      return { ok: true, readOnly: true, days, totalUpcomingCents: items.reduce((total, item) => total + item.amountCents, 0), items };
    },

    billing_payment_history: async (args) => {
      const { rows } = billingRows(agent, args);
      const limit = clampLimit(args.limit, 100, 500);
      const allPayments = rows.flatMap(({ zap, detail }) => (detail.payments || []).map(payment => ({
        zapId: zap.id,
        name: zap.name,
        period: payment.period,
        paidAt: payment.paidAt,
        amountCents: payment.amountCents,
        amount: payment.amount,
        currency: payment.currency,
        note: text(payment.note, 300)
      }))).sort((a, b) => Date.parse(b.paidAt) - Date.parse(a.paidAt));
      const payments = allPayments.slice(0, limit);
      return { ok: true, readOnly: true, totalReceivedCents: allPayments.reduce((total, payment) => total + payment.amountCents, 0), returned: payments.length, payments };
    },

    billing_zap_detail: async (args) => {
      if (!args || !args.zap) return { ok: false, error: 'Informe o Zap (zap).' };
      const { rows } = billingRows(agent, args);
      if (!rows.length) return { ok: false, error: `Zap nao encontrado: ${args.zap}` };
      const { zap, detail } = rows[0];
      return {
        ok: true,
        readOnly: true,
        zap: { id: zap.id, name: zap.name },
        status: detail.status,
        active: detail.active,
        currentPeriod: detail.currentPeriod,
        monthlyAmount: detail.monthlyAmount,
        currency: detail.currency,
        dueDate: detail.dueDate,
        nextDueDate: detail.nextDueDate,
        arrearsCount: detail.arrearsCount,
        arrearsAmountCents: detail.arrearsAmountCents,
        invoices: (detail.invoices || []).map(({ cancellation, extensions, ...invoice }) => ({ ...invoice, extensions })),
        payments: (detail.payments || []).map(({ signature, ...payment }) => payment),
        cancellations: detail.cancellations
      };
    }
  };
}

module.exports = { createSecurityTools, createBillingTools, assessUpgrade, diagnose, explainKnownError, monthlyBilling };
