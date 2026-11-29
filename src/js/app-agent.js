// ============================================================
// Agente de IA do Dashboard - controla o app inteiro
// ------------------------------------------------------------
// A pessoa conversa no ChatBox do Dashboard e o agente usa
// ferramentas (JSON) para gerenciar Zaps, contatos bloqueados,
// treinamentos, enviar mensagens, responder estatisticas,
// gerar codigos de pareamento e ate reiniciar a VPS.
// O agente responde com a chave da app e tambem com a API de
// qualquer Zap configurado (fallback em sequencia).
// ============================================================
const AIResponder = require('./ai-responder');
const crypto = require('crypto');
const { redactSecrets, redactText, TOOL_RISK, guardTool, isConfirmationReply, isCancellationReply } = require('./agent-security');
const { selectSkill } = require('./agent-skills');
const { createSecurityTools, createBillingTools } = require('./agent-tools');

const MAX_STEPS = 40;
const MAX_HISTORY = 40;
const MAX_HISTORY_CHARS = 24000;
const PAIRING_WAIT_MS = 60000;
const PAIRING_POLL_MS = 1000;
const MODEL_ATTEMPT_TIMEOUT_MS = 180000;
const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

function canonicalArgs(value) {
  if (Array.isArray(value)) return value.map(canonicalArgs);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalArgs(value[key])]));
  }
  return value;
}

function argsHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalArgs(value || {}))).digest('hex');
}

const TOOL_GUIDE = {
  list_zaps: 'lista Zaps e situacao',
  add_zap: 'cria Zap {name, phone}',
  update_zap: 'altera Zap {zap, ...campos}',
  delete_zap: 'exclui Zap {zap}; exige confirmacao',
  block_contact: 'bloqueia contato {zap, number}',
  unblock_contact: 'desbloqueia contato {zap, number}',
  list_blocked: 'lista bloqueados {zap}',
  block_all_existing: 'bloqueia todos os contatos existentes {zap}; exige confirmacao',
  add_training: 'cria treinamento {zap, title, content}',
  list_trainings: 'lista treinamentos {zap}',
  delete_training: 'exclui treinamento {zap, trainingId}; exige confirmacao',
  send_message: 'envia mensagem {zap, number, texto}; exige confirmacao',
  get_stats: 'estatisticas de hoje {zap?}',
  search_contacts: 'procura contato {query}',
  server_status: 'resumo do servidor',
  server_command: 'comandos somente leitura {comando: status|zaps|ping|ajuda}',
  restart_server: 'reinicia a VPS; exige confirmacao',
  restart_vps: 'reinicia a VPS; exige confirmacao',
  restart_backend_service: 'reinicia somente o backend; exige confirmacao',
  pairing_code: 'gera codigo de pareamento {zap}',
  system_health_report: 'relatorio completo de saude, RAM, disco, Zaps, audio, backup e upgrade',
  diagnose_server: 'diagnostica causas sem alterar nada {focus?}',
  safe_repair_plan: 'mostra correcoes permitidas sem executar',
  server_resources: 'RAM, swap, disco, CPU e uptime',
  upgrade_assessment: 'avalia necessidade futura de upgrade',
  recent_server_errors: 'erros recentes do servidor {limit?}',
  server_log_summary: 'resumo operacional do log do servidor',
  zap_health: 'saude dos Zaps e sessoes {zap?}',
  zap_log_summary: 'resumo do log de cada Zap sem contedo das conversas {zap?, limit?}',
  audio_health: 'fila, motor STT, metricas e falhas de audio',
  retry_failed_audio: 'recoloca audios da DLQ na fila {limit?}',
  provider_health: 'provedores, chaves configuradas e modelos sem expor segredos',
  backup_health: 'idade, tamanho e integridade dos backups',
  config_health: 'integridade das configuracoes sem expor conteudo',
  connectivity_health: 'conexao com VPS, sincronizacao e healthcheck',
  whatsapp_sessions: 'estado das sessoes WhatsApp',
  explain_error: 'explica causa de um erro {query}; nao corrige',
  reconnect_zap: 'reconecta um Zap {zap}',
  reconnect_all_zaps: 'reconecta todos os Zaps desconectados',
  sync_server_config: 'sincroniza configuracoes com a VPS',
  restart_transcription_service: 'reinicia o servico seguro de transcricao',
  resume_server: 'liga o bot; exige confirmacao',
  pause_server: 'desliga o bot; exige confirmacao',
  billing_monthly_summary: 'faturamento esperado, recebido e pendente do mes',
  billing_overdue: 'ranking de atrasos {zap?}',
  billing_upcoming: 'proximos vencimentos {days?, zap?}',
  billing_payment_history: 'historico de pagamentos sem assinaturas {limit?, zap?}',
  billing_zap_detail: 'faturas e pagamentos de um Zap {zap}'
};

class AppAgent {
  constructor(deps) {
    this.ai = (deps && deps.aiResponder) || new AIResponder();
    this.getProviders = deps.getProviders;
    this.resolveProviderKey = deps.resolveProviderKey;
    this.loadZaps = deps.loadZaps;
    this.saveZaps = deps.saveZaps;
    this.loadTrainings = deps.loadTrainings;
    this.saveTrainings = deps.saveTrainings;
    this.getStore = deps.getConversationStore;
    this.whatsapp = deps.whatsapp;
    this.restartServer = deps.restartServer;
    this.getServerOverview = deps.getServerOverview;
    this.runServerCommand = deps.runServerCommand;
    this.requestServerPairing = deps.requestServerPairing;
    this.getServerPairingCodes = deps.getServerPairingCodes;
    this.isServerMode = deps.isServerMode;
    this.getResources = deps.getResources;
    this.getServerLogs = deps.getServerLogs;
    this.getZapLogs = deps.getZapLogs;
    this.getAudioHealth = deps.getAudioHealth;
    this.retryFailedAudio = deps.retryFailedAudio;
    this.getConfigHealth = deps.getConfigHealth;
    this.getBackupHealth = deps.getBackupHealth;
    this.getBillingLedger = deps.getBillingLedger;
    this.restartBackendService = deps.restartBackendService;
    this.restartTranscriptionService = deps.restartTranscriptionService;
    this.emitProgress = deps.emitProgress;
    this.now = typeof deps.now === 'function' ? deps.now : () => new Date();
    this.random = typeof deps.random === 'function' ? deps.random : Math.random;
    this.pairingWaitMs = Number.isFinite(Number(deps.pairingWaitMs)) ? Number(deps.pairingWaitMs) : PAIRING_WAIT_MS;
    this.pairingPollMs = Number.isFinite(Number(deps.pairingPollMs)) ? Number(deps.pairingPollMs) : PAIRING_POLL_MS;
    this.modelAttemptTimeoutMs = Number.isFinite(Number(deps.modelAttemptTimeoutMs)) ? Math.max(1000, Number(deps.modelAttemptTimeoutMs)) : MODEL_ATTEMPT_TIMEOUT_MS;
    this.pendingConfirmations = new Map();
    this.log = deps.log || function () {};
  }

  // ----------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------
  normNumber(n) {
    return String(n || '')
      .replace(/@(s\.whatsapp\.net|c\.us|g\.us|broadcast|newsletter)/gi, '')
      .replace(/[^\d+]/g, '');
  }

  findZap(ref, zaps) {
    const r = String(ref == null ? '' : ref).trim().toLowerCase();
    if (!r) return null;
    const list = Array.isArray(zaps) ? zaps : [];
    const idMatches = list.filter(x => String(x.id).toLowerCase() === r);
    if (idMatches.length === 1) return idMatches[0];
    const nameMatches = list.filter(x => String(x.name || '').trim().toLowerCase() === r);
    if (nameMatches.length === 1) return nameMatches[0];
    const digits = r.replace(/\D/g, '');
    if (digits.length >= 10) {
      const phoneMatches = list.filter(x => String(x.phone || '').replace(/\D/g, '') === digits);
      if (phoneMatches.length === 1) return phoneMatches[0];
    }
    return null;
  }

  zapSummary(z, store) {
    let connected = false;
    try {
      connected = !!(this.whatsapp && this.whatsapp.getStatus && this.whatsapp.getStatus(String(z.id)).status === 'ready');
    } catch (_) {}
    let blocked = Array.isArray(z.blockedContacts) ? z.blockedContacts.length : 0;
    let trainings = 0;
    try {
      const all = this.loadTrainings ? this.loadTrainings() : {};
      trainings = (all[String(z.id)] || []).length;
    } catch (_) {}
    return {
      id: z.id,
      name: z.name,
      phone: z.phone || '',
      enabled: z.enabled !== false,
      autoReply: z.autoReply !== false,
      instantReply: !!z.instantReply,
      personality: z.personality || 'padrao',
      area: z.area || '',
      connected,
      blocked,
      trainings
    };
  }

  // ----------------------------------------------------------
  // Estatisticas de hoje (conversation store)
  // ----------------------------------------------------------
  getStats() {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const byZap = {};
    const store = this.getStore ? this.getStore() : null;
    if (store && Array.isArray(store.conversations)) {
      for (const c of store.conversations) {
        const zid = String(c.zapId);
        if (!byZap[zid]) byZap[zid] = { zapId: zid, received: 0, aiReplies: 0, chats: new Set() };
        for (const m of (c.messages || [])) {
          if ((m.at || 0) < start) continue;
          if (m.role === 'assistant') {
            byZap[zid].aiReplies++;
            byZap[zid].chats.add(c.chatId);
          } else if (m.role === 'user') {
            byZap[zid].received++;
          }
        }
      }
    }
    const zaps = this.loadZaps ? this.loadZaps() : [];
    const list = [];
    let totalReceived = 0;
    let totalReplies = 0;
    for (const zid of Object.keys(byZap)) {
      const v = byZap[zid];
      const zap = zaps.find(z => String(z.id) === zid);
      totalReceived += v.received;
      totalReplies += v.aiReplies;
      list.push({
        zapId: zid,
        zapName: zap ? zap.name : '(zap removido)',
        received: v.received,
        aiReplies: v.aiReplies,
        chats: v.chats.size
      });
    }
    list.sort((a, b) => b.aiReplies - a.aiReplies);
    return { day, totalReceived, totalReplies, byZap: list };
  }

  // ----------------------------------------------------------
  // Estado + prompt
  // ----------------------------------------------------------
  buildState() {
    const zaps = this.loadZaps ? this.loadZaps() : [];
    const providers = this.getProviders ? this.getProviders() : [];
    const lines = [];

    lines.push('## ZAPS (contas de WhatsApp)');
    if (!zaps.length) lines.push('(nenhum zap cadastrado)');
    for (const z of zaps) {
      const s = this.zapSummary(z);
      lines.push(`- id=${s.id} | nome="${s.name}" | telefone=${s.phone || 'n/d'} | ativo=${s.enabled ? 'sim' : 'nao'} | auto-resposta=${s.autoReply ? 'sim' : 'nao'} | resposta-instantanea=${s.instantReply ? 'sim' : 'nao'} | personalidade=${s.personality}${s.area ? ' (' + s.area + ')' : ''} | conectado=${s.connected ? 'SIM' : 'nao'} | bloqueados=${s.blocked} | treinamentos=${s.trainings}`);
    }

    lines.push('');
    lines.push('## PROVEDORES DE IA COM CHAVE (chave da propria app)');
    const withKey = [];
    for (const p of providers) {
      const resolved = this.resolveProviderKey ? this.resolveProviderKey(p) : p;
      if (resolved && resolved.apiKey) {
        withKey.push(p);
        lines.push(`- ${p.name} | modelos: ${(p.models || []).map(m => m.id).join(', ') || 'n/d'}`);
      }
    }
    if (!withKey.length) lines.push('(nenhum provedor com chave - a IA do app nao responde)');

    const stats = this.getStats();
    lines.push('');
    lines.push(`## ESTATISTICAS DE HOJE (${stats.day})`);
    lines.push(`- mensagens recebidas: ${stats.totalReceived} | respostas da IA: ${stats.totalReplies}`);
    for (const b of stats.byZap) {
      lines.push(`  - ${b.zapName}: recebidas=${b.received}, respostas IA=${b.aiReplies}, conversas atendidas=${b.chats}`);
    }

    return lines.join('\n');
  }

  buildSystemPrompt(state, mentions, skill, providerLabel) {
    const mentionLines = (mentions || []).map(m =>
      `- ${m.token} -> nome: ${m.name || 'n/d'}, numero: ${m.number || 'NAO RESOLVIDO (use search_contacts)'}`);
    const mentionBlock = mentionLines.length
      ? `\n## MENCOES @ NA MENSAGEM DA PESSOA\n${mentionLines.join('\n')}\n`
      : '';

    const skillBlock = skill ? `\n${skill.instructions}\n` : '';
    const providerBlock = `\n## PROVEDOR SELECIONADO PARA ESTA TAREFA\n${providerLabel || 'Todos os provedores com chave'}. O sistema escolhe um modelo aleatorio dentro dessa selecao e troca para o proximo modelo disponivel se houver erro.\n`;

    return `Voce e o AGENTE OFICIAL do app "Assistente do Zap" (Link do WhatsApp). Voce conversa com o dono do app no ChatBox do Dashboard e CONTROLA O APP INTEIRO pelas ferramentas.

Sempre responda em PORTUGUES DO BRASIL, direto, preciso e educado. Sem emojis excessivos.
Antes de agir, faca um diagnostico interno, compare as evidencias e escolha a acao mais segura. Nao exponha raciocinio oculto; quando util, inclua um "plan" curto no JSON da ferramenta.
${providerBlock}${skillBlock}
${state}
${mentionBlock}
## COMO USAR FERRAMENTAS
Quando precisar executar uma acao ou buscar dados atuais, responda APENAS com um JSON puro (sem texto fora do JSON, sem markdown):
{"tool": "nome_da_ferramenta", "args": {...}, "plan": "resumo curto do que sera feito"}

Depois voce recebe o RESULTADO da ferramenta e ai sim responde em texto normal para a pessoa, confirmando o que foi feito.
NUNCA invente resultados: so afirme algo que veio no RESULTADO. Nao finja ter reiniciado, corrigido, pago ou conectado nada.
Se a ferramenta retornar ok:false, explique o problema e, se possivel, tente outra ferramenta segura.
Se retornar needsConfirmation:true, pare e PECA confirmacao clara; nao tente contornar a protecao.

## FERRAMENTAS DISPONIVEIS
${this.toolGuide()}

Regras:
- Para mandar mensagem ou bloquear, se voce so tem o NOME da pessoa (@maria), use search_contacts primeiro para achar o numero.
- "zap" deve ser o id, o nome exato ou o telefone completo; referencias ambigua ou parcial nao sao aceitas.
- Perguntas sobre o app: responda usando o estado; use ferramentas para dados atuais de servidor, audio, backups ou pagamentos.
- Pode executar VARIAS ferramentas em sequencia para tarefas longas. Nao existe timeout total de pensamento; evite repetir a mesma chamada sem progresso.
- Acoes destrutivas, envio externo, pausa e reinicio sempre geram uma confirmacao descartavel vinculada a acao e ao alvo. Nunca trate um boolean do cliente como autorizacao.
- Para diagnostico de servidor, comece por diagnose_server ou safe_repair_plan. Eles nao alteram nada.
- Para saude do sistema, use system_health_report e upgrade_assessment; se audio estiver com falha, use audio_health.
- Para faturamento, use somente ferramentas billing_*; nunca altere faturas ou pagamentos.
- Nunca use shell arbitrario nem tente editar .env, chaves, firewall, portas, pacotes, usuarios ou apagar arquivos.
- Para conectar um Zap desconectado, use reconnect_zap; se precisar de pareamento novo, use pairing_code e entregue o codigo com as instrucoes.
- Se a pessoa mandar uma imagem, descreva/analise a imagem com o texto dela.`;
  }

  toolGuide() {
    return Object.entries(TOOL_GUIDE)
      .map(([name, description]) => `- ${name} [${TOOL_RISK[name] || 'read'}] - ${description}`)
      .join('\n');
  }

  // ----------------------------------------------------------
  // Parse da resposta da IA -> ferramenta
  // ----------------------------------------------------------
  parseTool(raw) {
    let t = String(raw || '').trim();
    t = t.replace(/^```(?:json)?/i, '').replace(/```\s*$/i, '').trim();
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const obj = JSON.parse(t.slice(start, end + 1));
        if (obj && typeof obj.tool === 'string') {
          return {
            tool: obj.tool,
            args: (obj.args && typeof obj.args === 'object') ? obj.args : {},
            plan: String(obj.plan || '').slice(0, 500),
            reason: String(obj.reason || '').slice(0, 500)
          };
        }
      } catch (_) {}
    }
    // Fallback: achar "tool" e "args" mesmo com lixo em volta
    const tm = t.match(/"tool"\s*:\s*"([^"]+)"/);
    if (tm) {
      const am = t.match(/"args"\s*:\s*(\{[\s\S]*?\})\s*(?:,|\}|$)/);
      let args = {};
      if (am) {
        try { args = JSON.parse(am[1]); } catch (_) {}
      }
      return { tool: tm[1], args, plan: '', reason: '' };
    }
    return null;
  }

  // ----------------------------------------------------------
  // Ferramentas
  // ----------------------------------------------------------
  _pruneConfirmations() {
    const now = this.now().getTime();
    for (const [token, pending] of this.pendingConfirmations) {
      if (pending.expiresAt <= now) this.pendingConfirmations.delete(token);
    }
    while (this.pendingConfirmations.size > 20) {
      this.pendingConfirmations.delete(this.pendingConfirmations.keys().next().value);
    }
  }

  _latestConfirmation() {
    this._pruneConfirmations();
    return [...this.pendingConfirmations.values()].sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  }

  _prepareConfirmation(payload, message) {
    const token = String((payload && payload.confirmationToken) || '').trim();
    if (token) {
      this._pruneConfirmations();
      const pending = this.pendingConfirmations.get(token);
      if (!pending) return { invalid: true };
      if (isCancellationReply(message)) {
        this.pendingConfirmations.delete(token);
        return { cancelled: true };
      }
      return { pending };
    }
    const latest = this._latestConfirmation();
    if (!latest) return null;
    if (isCancellationReply(message)) {
      this.pendingConfirmations.delete(latest.token);
      return { cancelled: true };
    }
    if (isConfirmationReply(message)) return { pending: latest };
    return null;
  }

  _confirmationSummary(tool, args) {
    if (args.zap != null) {
      const zap = this.findZap(args.zap, this.loadZaps());
      return `${tool} no Zap ${zap ? zap.name || zap.id : args.zap}`;
    }
    if (tool === 'send_message') return `enviar mensagem para ${args.number || args.phone || 'o contato informado'}`;
    if (tool === 'restart_vps' || tool === 'restart_server') return 'reiniciar a VPS';
    if (tool === 'restart_backend_service') return 'reiniciar somente o backend';
    if (tool === 'pause_server') return 'pausar o servidor';
    if (tool === 'resume_server') return 'retomar o servidor';
    return tool;
  }

  _createConfirmation(tool, args) {
    this._pruneConfirmations();
    const now = this.now();
    const token = crypto.randomBytes(24).toString('base64url');
    const pending = {
      token,
      tool,
      args: canonicalArgs(args),
      hash: argsHash(args),
      summary: this._confirmationSummary(tool, args),
      createdAt: now.getTime(),
      expiresAt: now.getTime() + CONFIRMATION_TTL_MS
    };
    this.pendingConfirmations.set(token, pending);
    return {
      token,
      tool,
      args: redactSecrets(pending.args, { maxString: 2000 }),
      summary: pending.summary,
      expiresAt: new Date(pending.expiresAt).toISOString()
    };
  }

  _normalizeToolArgs(name, args) {
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
    if (safeArgs.zap != null && this.loadZaps) {
      const zap = this.findZap(safeArgs.zap, this.loadZaps());
      if (!zap) return { error: 'Zap nao encontrado ou referencia ambigua. Informe o ID ou o nome exato.' };
      safeArgs.zap = String(zap.id);
    }
    return { args: safeArgs };
  }

  async execute(name, args, context = {}) {
    const normalized = String(name || '').toLowerCase();
    const fn = this._tools[normalized];
    if (!fn) {
      return { ok: false, error: `Ferramenta desconhecida: ${name}. Disponiveis: ${Object.keys(this._tools).join(', ')}` };
    }
    const normalizedArgs = this._normalizeToolArgs(normalized, args);
    if (normalizedArgs.error) return { ok: false, error: normalizedArgs.error };
    const safeArgs = normalizedArgs.args;
    if (context.confirmation && context.confirmation.verified === true) {
      this._pruneConfirmations();
      const pending = this.pendingConfirmations.get(context.confirmation.token);
      if (!pending || pending.tool !== normalized || pending.hash !== argsHash(safeArgs)) {
        return { ok: false, needsConfirmation: true, error: 'A confirmacao e invalida, expirou ou nao corresponde a acao solicitada.' };
      }
      this.pendingConfirmations.delete(pending.token);
    }
    const blocked = guardTool(normalized, safeArgs, context);
    if (blocked) {
      if (blocked.needsConfirmation) {
        return { ...blocked, confirmation: this._createConfirmation(normalized, safeArgs) };
      }
      return blocked;
    }
    try {
      const result = await fn.call(this, safeArgs);
      return redactSecrets(result, { maxString: 6000 });
    } catch (e) {
      return { ok: false, error: redactText(e.message || String(e)) };
    }
  }

  agentAction(input = {}) {
    return this.execute(input.action, input, { message: input.message || '', trustedUserAction: input.userConfirmed === true });
  }

  get _tools() {
    return {
      ...createSecurityTools(this),
      ...createBillingTools(this),

      list_zaps: async () => {
        const zaps = this.loadZaps();
        return { ok: true, zaps: zaps.map(z => this.zapSummary(z)) };
      },

      add_zap: async (a) => {
        const name = String(a.name || '').trim();
        const phone = this.normNumber(a.phone);
        if (!name) return { ok: false, error: 'Informe o nome do Zap (name).' };
        if (phone.replace(/\D/g, '').length < 10) return { ok: false, error: 'Telefone invalido (use DDD + numero, ex: 5511999999999).' };
        const zaps = this.loadZaps();
        if (zaps.some(z => String(z.phone || '').replace(/\D/g, '') === phone.replace(/\D/g, ''))) {
          return { ok: false, error: `Ja existe um Zap com o telefone ${phone}.` };
        }
        const providers = (this.getProviders() || [])
          .filter(p => { const r = this.resolveProviderKey ? this.resolveProviderKey(p) : p; return r && r.apiKey; })
          .map(p => p.id);
        const now = Date.now();
        const newZap = {
          id: now,
          name,
          phone,
          personality: 'padrao',
          area: '',
          providers,
          model: 'auto',
          autoReply: true,
          enabled: true,
          blockedContacts: [],
          runtimeStatus: 'disconnected',
          status: 'Desconectado',
          statusClass: 'offline',
          createdAt: new Date().toLocaleDateString('pt-BR') + ' as ' + new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
        };
        zaps.unshift(newZap);
        this.saveZaps(zaps);
        return { ok: true, zap: { id: newZap.id, name: newZap.name, phone: newZap.phone }, aviso: 'Zap criado. Ele nasce DESCONECTADO - a pessoa precisa conectar pelo botao Conectar.' };
      },

      update_zap: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const changed = [];
        if (a.name !== undefined) { z.name = String(a.name).trim() || z.name; changed.push('nome'); }
        if (a.enabled !== undefined) { z.enabled = !!a.enabled; changed.push('ativo=' + z.enabled); }
        if (a.autoReply !== undefined) { z.autoReply = !!a.autoReply; changed.push('auto-resposta=' + z.autoReply); }
        if (a.instantReply !== undefined) { z.instantReply = !!a.instantReply; changed.push('resposta-instantanea=' + z.instantReply); }
        if (a.personality !== undefined) {
          const p = String(a.personality).toLowerCase();
          if (!['padrao', 'vendedor', 'atendente', 'especialista'].includes(p)) {
            return { ok: false, error: `Personalidade invalida: ${a.personality}. Use: padrao, vendedor, atendente ou especialista.` };
          }
          z.personality = p;
          changed.push('personalidade=' + p);
        }
        if (a.area !== undefined) { z.area = String(a.area); changed.push('area'); }
        if (!changed.length) return { ok: false, error: 'Nenhum campo para alterar. Envie enabled, autoReply, instantReply, personality, area ou name.' };
        this.saveZaps(zaps);
        return { ok: true, zap: { id: z.id, name: z.name }, alterado: changed.join(', ') };
      },

      delete_zap: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const idx = zaps.indexOf(z);
        zaps.splice(idx, 1);
        this.saveZaps(zaps);
        try {
          if (this.whatsapp && this.whatsapp.disconnectZap) {
            await this.whatsapp.disconnectZap(String(z.id), 'zap excluido');
          }
        } catch (_) {}
        const trainings = this.loadTrainings();
        const hadTrainings = (trainings[String(z.id)] || []).length;
        if (trainings[String(z.id)]) {
          delete trainings[String(z.id)];
          this.saveTrainings(trainings);
        }
        try {
          const store = this.getStore ? this.getStore() : null;
          if (store && store.clearForZap) store.clearForZap(String(z.id));
        } catch (_) {}
        return { ok: true, apagado: { id: z.id, name: z.name }, treinamentosRemovidos: hadTrainings };
      },

      block_contact: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const num = this.normNumber(a.number).replace(/\D/g, '');
        if (num.length < 10) return { ok: false, error: `Numero invalido: ${a.number}` };
        if (!Array.isArray(z.blockedContacts)) z.blockedContacts = [];
        const already = z.blockedContacts.some(b => this.normNumber(b).replace(/\D/g, '') === num);
        if (!already) {
          z.blockedContacts.push(num);
          this.saveZaps(zaps);
        }
        return { ok: true, zap: z.name, bloqueado: num, totalBloqueados: z.blockedContacts.length, jaEstava: already };
      },

      unblock_contact: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const num = this.normNumber(a.number).replace(/\D/g, '');
        if (!Array.isArray(z.blockedContacts) || !z.blockedContacts.length) {
          return { ok: false, error: `O Zap ${z.name} nao tem contatos bloqueados.` };
        }
        const before = z.blockedContacts.length;
        z.blockedContacts = z.blockedContacts.filter(b => this.normNumber(b).replace(/\D/g, '') !== num);
        if (z.blockedContacts.length === before) {
          return { ok: false, error: `Numero ${num} nao esta bloqueado no Zap ${z.name}.` };
        }
        this.saveZaps(zaps);
        return { ok: true, zap: z.name, desbloqueado: num, totalBloqueados: z.blockedContacts.length };
      },

      list_blocked: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        return { ok: true, zap: z.name, bloqueados: Array.isArray(z.blockedContacts) ? z.blockedContacts : [] };
      },

      block_all_existing: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        if (!Array.isArray(z.blockedContacts)) z.blockedContacts = [];
        const contacts = new Map();
        const addChat = (chatId) => {
          const raw = String(chatId || '').trim();
          if (!raw || /@(?:g\.us|broadcast|newsletter|lid)$/i.test(raw)) return;
          if (!/^(?:\+?\d{10,15})(?:@(?:s\.whatsapp\.net|c\.us))?$/i.test(raw)) return;
          const number = raw.replace(/\D/g, '');
          if (number.length >= 10 && number.length <= 15) contacts.set(number, raw);
        };
        try {
          if (this.whatsapp && typeof this.whatsapp.getConversations === 'function') {
            for (const conversation of this.whatsapp.getConversations(String(z.id)) || []) addChat(conversation && conversation.chatId);
          }
        } catch (_) {}
        try {
          const store = this.getStore ? this.getStore() : null;
          for (const conversation of (store && Array.isArray(store.conversations) ? store.conversations : [])) {
            if (String(conversation.zapId) === String(z.id)) addChat(conversation.chatId);
          }
        } catch (_) {}
        const blockedSet = new Set(z.blockedContacts.map(value => String(value).replace(/\D/g, '')));
        let added = 0;
        for (const number of contacts.keys()) {
          if (!blockedSet.has(number)) {
            z.blockedContacts.push(number);
            blockedSet.add(number);
            added++;
          }
        }
        this.saveZaps(zaps);
        return { ok: true, zap: z.name, encontrados: contacts.size, adicionados: added, totalBloqueados: z.blockedContacts.length };
      },

      add_training: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const title = String(a.title || '').trim();
        const content = String(a.content || '').trim();
        if (!title) return { ok: false, error: 'Informe o titulo do treinamento (title).' };
        if (!content) return { ok: false, error: 'Informe o conteudo do treinamento (content).' };
        const all = this.loadTrainings();
        const key = String(z.id);
        if (!all[key]) all[key] = [];
        const now = Date.now();
        const training = {
          id: 'tr_' + now + '_' + Math.random().toString(36).slice(2, 8),
          title,
          content,
          images: [],
          links: [],
          enabled: true,
          createdAt: now,
          updatedAt: now
        };
        all[key].push(training);
        this.saveTrainings(all);
        return { ok: true, zap: z.name, treinamento: { id: training.id, title: training.title }, total: all[key].length };
      },

      list_trainings: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const all = this.loadTrainings();
        const list = (all[String(z.id)] || []).map(t => ({
          id: t.id,
          title: t.title,
          enabled: t.enabled !== false,
          preview: String(t.content || '').substring(0, 80)
        }));
        return { ok: true, zap: z.name, treinamentos: list };
      },

      delete_training: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const all = this.loadTrainings();
        const key = String(z.id);
        const list = all[key] || [];
        const idx = list.findIndex(t => String(t.id) === String(a.trainingId));
        if (idx === -1) return { ok: false, error: `Treinamento ${a.trainingId} nao encontrado no Zap ${z.name}.` };
        const [removed] = list.splice(idx, 1);
        this.saveTrainings(all);
        return { ok: true, zap: z.name, apagado: { id: removed.id, title: removed.title }, restantes: list.length };
      },

      send_message: async (a) => {
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        if (!this.whatsapp || !this.whatsapp.getStatus) return { ok: false, error: 'WhatsApp indisponivel.' };
        const status = this.whatsapp.getStatus(String(z.id));
        if (!status || status.status !== 'ready') {
          return { ok: false, error: `O Zap ${z.name} nao esta conectado. Conecte-o antes de enviar mensagens.` };
        }
        const num = this.normNumber(a.number);
        const texto = String(a.texto !== undefined ? a.texto : (a.text || '')).trim();
        if (!num) return { ok: false, error: 'Informe o numero de destino (number).' };
        if (!texto) return { ok: false, error: 'Informe o texto da mensagem (texto).' };
        await this.whatsapp.sendMessage(String(z.id), num, texto);
        return { ok: true, zap: z.name, enviadoPara: num, texto };
      },

      get_stats: async (a) => {
        const stats = this.getStats();
        let byZap = stats.byZap;
        if (a && a.zap) {
          const zaps = this.loadZaps();
          const z = this.findZap(a.zap, zaps);
          if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
          byZap = byZap.filter(b => String(b.zapId) === String(z.id));
        }
        return { ok: true, dia: stats.day, recebidas: stats.totalReceived, respostasIA: stats.totalReplies, porZap: byZap };
      },

      search_contacts: async (a) => {
        const query = String(a.query || '').trim().toLowerCase();
        const qDigits = query.replace(/\D/g, '');
        if (!query) return { ok: false, error: 'Informe o que procurar (query).' };
        if (!this.whatsapp || !this.whatsapp.getConversations) return { ok: false, error: 'WhatsApp indisponivel.' };
        const zaps = this.loadZaps();
        const hits = [];
        for (const z of zaps) {
          let convs = [];
          try { convs = this.whatsapp.getConversations(String(z.id)) || []; } catch (_) { continue; }
          for (const c of convs) {
            const contact = c.contact || {};
            const name = String(contact.name || contact.pushname || contact.shortName || '');
            const number = this.normNumber(contact.number || contact.id || '');
            const digits = number.replace(/\D/g, '');
            const match = (name && name.toLowerCase().includes(query)) ||
              (qDigits.length >= 4 && digits.includes(qDigits));
            if (match) {
              hits.push({ name: name || number, number: digits || number, zapId: z.id, zapName: z.name, chatId: c.chatId });
              if (hits.length >= 10) break;
            }
          }
          if (hits.length >= 10) break;
        }
        return { ok: true, resultados: hits, nota: hits.length ? undefined : 'Nenhum contato encontrado.' };
      },

      server_status: async () => {
        if (!this.getServerOverview) return { ok: false, error: 'Painel do servidor indisponivel neste ambiente.' };
        const ov = await this.getServerOverview();
        if (!ov) return { ok: false, error: 'Sem informacoes do servidor agora.' };
        return { ok: true, servidor: ov };
      },

      server_command: async (a) => {
        if (!this.runServerCommand) return { ok: false, error: 'Terminal do servidor indisponivel neste ambiente.' };
        const cmd = String(a.comando || a.command || '').trim().toLowerCase();
        if (!cmd) return { ok: false, error: 'Informe o comando (comando).' };
        const root = cmd.split(/\s+/)[0];
        const allowed = ['status', 'zaps', 'listar', 'ping', 'ajuda', 'help'];
        if (!allowed.includes(root)) {
          return { ok: false, error: `Comando de leitura nao permitido: "${root}". Use as ferramentas especificas para alterar a operacao. Permitidos: ${allowed.join(', ')}` };
        }
        const out = await this.runServerCommand(cmd);
        const saida = String((out && (out.saida || out.error)) || '').slice(0, 1200) || 'Comando executado. Veja o terminal do painel do servidor.';
        return { ok: !(out && out.ok === false), comando: cmd, saida };
      },

      restart_server: async () => {
        if (!this.restartServer) return { ok: false, error: 'Reinicio do servidor indisponivel neste ambiente.' };
        const out = await this.restartServer();
        if (out && out.ok === false) return { ok: false, error: out.error || 'Nao foi possivel reiniciar.' };
        return { ok: true, aviso: 'Reinicio iniciado. A VPS volta sozinha em cerca de 1 minuto.' };
      },

      pairing_code: async (a) => {
        if (!this.requestServerPairing) return { ok: false, error: 'Geracao de codigo de pareamento indisponivel neste ambiente.' };
        const zaps = this.loadZaps();
        const z = this.findZap(a.zap, zaps);
        if (!z) return { ok: false, error: `Zap nao encontrado: ${a.zap}` };
        const phone = this.normNumber(z.phone);
        if (phone.replace(/\D/g, '').length < 10) {
          return { ok: false, error: `O Zap ${z.name} nao tem telefone valido. Cadastre o telefone do Zap primeiro.` };
        }
        let initialStatus = null;
        try {
          initialStatus = this.whatsapp && this.whatsapp.getStatus
            ? this.whatsapp.getStatus(String(z.id))
            : null;
        } catch (_) {}
        if (initialStatus && (initialStatus.status === 'ready' || initialStatus.status === 'authenticated')) {
          return { ok: true, zap: z.name, status: initialStatus.status, mensagem: `O Zap ${z.name} ja esta conectado; nao e necessario digitar outro codigo.` };
        }
        const previousPairingCode = initialStatus ? (initialStatus.pairingCode || '') : '';
        let requestedAt = Date.now();
        try {
          const req = await this.requestServerPairing(String(z.id), phone);
          if (req && req.ok === false) return { ok: false, error: req.error || 'Falha ao pedir o codigo.' };
          if (req && Number.isFinite(Number(req.requestedAt))) requestedAt = Number(req.requestedAt);
        } catch (e) {
          return { ok: false, error: 'Nao consegui pedir o codigo: ' + (e && e.message ? e.message : e) };
        }
        const deadline = Date.now() + this.pairingWaitMs;
        let lastStatus = 'desconhecido';
        let lastError = '';
        while (Date.now() < deadline) {
          try {
            if (this.getServerPairingCodes) {
              const codes = await this.getServerPairingCodes();
              const entry = (codes && codes.codes) || codes || {};
              const mine = entry[String(z.id)];
              const mineTs = Date.parse(mine && mine.ts);
              const mineFresh = mine && (!mine.ts || (Number.isFinite(mineTs) && mineTs >= requestedAt));
              if (mineFresh && mine.code) {
                return {
                  ok: true,
                  zap: z.name,
                  codigo: mine.code,
                  status: mine.status,
                  dica: 'No celular do Zap: WhatsApp > Aparelhos conectados > Conectar aparelho > digite o codigo.'
                };
              }
              if (mineFresh && mine.status === 'erro') {
                return { ok: false, error: `Falha ao gerar o codigo do Zap ${z.name}: ${mine.error || mine.motivo || 'motivo nao informado'}` };
              }
              if (mineFresh && mine.status === 'done') {
                return { ok: false, error: `O pareamento do Zap ${z.name} finalizou, mas nenhum codigo foi publicado.` };
              }
            }
          } catch (_) {}
          try {
            if (this.whatsapp && this.whatsapp.getStatus) {
              const st = this.whatsapp.getStatus(String(z.id));
              if (st) {
                lastStatus = st.status || lastStatus;
                lastError = st.pairingError || lastError;
                if (st.pairingCode && st.pairingCode !== previousPairingCode) {
                  return {
                    ok: true,
                    zap: z.name,
                    codigo: st.pairingCode,
                    status: st.status,
                    dica: 'No celular do Zap: WhatsApp > Aparelhos conectados > Conectar aparelho > digite o codigo.'
                  };
                }
                if (st.status === 'ready' || st.status === 'authenticated') {
                  return { ok: true, zap: z.name, status: st.status, mensagem: `O Zap ${z.name} ja esta conectado; nao e necessario digitar outro codigo.` };
                }
                if (st.pairingError || st.status === 'pairing_error') {
                  return { ok: false, error: `Falha ao gerar o codigo do Zap ${z.name}: ${st.pairingError || 'motivo nao informado'}` };
                }
              }
            }
          } catch (_) {}
          await new Promise(r => setTimeout(r, this.pairingPollMs));
        }
        const seconds = Math.round(this.pairingWaitMs / 1000);
        return {
          ok: true,
          pending: true,
          zap: z.name,
          status: lastStatus,
          motivo: lastError || undefined,
          mensagem: `O pedido foi aceito, mas o codigo do Zap ${z.name} ainda esta sendo gerado apos ${seconds}s. Estado: ${lastStatus}.${lastError ? ` Motivo: ${lastError}.` : ''} Acompanhe na tela de conexao do Zap.`
        };
      }
    };
  }

  // ----------------------------------------------------------
  // Chamada ao modelo (chaves do app + APIs de TODOS os Zaps)
  // ----------------------------------------------------------
  async callModels(messages, options = {}) {
    const providersData = (this.getProviders && this.getProviders()) || [];
    const selectedProviderId = options.providerId && options.providerId !== 'all' ? String(options.providerId) : '';
    let tryList = [];
    const seen = new Set();
    const pushEntry = (provider, model) => {
      if (!provider || !provider.apiKey || !model) return;
      const key = `${provider.name}|${provider.baseUrl || ''}|${model.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      tryList.push({ provider, model });
    };

    for (const p of providersData) {
      const resolved = this.resolveProviderKey ? this.resolveProviderKey(p) : p;
      if (!resolved || !resolved.apiKey) continue;
      for (const m of (resolved.models || [])) pushEntry(resolved, m);
    }

    // Qualquer API de qualquer Zap entra na lista de tentativas
    try {
      const zaps = this.loadZaps ? this.loadZaps() : [];
      for (const z of zaps) {
        const list = this.ai.getModelsToTry ? this.ai.getModelsToTry(z, providersData) : [];
        for (const e of (list || [])) pushEntry(e.provider, e.model);
      }
    } catch (_) {}

    if (selectedProviderId) {
      if (!providersData.some(provider => String(provider.id) === selectedProviderId)) {
        throw new Error(`Provedor selecionado nao encontrado: ${selectedProviderId}`);
      }
      tryList = tryList.filter(entry => String(entry.provider.id || '') === selectedProviderId);
    }
    for (let i = tryList.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [tryList[i], tryList[j]] = [tryList[j], tryList[i]];
    }

    if (!tryList.length) {
      throw new Error(selectedProviderId
        ? 'Nenhum modelo com chave disponivel no provedor selecionado.'
        : 'Nenhum provedor de IA com chave configurada. Configure em Provedores.');
    }
    let lastErr = null;
    for (const entry of tryList) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.modelAttemptTimeoutMs);
      if (timer.unref) timer.unref();
      try {
        if (typeof options.onAttempt === 'function') {
          options.onAttempt({ providerId: entry.provider.id, providerName: entry.provider.name, modelId: entry.model.id });
        }
        const text = await this.ai.callAI(entry.provider, entry.model, messages, { signal: controller.signal });
        if (text && String(text).trim()) return String(text);
        lastErr = new Error('resposta vazia');
      } catch (e) {
        lastErr = controller.signal.aborted
          ? new Error(`tempo limite por tentativa excedido em ${entry.provider.name}/${entry.model.id}`)
          : e;
        this.log('warn', redactText(`Agente: falha em ${entry.provider.name}/${entry.model.id}: ${e.message || String(e)}`));
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(redactText('A IA não respondeu agora. Último erro: ' + (lastErr ? lastErr.message : 'desconhecido')));
  }

  // ----------------------------------------------------------
  // Loop principal
  // ----------------------------------------------------------
  async run(payload, onProgress) {
    payload = payload && typeof payload === 'object' ? payload : {};
    const message = String(payload.message || '').trim();
    const images = Array.isArray(payload.images)
      ? payload.images.filter(im => im && im.dataUrl).slice(0, 4)
      : [];
    const runId = crypto.randomBytes(16).toString('hex');
    if (!message && !images.length && !payload.confirmationToken) return { reply: 'Escreva uma mensagem para eu ajudar.', steps: [], runId };

    const emit = typeof onProgress === 'function' ? onProgress : this.emitProgress;
    const progress = (data) => {
      if (typeof emit !== 'function') return;
      try { emit({ ...data, runId, at: new Date().toISOString() }); } catch (_) {}
    };
    progress({ phase: 'thinking', message: 'Analisando o pedido e as evidencias disponiveis.' });

    const prepared = this._prepareConfirmation(payload, message);
    if (prepared && prepared.cancelled) {
      return { reply: 'Ação cancelada. Nenhuma alteração foi feita.', steps: [], runId, cancelled: true };
    }
    if (prepared && prepared.invalid) {
      return { reply: 'Essa confirmação é inválida ou expirou. Peça a ação novamente para gerar uma nova confirmação.', steps: [], runId, error: true };
    }
    if (prepared && prepared.pending) {
      const pending = prepared.pending;
      progress({ phase: 'plan', tool: pending.tool, message: `Executando a ação confirmada: ${pending.summary}.` });
      const result = await this.execute(pending.tool, pending.args, {
        message,
        confirmation: { verified: true, token: pending.token, tool: pending.tool }
      });
      const safeResult = redactSecrets(result, { maxString: 6000 });
      let info = '';
      try { info = JSON.stringify(safeResult).slice(0, 500); } catch (_) { info = safeResult.error || ''; }
      const step = { tool: pending.tool, ok: !!(result && result.ok), plan: `Ação confirmada: ${pending.summary}`, info };
      progress({ phase: 'tool', tool: pending.tool, ok: step.ok, message: step.ok ? 'Ação confirmada concluída.' : 'A ação confirmada falhou.' });
      if (result && result.restarting) {
        return { reply: result.message || 'Reinicio iniciado. A conexao pode cair por alguns segundos e voltar sozinha.', steps: [step], runId, ok: true, restarting: true };
      }
      if (result && result.needsConfirmation) {
        return { reply: 'A confirmação não corresponde mais à ação. Peça novamente para gerar uma nova autorização.', steps: [step], runId, awaitingConfirmation: true, error: true };
      }
      return {
        reply: result && result.ok
          ? `Ação confirmada e executada: ${pending.summary}.`
          : `Não foi possível executar a ação confirmada: ${result && result.error ? result.error : 'erro desconhecido'}.`,
        steps: [step],
        runId,
        ok: !!(result && result.ok)
      };
    }

    const mentions = Array.isArray(payload.mentions) ? payload.mentions.slice(0, 30) : [];
    const state = this.buildState();
    const skill = selectSkill(message);
    const providerId = payload.providerId && payload.providerId !== 'all' ? String(payload.providerId) : '';
    const providers = this.getProviders ? this.getProviders() : [];
    const selectedProvider = providerId ? providers.find(provider => String(provider.id) === providerId) : null;
    const providerLabel = selectedProvider ? selectedProvider.name : 'Todos os provedores com chave';
    const sys = this.buildSystemPrompt(state, mentions, skill, providerLabel);

    const msgs = [{ role: 'system', content: sys }];
    const history = Array.isArray(payload.history) ? payload.history.slice(-MAX_HISTORY) : [];
    let historyChars = 0;
    const keptHistory = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (!h) continue;
      const role = h.role === 'assistant' ? 'assistant' : 'user';
      const content = String(h.content || '').trim();
      if (!content) continue;
      if (keptHistory.length && historyChars + content.length > MAX_HISTORY_CHARS) break;
      historyChars += content.length;
      keptHistory.unshift({ role, content });
    }
    msgs.push(...keptHistory);
    if (images.length) {
      const content = [];
      if (message) content.push({ type: 'text', text: message });
      for (const im of images) content.push({ type: 'image_url', image_url: { url: im.dataUrl } });
      msgs.push({ role: 'user', content });
    } else {
      msgs.push({ role: 'user', content: message });
    }

    const steps = [];
    const repeated = new Map();
    let correctionUsed = false;
    let skillToolUsed = false;
    let modelAttempt = 0;
    for (let i = 0; i < MAX_STEPS; i++) {
      progress({ phase: 'thinking', step: i + 1, message: skill ? `Usando a habilidade ${skill.id} e escolhendo o proximo passo.` : 'Escolhendo o proximo passo com seguranca.' });
      const text = await this.callModels(msgs, {
        providerId,
        onAttempt: (attempt) => {
          modelAttempt++;
          progress({ phase: 'model', step: i + 1, attempt: modelAttempt, providerName: attempt.providerName, modelId: attempt.modelId, message: `Testando ${attempt.providerName} / ${attempt.modelId}.` });
        }
      });
      let tool = this.parseTool(text);
      if (!tool && skill && skill.requiresTool && !skillToolUsed) {
        if (!correctionUsed) {
          correctionUsed = true;
          msgs.push({ role: 'assistant', content: text });
          msgs.push({ role: 'user', content: `Esta tarefa exige dados atuais. Chame a ferramenta ${skill.defaultTool} em JSON puro antes de responder.` });
          continue;
        }
        tool = { tool: skill.defaultTool, args: {}, plan: `Consultar ${skill.defaultTool} para responder com dados atuais.`, reason: '' };
      }
      if (!tool) return { reply: String(text).trim(), steps, runId, skill: skill ? skill.id : null };

      if (tool.plan) progress({ phase: 'plan', step: i + 1, tool: tool.tool, message: tool.plan });
      const result = await this.execute(tool.tool, tool.args, { message });
      if (skill && result && result.ok && (skill.completionTools || [skill.defaultTool]).includes(tool.tool)) skillToolUsed = true;
      const safeResult = redactSecrets(result, { maxString: 6000 });
      let serialized = '';
      try { serialized = JSON.stringify(safeResult); } catch (_) { serialized = '{"ok":false,"error":"resultado invalido"}'; }
      if (serialized.length > 30000) serialized = `${serialized.slice(0, 30000)}… [resultado truncado]`;
      const info = serialized.slice(0, 300);
      steps.push({ tool: tool.tool, ok: !!(result && result.ok), plan: tool.plan || '', info });
      progress({ phase: 'tool', step: i + 1, tool: tool.tool, ok: !!(result && result.ok), message: tool.plan || `${tool.tool}: ${result && result.ok ? 'concluida' : 'falhou'}` });
      this.log(result && result.ok ? 'info' : 'error', `Agente: ${tool.tool} -> ${result && result.ok ? 'ok' : 'falha'} (${info})`);

      if (result && result.needsConfirmation) {
        return {
          reply: `Posso fazer isso, mas primeiro confirme a ação exata: ${result.confirmation ? result.confirmation.summary : tool.tool}.`,
          steps,
          runId,
          awaitingConfirmation: true,
          confirmation: result.confirmation || null,
          skill: skill ? skill.id : null
        };
      }
      if (result && result.restarting) {
        return {
          reply: result.message || 'Reinicio iniciado. A conexao pode cair por alguns segundos e voltar sozinha.',
          steps,
          runId,
          ok: true,
          restarting: true,
          skill: skill ? skill.id : null
        };
      }

      msgs.push({ role: 'assistant', content: text && text.trim().toLowerCase().startsWith('{') ? text : JSON.stringify({ tool: tool.tool, args: tool.args }) });
      msgs.push({ role: 'user', content: `RESULTADO da ferramenta "${tool.tool}":\n${serialized}` });

      const signature = JSON.stringify({ tool: tool.tool, args: tool.args });
      const count = (repeated.get(signature) || 0) + 1;
      repeated.set(signature, count);
      if (count >= 3) {
        msgs.push({ role: 'user', content: 'Voce repetiu a mesma acao sem progresso. Nao repita; escolha outra ferramenta segura ou explique o bloqueio.' });
      }
      if (count >= 5) {
        return {
          reply: 'Interrompi esta sequencia porque a mesma acao se repetiu varias vezes sem progresso. Nenhuma nova tentativa sera feita automaticamente; me diga como proceder.',
          steps,
          truncated: true,
          runId,
          repeatedTool: tool.tool,
          skill: skill ? skill.id : null
        };
      }
    }

    return {
      reply: 'Executei varias acoes e atingi o limite de passos desta tarefa para evitar um ciclo. Me diga o proximo passo se ainda faltar algo.',
      steps,
      runId,
      truncated: true,
      skill: skill ? skill.id : null
    };
  }
}

module.exports = AppAgent;
