// ============================================
// Link no WhatsApp - App Logic
// ============================================

let appDialogQueue = Promise.resolve();

function showAppDialog(value, options = {}) {
  const message = String(value == null ? '' : value);
  const config = {
    title: 'Confirmação',
    confirmText: 'Confirmar',
    showCancel: true,
    danger: false,
    ...options
  };
  const run = appDialogQueue.then(() => new Promise((resolve) => {
    const overlay = document.getElementById('appDialogModal');
    if (!overlay) {
      resolve(!config.showCancel);
      return;
    }
    const title = document.getElementById('appDialogTitle');
    const messageEl = document.getElementById('appDialogMessage');
    const closeBtn = document.getElementById('appDialogClose');
    const cancelBtn = document.getElementById('appDialogCancel');
    const confirmBtn = document.getElementById('appDialogConfirm');
    const previousFocus = document.activeElement;
    let finished = false;

    const finish = (result) => {
      if (finished) return;
      finished = true;
      overlay.classList.remove('active');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.onclick = null;
      closeBtn.onclick = null;
      cancelBtn.onclick = null;
      confirmBtn.onclick = null;
      document.removeEventListener('keydown', onKey, true);
      if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
      resolve(result);
    };
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      finish(!config.showCancel);
    };

    title.textContent = config.title;
    messageEl.textContent = message;
    cancelBtn.style.display = config.showCancel ? '' : 'none';
    confirmBtn.textContent = config.confirmText;
    confirmBtn.className = `btn ${config.danger ? 'btn-danger' : 'btn-primary'}`;
    closeBtn.onclick = () => finish(!config.showCancel);
    cancelBtn.onclick = () => finish(false);
    confirmBtn.onclick = () => finish(true);
    overlay.onclick = (event) => {
      if (event.target === overlay) finish(!config.showCancel);
    };
    document.addEventListener('keydown', onKey, true);
    overlay.classList.add('active');
    overlay.setAttribute('aria-hidden', 'false');
    setTimeout(() => (config.showCancel ? cancelBtn : confirmBtn).focus(), 0);
  }));
  appDialogQueue = run.catch(() => {});
  return run;
}

function showAppAlert(message) {
  return showAppDialog(message, { title: 'Aviso', confirmText: 'OK', showCancel: false });
}

function confirmAppAction(message, options = {}) {
  return showAppDialog(message, options);
}

function safeParseLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    console.warn('localStorage parse falhou para', key, e.message);
    try { localStorage.removeItem(key); } catch (_) {}
    return fallback;
  }
}
// Load from localStorage or start empty (safe)
let zapsData = safeParseLS('linknozap_zaps', []);
let providersData = safeParseLS('linknozap_providers', []);

let billingOverview = null;
let billingExpandedIds = new Set();
let billingFocusZapId = null;
let pendingBillingPayment = null;
let pendingBillingExtension = null;
let billingSignatureDrawing = false;
let billingSignatureHasInk = false;

// Modo servidor: o app local e o painel; o WhatsApp roda 24h no servidor.
// Nesse modo nao conectamos nada por aqui e as configs sincronizam sozinhas.
let serverManaged = false;

// Training state
let trainingsData = {};
let currentTrainingZapId = null;
let editingTrainingId = null;
let modalPendingImages = [];
let modalDeletedFiles = [];
let modalPendingLinks = [];

// ============================================
// Token & Usage Tracking
// ============================================
function trackUsage(zapId, tokens, messageCount) {
  const zap = zapsData.find(z => String(z.id) === String(zapId));
  if (!zap) return;

  const now = Math.floor(Date.now() / 1000);

  if (!zap.tokenHistory) zap.tokenHistory = [];
  if (!zap.usageHistory) zap.usageHistory = [];
  if (!zap.tokensUsed) zap.tokensUsed = 0;
  if (!zap.messageCount) zap.messageCount = 0;

  zap.tokensUsed += tokens;
  zap.messageCount += messageCount;

  zap.tokenHistory.push({ x: now, y: zap.tokensUsed });
  zap.usageHistory.push({ x: now, y: zap.messageCount });

  // Keep last 50 points
  if (zap.tokenHistory.length > 50) zap.tokenHistory = zap.tokenHistory.slice(-50);
  if (zap.usageHistory.length > 50) zap.usageHistory = zap.usageHistory.slice(-50);

  saveZaps();

  // Refresh panel charts if open
  if (currentPanelZapId && String(currentPanelZapId) === String(zapId)) {
    panelActivityCache.delete(String(zapId));
    renderPanelCharts(zap);
  }
}

// Estimate tokens from text (~4 chars per token)
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

// ============================================
// Log system - eventos persistentes e agrupados por Zap
// ============================================
let zapLogBuffer = ZapLog.createLogBuffer(5000);
let zapLogBufferZapId = null;
let openLogZapId = null;
let zapLogLoadVersion = 0;

const ZAP_LOG_TAGS = {
  'message.incoming': 'RECEBEU',
  'message.outgoing.ai': 'IA RESPONDEU',
  'message.outgoing.owner': 'VOCÊ ENVIOU',
  'message.outgoing.campaign': 'CAMPANHA',
  'message.outgoing': 'ENVIOU',
  'message.send_attempt': 'TENTATIVA',
  'ai.response': 'RESPOSTA IA',
  'config.changed': 'CONFIGURAÇÃO',
  'billing.changed': 'ASSINATURA',
  status: 'STATUS',
  warning: 'AVISO',
  error: 'ERRO',
  success: 'OK',
  event: 'EVENTO'
};

function zapLogTag(category) {
  return ZAP_LOG_TAGS[category] || (category === 'ai.event' ? 'IA' : 'EVENTO');
}

function zapLogCategoryClass(category) {
  return `log-cat-${String(category || 'event').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
}

function zapLogContact(event) {
  const name = String(event.contactName || '').trim();
  const number = String(event.contactNumber || '').trim();
  if (name && number && name !== number) return `${name} · ${number}`;
  return name || number;
}

function zapLogText(group) {
  const contact = zapLogContact(group.event);
  const count = group.count > 1 ? ` ×${group.count}` : '';
  return `${zapLogTag(group.event.category)}${contact ? ` · ${contact}` : ''}: ${group.event.content || group.event.msg}${count}`;
}

function createLogEntry(group) {
  const event = group.event;
  const entry = document.createElement('div');
  entry.className = `log-entry ${zapLogCategoryClass(event.category)}`;
  entry.dataset.groupKey = group.key;

  const time = document.createElement('time');
  time.className = 'log-time';
  time.dateTime = new Date(group.firstTs).toISOString();
  time.textContent = ZapLog.formatGroupTime(group);
  time.title = new Date(group.firstTs).toLocaleString('pt-BR');

  const tag = document.createElement('span');
  tag.className = 'log-tag';
  tag.textContent = zapLogTag(event.category);

  const body = document.createElement('div');
  body.className = 'log-entry-body';
  const heading = document.createElement('div');
  heading.className = 'log-entry-heading';
  const contact = document.createElement('span');
  contact.className = 'log-contact';
  contact.textContent = zapLogContact(event);
  if (contact.textContent) heading.appendChild(contact);
  if (group.count > 1) {
    const count = document.createElement('span');
    count.className = 'log-count';
    count.textContent = `×${group.count}`;
    count.title = `${group.count} eventos idênticos consecutivos`;
    heading.appendChild(count);
  }
  if (heading.childNodes.length) body.appendChild(heading);

  const message = document.createElement('div');
  message.className = 'log-msg';
  message.textContent = event.content || event.msg;
  body.appendChild(message);
  entry.append(time, tag, body);
  return entry;
}

function appendLogEntry(container, group) {
  const entry = createLogEntry(group);
  container.appendChild(entry);
  return entry;
}

function isLogAtBottom(container) {
  return container.scrollHeight - container.scrollTop - container.clientHeight < 80;
}

function scrollLogToBottom(container) {
  container.scrollTop = container.scrollHeight;
}

function renderZapLog(zapId, options = {}) {
  const container = document.getElementById('logContainer');
  if (!container || container.dataset.zapId !== String(zapId)) return;
  const previousScroll = options.preserveScroll ? container.scrollTop : 0;
  const groups = zapLogBuffer.groups(zapId);
  const fragment = document.createDocumentFragment();
  container.replaceChildren();
  if (!groups.length) {
    const empty = document.createElement('p');
    empty.className = 'log-empty';
    empty.textContent = 'Nenhuma atividade ainda. Envie uma mensagem para o número do Zap e veja o log aqui.';
    fragment.appendChild(empty);
  } else {
    for (const group of groups) fragment.appendChild(createLogEntry(group));
  }
  container.appendChild(fragment);
  if (options.scrollBottom || !options.preserveScroll) scrollLogToBottom(container);
  else container.scrollTop = previousScroll;
}

function addLog(zapId, type, msg, details) {
  if (!zapId || openLogZapId !== String(zapId)) return;
  const event = ZapLog.normalizeEvent({ ...(details || {}), zapId, type, msg });
  if (!event.zapId) return;
  const previousGroups = zapLogBuffer.groups(event.zapId);
  const previousLast = previousGroups[previousGroups.length - 1];
  if (!zapLogBuffer.merge([event])) return;

  const container = document.getElementById('logContainer');
  const modal = document.getElementById('logModal');
  if (!container || !modal || !modal.classList.contains('active') || openLogZapId !== event.zapId) return;
  const stickToBottom = isLogAtBottom(container);
  const groups = zapLogBuffer.groups(event.zapId);
  const last = groups[groups.length - 1];
  const arrivesAfterLast = !previousLast || event.ts > previousLast.lastTs
    || (event.ts === previousLast.lastTs && event.seq > (previousLast.event.seq || 0));
  const lastEntry = container.querySelector('.log-entry:last-child');
  if (!arrivesAfterLast || !lastEntry) {
    renderZapLog(event.zapId, { preserveScroll: !stickToBottom, scrollBottom: stickToBottom });
    return;
  }
  container.querySelector('.log-empty, .log-loading, .log-load-error')?.remove();
  if (lastEntry.dataset.groupKey === last.key) lastEntry.replaceWith(createLogEntry(last));
  else container.appendChild(createLogEntry(last));
  if (stickToBottom) scrollLogToBottom(container);
}

// Chaves de IA removidas do renderer. Toda chamada de IA passa pelo processo
// principal; chaves vêm de providers.json (gerenciado pelo main) e safeStorage.
const BOOTSTRAP_KEYS = {};

// Pre-configured OpenRouter provider
const OPENROUTER_PRECONFIGURED = {
  id: 'openrouter-preconfig',
  name: 'OpenRouter',
  apiKey: BOOTSTRAP_KEYS.openrouter || '',
  models: [
    { id: 'openrouter/free', name: 'OpenRouter Free Models Router (Roteador automático)', free: true },
    { id: 'qwen/qwen3.8-27b:free', name: 'Qwen3.8 27B', free: true },
    { id: 'z-ai/glm-5.2:free', name: 'GLM 5.2', free: true },
    { id: 'google/gemma-4-31b-it:free', name: 'Gemma 4 31B IT', free: true },
    { id: 'google/gemma-4-26b-a4b-it:free', name: 'Gemma 4 26B A4B IT', free: true },
    { id: 'thinkingmachines/inkling:free', name: 'Thinking Machines Inkling', free: true },
    { id: 'thinkingmachines/inkling-small:free', name: 'Thinking Machines Inkling Small', free: true },
    { id: 'inclusionai/ling-3.0-flash-vl:free', name: 'Ling 3.0 Flash VL', free: true },
    { id: 'inclusionai/ling-3.0-flash-fin:free', name: 'Ling 3.0 Flash Fin', free: true },
    { id: 'inclusionai/ling-3.0-flash-sante:free', name: 'Ling 3.0 Flash Sade', free: true },
    { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'NVIDIA Nemotron 3 Ultra 550B', free: true },
    { id: 'nvidia/nemotron-3-super-120b-a12b:free', name: 'NVIDIA Nemotron 3 Super 120B', free: true },
    { id: 'nvidia/nemotron-3.5-lightning:free', name: 'NVIDIA Nemotron 3.5 Lightning', free: true },
    { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', name: 'NVIDIA Nemotron 3 Nano Omni 30B', free: true },
    { id: 'nvidia/nemotron-3.5-content-safety:free', name: 'NVIDIA Nemotron 3.5 Content Safety', free: true },
    { id: 'poolside/laguna-s-2.1:free', name: 'Poolside Laguna S 2.1', free: true },
    { id: 'poolside/laguna-xs-2.1:free', name: 'Poolside Laguna XS 2.1', free: true },
    { id: 'dots-studio/dots-3-note-preview:free', name: 'Dots3 Note Preview', free: true },
    { id: 'nex-agi/nex-n2.5-pro:free', name: 'Nex N2.5 Pro', free: true },
    { id: 'nex-agi/nex-n2.5-mini:free', name: 'Nex N2.5 Mini', free: true },
    { id: 'cohere/north-mini-code:free', name: 'Cohere North Mini Code', free: true },
    { id: 'liquid/lfm-2.5-2.6b:free', name: 'Liquid LFM 2.5 2.6B', free: true }
  ],
  createdAt: new Date().toISOString(),
  preconfigured: true
};

// Add pre-configured provider if not exists
if (!providersData.find(p => p.id === 'openrouter-preconfig')) {
  providersData.unshift(OPENROUTER_PRECONFIGURED);
  cacheProvidersLocal();
}

// Pre-configured Google AI Studio provider
const GOOGLEAI_PRECONFIGURED = {
  id: 'googleai-preconfig',
  name: 'Google AI Studio',
  apiKey: BOOTSTRAP_KEYS.googleai || '',
  models: [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', free: true, limits: '10 RPM | 250k TPM | 250 RPD' },
    { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash', free: true, limits: '10 RPM | 250k TPM | 250 RPD' },
    { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', free: true, limits: '15 RPM | 250k TPM | 1.000 RPD' },
    { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite', free: true, limits: '15 RPM | 250k TPM | 1.000 RPD' }
  ],
  createdAt: new Date().toISOString(),
  preconfigured: true
};

const existingGoogle = providersData.find(p => p.id === 'googleai-preconfig');
if (!existingGoogle) {
  providersData.unshift(GOOGLEAI_PRECONFIGURED);
  cacheProvidersLocal();
} else {
  // Remove modelos que contas novas do AI Studio nao aceitam mais (2.5/2.0/1.5
  // retornam 404 "no longer available to new users") antes de garantir os
  // oficiais - sem isso eles ficam no painel e toda requisicao cai neles.
  existingGoogle.models = (existingGoogle.models || [])
    .filter(em => em && em.id && !/^gemini-(2\.5|2\.0|1\.5)/.test(em.id));
  // Garante que o provedor existente receba os modelos oficiais
  GOOGLEAI_PRECONFIGURED.models.forEach(m => {
    if (!existingGoogle.models.some(em => em && em.id === m.id)) {
      existingGoogle.models.push(m);
    }
  });
  cacheProvidersLocal();
}

// Se o preconfig existe mas sem chave, preenche a partir do ambiente
function fillEmptyBootstrapKey(providerId, envKey) {
  if (!envKey) return;
  const p = providersData.find(pp => pp.id === providerId);
  if (p && !p.apiKey) {
    p.apiKey = envKey;
    cacheProvidersLocal();
  }
}
fillEmptyBootstrapKey('openrouter-preconfig', BOOTSTRAP_KEYS.openrouter);
fillEmptyBootstrapKey('googleai-preconfig', BOOTSTRAP_KEYS.googleai);
cacheProvidersLocal();

// DOM Elements
const menuItems = document.querySelectorAll('.menu-item');
const pages = document.querySelectorAll('.page');
const zapsList = document.getElementById('zapsList');
const searchInput = document.getElementById('searchInput');
const searchClearBtn = document.getElementById('searchClear');
const searchDropdown = document.getElementById('searchDropdown');
let globalSearchQuery = '';
let searchDdItems = [];
let searchDdIndex = -1;
let lastRenderedConversations = null;
let lastRenderedConversationsZapId = null;
const UI_LIST_BATCH_SIZE = 80;
const TIME_FORMATTER = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const BILLING_DATETIME_FORMATTER = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const contactConversationsPending = new Map();
const contactListRenderTokens = new WeakMap();
const uiYieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
const uiYieldQueue = [];
if (uiYieldChannel) {
  uiYieldChannel.port1.onmessage = () => {
    const callbacks = uiYieldQueue.splice(0);
    for (const resolve of callbacks) resolve();
  };
}
let panelContactsRenderId = 0;
let conversationsRenderId = 0;
let zapContactsModalRenderId = 0;
let conversationSearchFrame = 0;
let panelResizeFrame = 0;

function yieldToUI() {
  if (!uiYieldChannel) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    uiYieldQueue.push(resolve);
    uiYieldChannel.port2.postMessage(null);
  });
}

function fetchZapConversations(zapId) {
  const id = String(zapId);
  if (contactConversationsPending.has(id)) return contactConversationsPending.get(id);
  const request = Promise.resolve().then(() => {
    if (!window.electronAPI || typeof window.electronAPI.whatsappConversations !== 'function') {
      throw new Error('API de conversas indisponível');
    }
    return window.electronAPI.whatsappConversations(id);
  });
  contactConversationsPending.set(id, request);
  request.then(
    () => contactConversationsPending.delete(id),
    () => contactConversationsPending.delete(id)
  );
  return request;
}
const addZapBtn = document.getElementById('addZapBtn');
const addZapModal = document.getElementById('addZapModal');
const closeModalBtn = document.getElementById('closeModal');
const cancelAdd = document.getElementById('cancelAdd');
const confirmAdd = document.getElementById('confirmAdd');

// Window Controls
const minimizeBtn = document.getElementById('minimizeBtn');
const maximizeBtn = document.getElementById('maximizeBtn');
const closeBtn = document.getElementById('closeBtn');

// ============================================
// Real Status System
// ============================================
function getZapStatusInfo(zap) {
  if (zap.enabled === false) {
    return { label: 'Desativado', className: 'disabled', online: false };
  }
  const rs = zap.runtimeStatus || 'disconnected';
  const map = {
    ready: { label: 'Funcionando', className: 'online', online: true },
    connecting: { label: 'Conectando...', className: 'connecting', online: false },
    waiting_qr: { label: 'Aguardando código', className: 'connecting', online: false },
    waiting_pairing: { label: 'Aguardando pareamento', className: 'connecting', online: false },
    pairing_accepted: { label: 'Sincronizando...', className: 'connecting', online: false },
    authenticated: { label: 'Autenticado', className: 'connecting', online: false },
    auth_failure: { label: 'Erro de autenticação', className: 'error', online: false },
    disconnected: { label: 'Desconectado', className: 'offline', online: false }
  };
  return map[rs] || map.disconnected;
}

function applyRuntimeStatus(zap, runtimeStatus) {
  zap.runtimeStatus = runtimeStatus;
  const info = getZapStatusInfo(zap);
  zap.status = info.label;
  zap.statusClass = info.className;
  return info;
}

// Indicador de status do painel: verde (ok), amarelo (falhas recentes) e
// vermelho (desligado/desconectado ou erro - neste caso com X no circulo).
const RECENT_ERROR_MS = 10 * 60 * 1000;

function computePanelIndicator(zap, info) {
  info = info || getZapStatusInfo(zap);
  const lastErr = Number(zap.lastErrorAt || 0);
  const recentError = lastErr && (Date.now() - lastErr) < RECENT_ERROR_MS;

  if (info.online) {
    return recentError
      ? { cls: 'warn', title: 'Funcionando, mas com falhas recentes' }
      : { cls: 'ok', title: 'Servidor funcionando e IA respondendo' };
  }
  if (info.className === 'error') {
    return { cls: 'bad error', title: 'Erro: ' + info.label };
  }
  return { cls: 'bad', title: info.label || 'Desconectado' };
}

async function refreshAllZapStatuses(force = false) {
  if (!window.electronAPI || !zapsData.length) return;
  // Janela minimizada/oculta: nao gasta IPC/render/CPU com polling.
  if (document.hidden && !force) return;

  let serverZaps = null;
  if (serverManaged && window.electronAPI.serverStatus) {
    try {
      const bs = await window.electronAPI.serverStatus();
      if (bs && Array.isArray(bs.zaps)) serverZaps = bs.zaps;
    } catch (_) {}
  }

  let changed = false;
  for (const zap of zapsData) {
    try {
      let next;
      if (serverZaps) {
        const sz = serverZaps.find(s => String(s.id) === String(zap.id));
        next = sz ? (sz.status || 'disconnected') : 'disconnected';
        zap.lastErrorAt = sz && sz.lastErrorAt ? Number(sz.lastErrorAt) : null;
      } else {
        const st = await window.electronAPI.whatsappStatus(String(zap.id));
        next = (st && st.status) || 'disconnected';
      }
      const prev = zap.runtimeStatus;
      if (prev !== next) {
        applyRuntimeStatus(zap, next);
        addLog(zap.id, next === 'ready' ? 'success' : (next === 'disconnected' ? 'warning' : 'info'), `Status alterado: ${prev || 'desconhecido'} -> ${next} (poll)`);
        changed = true;
      }
    } catch (e) {
      if (zap.runtimeStatus !== 'disconnected') {
        const prevDisc = zap.runtimeStatus;
        applyRuntimeStatus(zap, 'disconnected');
        addLog(zap.id, 'warning', `Status alterado: ${prevDisc || 'desconhecido'} -> disconnected (erro poll)`);
        changed = true;
      }
    }
  }

  if (changed) {
    saveZaps();
    renderZaps(zapsData);
    if (currentPanelZapId != null) {
      refreshPanelStatusUI(currentPanelZapId);
    }
  }

  if (autoMsgInitialized) {
    renderAutoMsgAccounts();
    updateAutoMsgConnectBtn();
  }
}

function refreshPanelStatusUI(zapId) {
  const zap = zapsData.find(z => String(z.id) === String(zapId));
  if (!zap) return;

  const statusEl = document.getElementById('zapPanelStatus');
  const info = getZapStatusInfo(zap);
  if (statusEl) {
    const ind = computePanelIndicator(zap, info);
    statusEl.className = 'panel-status-dot ' + ind.cls;
    statusEl.title = ind.title;
  }

  const connectBtn = document.getElementById('zapPanelConnect');
  if (serverManaged) {
    connectBtn.disabled = false;
    if (info.online) {
      connectBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><polyline points="20 6 9 17 4 12"/></svg> Conectado`;
      connectBtn.className = 'zap-panel-connect-btn connected';
      // Abre a tela sem pedir um codigo novo: o zap ja esta funcionando.
      connectBtn.onclick = () => { openConnectModal(zap.id, zap.name, zap.phone, { skipPair: true }); };
    } else {
      connectBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M5 12h14"/><path d="M12 5v14"/></svg> Conectar`;
      connectBtn.className = 'zap-panel-connect-btn';
      connectBtn.onclick = () => { openConnectModal(zap.id, zap.name, zap.phone); };
    }
    return;
  }
  if (info.online) {
    connectBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Desconectar`;
    connectBtn.className = 'zap-panel-connect-btn disconnect';
    connectBtn.onclick = () => { disconnectZap(zap.id); };
  } else {
    connectBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg> Conectar`;
    connectBtn.className = 'zap-panel-connect-btn';
    connectBtn.onclick = () => { openConnectModal(zap.id, zap.name, zap.phone); };
  }
}

// ============================================
// Save / Load
// ============================================
function showConfigError(message) {
  try {
    let el = document.getElementById('configErrorToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'configErrorToast';
      el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:99999;' +
        'background:#7f1d1d;color:#fff;padding:14px 20px;border-radius:10px;font-size:14px;' +
        'max-width:560px;box-shadow:0 8px 24px rgba(0,0,0,.4);line-height:1.4;';
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.display = 'block';
    clearTimeout(showConfigError._t);
    showConfigError._t = setTimeout(() => { el.style.display = 'none'; }, 12000);
  } catch (_) {}
  console.error('[CONFIG]', message);
}

let saveZapsInFlight = null;
let saveZapsQueued = false;

// Salva os Zaps e AVISA quando falha. Antes a falha era silenciosa: a pessoa
// achava que tinha salvo e o arquivo continuava o antigo.
async function saveZaps(opts) {
  try { localStorage.setItem('linknozap_zaps', JSON.stringify(zapsData)); } catch (_) {}
  if (!window.electronAPI || !window.electronAPI.saveZaps) return true;
  // Lista vazia so pode ir para o disco quando a exclusao foi confirmada pelo
  // usuario (allowEmpty). Boot/poll com cache velho nao pode "limpar" o arquivo.
  if (!zapsData.length && !(opts && opts.allowEmpty)) return true;
  if (saveZapsInFlight) {
    // Ja existe uma gravacao em andamento: agenda outra com o estado mais novo.
    saveZapsQueued = true;
    return saveZapsInFlight;
  }
  const run = (async () => {
    try {
      const res = await window.electronAPI.saveZaps(zapsData, opts);
      if (res === false) {
        showConfigError('Não foi possível salvar os Zaps. O zaps.json NÃO foi alterado. ' +
          'Verifique o espaço em disco e o antivírus e tente novamente.');
        return false;
      }
      return true;
    } catch (e) {
      showConfigError('Falha ao salvar os Zaps: ' + (e && e.message ? e.message : e) +
        '. O arquivo anterior foi preservado.');
      return false;
    } finally {
      saveZapsInFlight = null;
      if (saveZapsQueued) { saveZapsQueued = false; saveZaps(); }
    }
  })();
  saveZapsInFlight = run;
  return run;
}

async function saveProviders() {
  cacheProvidersLocal();
  if (!window.electronAPI || !window.electronAPI.saveProviders) return true;
  try {
    const res = await window.electronAPI.saveProviders(providersData);
    if (res === false) {
      showConfigError('Não foi possível salvar os provedores. O providers.json NÃO foi alterado.');
      return false;
    }
    return true;
  } catch (e) {
    showConfigError('Falha ao salvar os provedores: ' + (e && e.message ? e.message : e));
    return false;
  }
}

// ============================================
// Initialize
// ============================================
function init() {
  // Migrate old zaps: ensure enabled field exists, don't trust stale status
  zapsData.forEach(zap => {
    if (zap.enabled !== true) zap.enabled = true;
    // Stale "Online" from disk is a lie after app restart - will be refreshed
    if (zap.status === 'Online' && !zap.runtimeStatus) {
      zap.runtimeStatus = 'disconnected';
      applyRuntimeStatus(zap, 'disconnected');
    } else if (zap.runtimeStatus) {
      applyRuntimeStatus(zap, zap.runtimeStatus);
    } else {
      applyRuntimeStatus(zap, 'disconnected');
    }
  });

  renderZaps(zapsData);

  // Detecta se este app e o painel do servidor 24h
  if (window.electronAPI && window.electronAPI.serverInfo) {
    window.electronAPI.serverInfo().then((info) => {
      const wasServerManaged = serverManaged;
      serverManaged = !!(info && info.enabled);
      // So redesenha se o modo mudou: evita um render extra no boot.
      if (serverManaged !== wasServerManaged) renderZaps(zapsData);
      if (serverManaged && currentPanelZapId != null) refreshPanelStatusUI(currentPanelZapId);
    }).catch(() => {});
  }

  setupEventListeners();
  initBillingPage();
  setupCustomSelects();
  initProviders();
  initProviderConfig();

  // O config real fica no processo principal (zaps.json). Carrega dele antes de
  // qualquer escrita; so usa o cache do localStorage se ainda nao houver config.
  if (window.electronAPI) {
    Promise.resolve(window.electronAPI.loadZaps()).then((list) => {
      if (Array.isArray(list)) {
        // O arquivo de config existe e manda, mesmo quando esta vazio (zap removido).
        zapsData = list;
        zapsData.forEach((zap) => {
          if (zap.enabled !== true) zap.enabled = true;
          try { applyRuntimeStatus(zap, zap.runtimeStatus || 'disconnected'); } catch (_) {}
        });
        try { localStorage.setItem('linknozap_zaps', JSON.stringify(zapsData)); } catch (_) {}
        renderZaps(zapsData);
        updateZapSelector();
      } else if (zapsData.length) {
        // Primeira execucao (sem arquivo): migra o cache antigo uma unica vez.
        saveZaps();
      }
    }).catch((err) => {
      // NUNCA sobrescreve o arquivo quando a leitura falha: pode ser corrupcao.
      // O cache local continua na tela e o zaps.json fica intacto para recuperar.
      showConfigError('Não foi possível ler o zaps.json: ' +
        (err && err.message ? err.message : err) +
        '. Seus Zaps foram preservados e o arquivo NÃO será sobrescrito.');
    });
    // O arquivo providers.json do processo principal e a fonte da verdade
    // (contem as chaves). Nunca sobrescrever com o cache do localStorage no
    // boot - isso apagava chaves boas quando o cache estava velho.
    Promise.resolve(window.electronAPI.loadProviders()).then((list) => {
      if (Array.isArray(list) && list.length) {
        providersData = list;
        for (const p of [OPENROUTER_PRECONFIGURED, GOOGLEAI_PRECONFIGURED]) {
          if (!providersData.some(x => x && x.id === p.id)) providersData.unshift(p);
        }
        cacheProvidersLocal();
        try { renderProvidersList(); } catch (_) {}
        normalizeAgentProviderSelection();
        renderAgentProviderOptions();
      }
    }).catch(() => {});

    window.electronAPI.loadTrainings().then(data => {
      trainingsData = data || {};
      renderTrainingZapsList();
      if (currentTrainingZapId != null) renderTrainingsList();
    }).catch(() => {
      trainingsData = {};
    });

    // Query real connection status for all zaps
    setTimeout(() => {
      refreshAllZapStatuses();
      // Poll every 10s (reduced from 5s to lower IPC/disk load), only for enabled zaps
      setInterval(refreshAllZapStatuses, 10000);
      // Ao voltar a janela, atualiza na hora (o polling fica pausado enquanto oculta)
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshAllZapStatuses(true);
      });
    }, 800);
  }
}

// ============================================
// Render Zaps
// ============================================
function renderZaps(zaps) {
  const list = globalSearchQuery
    ? zaps.filter(zap => zapMatchesSearch(zap, globalSearchQuery))
    : zaps;

  zapsList.innerHTML = '';

  if (list.length === 0) {
    const msg = globalSearchQuery
      ? 'Nenhum Zap encontrado para a busca.'
      : 'Nenhum Zap adicionado ainda.';
    zapsList.innerHTML = `<p style="color: #999; font-size: 14px; text-align: center; padding: 40px 0;">${msg}</p>`;
    return;
  }

  list.forEach(zap => {
    const card = createZapCard(zap);
    zapsList.appendChild(card);
  });
}

// ============================================
// Create Zap Card - Minimal
// ============================================
function createZapCard(zap) {
  const card = document.createElement('div');
  card.className = 'zap-card';
  card.dataset.id = zap.id;

  card.innerHTML = `
    <div class="zap-card-icon">
      <svg viewBox="0 0 24 24" fill="#000000">
        <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
      </svg>
    </div>
    <div class="zap-card-info">
      <div class="zap-card-name-row">
        <span class="zap-card-name">${escapeHtml(zap.name)}</span>
      </div>
      <div class="zap-card-phone">${escapeHtml(zap.phone)}</div>
    </div>
    <button class="zap-card-arrow open-panel" data-id="${escapeHtml(zap.id)}" title="Abrir painel">
      &rsaquo;
    </button>
  `;

  if (zap.icon && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(String(zap.icon))) {
    const iconEl = card.querySelector('.zap-card-icon');
    if (iconEl) {
      const image = document.createElement('img');
      image.src = String(zap.icon);
      image.alt = '';
      image.style.width = '36px';
      image.style.height = '36px';
      image.style.objectFit = 'cover';
      image.style.borderRadius = '50%';
      iconEl.replaceChildren(image);
    }
  }

  const arrowBtn = card.querySelector('.open-panel');
  if (arrowBtn) {
    arrowBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openZapPanel(zap.id);
    });
  }

  card.addEventListener('click', () => openZapPanel(zap.id));

  return card;
}

// ============================================
// Delete Zap
// ============================================
function deleteZap(id) {
  openDeleteZapModal(id);
}

// ============================================
// Disconnect Zap
// ============================================
async function disconnectZap(id) {
  if (!(await confirmAppAction('Tem certeza de que deseja desconectar este Zap?', { danger: true }))) return;
  
  if (window.electronAPI) {
    try {
      await window.electronAPI.whatsappDisconnect(id.toString());
    } catch (error) {
      console.error('Erro ao desconectar:', error);
    }
  }

  const zap = zapsData.find(z => z.id == id);
  if (zap) {
    applyRuntimeStatus(zap, 'disconnected');
    saveZaps();
    renderZaps(zapsData);
    if (currentPanelZapId != null && String(currentPanelZapId) === String(id)) {
      refreshPanelStatusUI(id);
    }
  }
}

// ============================================
// Toggle Auto Reply
// ============================================
function toggleAutoReply(id, enabled) {
  const zap = zapsData.find(z => z.id == id);
  if (zap) {
    zap.autoReply = enabled;
    saveZaps();
  }
}

// ============================================
// Event Listeners
// ============================================
function setupEventListeners() {
  // Redraw activity chart on resize (panel open)
  window.addEventListener('resize', () => {
    if (currentPanelZapId == null) return;
    if (panelResizeFrame) cancelAnimationFrame(panelResizeFrame);
    panelResizeFrame = requestAnimationFrame(() => {
      panelResizeFrame = 0;
      if (currentPanelZapId == null) return;
      const zap = zapsData.find(z => String(z.id) === String(currentPanelZapId));
      if (zap) renderPanelCharts(zap);
    });
  });

  // Custom window drag - sends DELTA (fixed bug where absolute screenX was sent)
  const topBar = document.querySelector('.top-bar');
  if (topBar && window.electronAPI) {
    let rendererDragging = false;
    let lastX = 0, lastY = 0;
    topBar.addEventListener('mousedown', (e) => {
      if (e.target.closest('.window-controls') || e.target.closest('.menu-item') || e.target.closest('input') || e.target.closest('button')) return;
      rendererDragging = true;
      lastX = e.screenX; lastY = e.screenY;
      window.electronAPI.startDrag();
    });
    document.addEventListener('mousemove', (e) => {
      if (!rendererDragging || !(e.buttons & 1)) { rendererDragging = false; return; }
      const dx = e.screenX - lastX;
      const dy = e.screenY - lastY;
      lastX = e.screenX; lastY = e.screenY;
      window.electronAPI.dragMove(dx, dy);
    });
    document.addEventListener('mouseup', () => {
      if (!rendererDragging) return;
      rendererDragging = false;
      window.electronAPI.stopDrag();
    });
    window.addEventListener('blur', () => {
      if (!rendererDragging) return;
      rendererDragging = false;
      window.electronAPI.stopDrag();
    });
  }

  menuItems.forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const page = item.dataset.page;
      navigateTo(page);
    });
  });

  searchInput.addEventListener('input', () => {
    updateSearchClearBtn();
    const value = searchInput.value.trim();

    // Na tela de Conversas a barra superior filtra os contatos em tempo real
    if (getActivePageId() === 'conversas') {
      globalSearchQuery = value.toLowerCase();
      hideSearchDropdown();
      if (lastRenderedConversations != null) {
        if (conversationSearchFrame) cancelAnimationFrame(conversationSearchFrame);
        conversationSearchFrame = requestAnimationFrame(() => {
          conversationSearchFrame = 0;
          if (getActivePageId() === 'conversas' && lastRenderedConversations != null) {
            renderConversations(lastRenderedConversations, lastRenderedConversationsZapId);
          }
        });
      }
      return;
    }

    if (!value) {
      hideSearchDropdown();
      if (globalSearchQuery) clearGlobalSearch(false);
      return;
    }
    showSearchDropdown();
    renderSearchDropdown(value);
  });

  searchInput.addEventListener('focus', () => {
    updateSearchClearBtn();
    if (getActivePageId() === 'conversas') {
      hideSearchDropdown();
      return;
    }
    showSearchDropdown();
    renderSearchDropdown(searchInput.value.trim());
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const picked = (searchDdIndex >= 0 && searchDdItems[searchDdIndex])
        ? searchDdItems[searchDdIndex]
        : searchInput.value;
      applyGlobalSearch(picked);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSearchHighlight(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSearchHighlight(-1);
    } else if (e.key === 'Escape') {
      if (searchInput.value || globalSearchQuery) clearGlobalSearch(true);
      hideSearchDropdown();
    }
  });

  if (searchClearBtn) searchClearBtn.addEventListener('click', () => clearGlobalSearch(true));

  document.addEventListener('click', (e) => {
    if (!searchDropdown) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('.search-bar')) return;
    hideSearchDropdown();
  });

  addZapBtn.addEventListener('click', openModal);
  closeModalBtn.addEventListener('click', closeModalHandler);
  cancelAdd.addEventListener('click', closeModalHandler);
  confirmAdd.addEventListener('click', addNewZap);

  addZapModal.addEventListener('click', (e) => {
    if (e.target === addZapModal) {
      closeModalHandler();
    }
  });

  // Log modal
  document.getElementById('closeLogModal').addEventListener('click', closeLogModal);
  document.getElementById('logModal').addEventListener('click', (e) => {
    if (e.target.id === 'logModal') closeLogModal();
  });

  // Zap Panel - back button
  document.getElementById('backToList').addEventListener('click', closeZapPanel);

  // Zap Contacts Modal
  const zapContactsModal = document.getElementById('zapContactsModal');
  const closeZapContactsBtn = document.getElementById('closeZapContactsModal');
  if (closeZapContactsBtn) {
    closeZapContactsBtn.addEventListener('click', () => {
      zapContactsModal.classList.remove('active');
    });
  }
  if (zapContactsModal) {
    zapContactsModal.addEventListener('click', (e) => {
      if (e.target === zapContactsModal) {
        zapContactsModal.classList.remove('active');
      }
    });
  }

  document.getElementById('copyLogBtn').addEventListener('click', () => {
    const zapId = openLogZapId || document.getElementById('logContainer').dataset.zapId;
    const groups = zapId ? zapLogBuffer.groups(zapId) : [];
    if (groups.length === 0) {
      showAppAlert('Nenhum log para copiar.');
      return;
    }
    const text = groups.map(group => `[${ZapLog.formatGroupTime(group)}] ${zapLogText(group)}`).join('\n');
    navigator.clipboard.writeText(text).then(() => {
      const btn = document.getElementById('copyLogBtn');
      const original = btn.textContent;
      btn.textContent = 'Copiado!';
      setTimeout(() => { btn.textContent = original; }, 2000);
    }).catch(() => showAppAlert('Não foi possível copiar o log.'));
  });

  if (window.electronAPI) {
    minimizeBtn.addEventListener('click', () => window.electronAPI.minimize());
    maximizeBtn.addEventListener('click', () => window.electronAPI.maximize());
    closeBtn.addEventListener('click', () => window.electronAPI.close());
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && addZapModal.classList.contains('active')) {
      closeModalHandler();
    } else if (e.key === 'Escape' && document.getElementById('billingPaymentModal').classList.contains('active')) {
      closeBillingPaymentModal();
    } else if (e.key === 'Escape' && document.getElementById('billingExtensionModal').classList.contains('active')) {
      closeBillingExtensionModal();
    }
  });
}

// ============================================
// Navigation
// ============================================
function navigateTo(page) {
  closeAllCselects();
  menuItems.forEach(item => {
    item.classList.remove('active');
    if (item.dataset.page === page) {
      item.classList.add('active');
    }
  });

  pages.forEach(p => {
    p.classList.remove('active');
  });

  const targetPage = document.getElementById(`page-${page}`);
  if (targetPage) {
    targetPage.classList.add('active');
  }

  // Cada pagina tem sua propria busca: trocar de pagina limpa o filtro
  resetSearchForPage(page);

  if (page === 'treinamento') {
    closeTrainingEditor();
  }

  if (page === 'mensagem-automatica') {
    onAutoMsgPageOpen();
  }

  if (page === 'assinaturas') {
    loadBillingOverview();
  }

  // Abrir o painel do servidor marca os erros como vistos (badge sem pulso)
  if (page === 'gerenciar-servidor') {
    serverErrorBadgeSeen = countServerTerminalErrors();
    updateServerErrorBadge();
  }

  // Close zap panel when leaving "adicionar-whatsapp" page
  if (page !== 'adicionar-whatsapp' && currentPanelZapId != null) {
    closeZapPanel();
  }

  // Volta para a lista de provedores ao sair da pagina (mantem edies pendentes)
  if (page !== 'provedores' && currentEditingProvider != null && !provDirty) {
    closeProviderConfig();
  }

  // (Re)monta a lista da pagina ativa ja sem filtro de busca
  refreshPageList();
}

// ============================================
// Busca universal (topo)
// ============================================
const SEARCH_PLACEHOLDERS = {
  'dashboard': 'Buscar no painel...',
  'adicionar-whatsapp': 'Buscar Zaps, números...',
  'gerenciar-servidor': 'Buscar no terminal...',
  'contatos': 'Buscar contatos, números...',
  'assinaturas': 'Buscar assinaturas, faturas...',
  'conversas': 'Buscar conversas...',
  'treinamento': 'Buscar Zaps e treinamentos...',
  'provedores': 'Buscar provedores...',
  'relatorios': 'Buscar relatórios...',
  'configuracoes': 'Buscar configurações...',
  'mensagem-automatica': 'Buscar na conversa...',
  'ajuda': 'Buscar na ajuda...'
};

function getActivePageId() {
  const active = document.querySelector('.menu-item.active');
  return active ? active.dataset.page : null;
}

function searchMatches(value, query) {
  return String(value == null ? '' : value).toLowerCase().includes(query);
}

function zapMatchesSearch(zap, query) {
  if (searchMatches(zap.name, query)) return true;
  if (searchMatches(zap.phone, query)) return true;
  if (searchMatches(zap.status, query)) return true;
  if (searchMatches(zap.personality, query)) return true;
  return (zap.providers || []).some(id => {
    const p = providersData.find(pp => pp.id === id);
    return searchMatches(p ? p.name : id, query);
  });
}

function getSearchItemsForPage() {
  const page = getActivePageId();
  const items = [];
  const push = (v) => {
    const s = (v == null ? '' : String(v)).trim();
    if (s) items.push(s);
  };

  if (page === 'adicionar-whatsapp') {
    zapsData.forEach(z => { push(z.name); push(z.phone); });
  } else if (page === 'contatos') {
    zapsData.forEach(z => { push(z.name); push(z.phone); });
    document.querySelectorAll('#contactsZapsList .contact-row-name, #contactsZapsList .contact-row-number')
      .forEach(el => push(el.textContent));
  } else if (page === 'treinamento') {
    zapsData.forEach(z => { push(z.name); push(z.phone); });
    Object.keys(trainingsData || {}).forEach(key => {
      (trainingsData[key] || []).forEach(t => push(t.title));
    });
  } else if (page === 'provedores') {
    providersData.forEach(p => push(p.name));
  } else if (page === 'conversas') {
    zapsData.forEach(z => push(z.name));
    document.querySelectorAll('#conversationsList .conversation-name').forEach(el => push(el.textContent));
  } else if (page === 'mensagem-automatica') {
    const st = getAutoMsgStateSafe();
    const chat = (st.chats || {})[autoMsgViewZap] || [];
    chat.forEach(c => push(c.content));
    (st.queue || []).forEach(q => push(q.phone));
  }

  return items;
}

function buildSearchSuggestions(value) {
  const query = value.toLowerCase();
  const unique = [];
  const seen = new Set();

  getSearchItemsForPage().forEach(item => {
    const key = item.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    unique.push(item);
  });

  const startsWith = unique.filter(s => s.toLowerCase().startsWith(query)).slice(0, 3);
  const contains = unique.filter(s => !s.toLowerCase().startsWith(query) && s.toLowerCase().includes(query)).slice(0, 2);

  return startsWith.concat(contains);
}

function getRecentSearches() {
  const list = safeParseLS('linknozap_recent_searches', []);
  return Array.isArray(list) ? list : [];
}

function pushRecentSearch(value) {
  if (!value) return;
  const lower = value.toLowerCase();
  const list = getRecentSearches().filter(x => String(x).toLowerCase() !== lower);
  list.unshift(value);
  localStorage.setItem('linknozap_recent_searches', JSON.stringify(list.slice(0, 8)));
}

function updateSearchClearBtn() {
  if (searchClearBtn) searchClearBtn.style.display = searchInput && searchInput.value ? 'flex' : 'none';
}

function showSearchDropdown() {
  if (searchDropdown) searchDropdown.style.display = 'block';
}

function hideSearchDropdown() {
  if (searchDropdown) searchDropdown.style.display = 'none';
  searchDdItems = [];
  searchDdIndex = -1;
}

function renderSearchDropdown(value) {
  if (!searchDropdown) return;

  const recentBlock = document.getElementById('searchRecentBlock');
  const recentList = document.getElementById('searchRecentList');
  const suggestBlock = document.getElementById('searchSuggestBlock');
  const suggestList = document.getElementById('searchSuggestList');
  const empty = document.getElementById('searchDdEmpty');

  const query = (value || '').toLowerCase();
  const recents = getRecentSearches()
    .filter(r => !query || String(r).toLowerCase().includes(query))
    .slice(0, 5);
  const suggestions = query ? buildSearchSuggestions(query) : [];

  if (recents.length) {
    recentBlock.style.display = '';
    recentList.innerHTML = recents.map(r => `
      <div class="search-dd-item" data-value="${escapeHtml(r)}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9"/>
          <polyline points="12 7 12 12 15 14"/>
        </svg>
        <span>${escapeHtml(r)}</span>
      </div>
    `).join('');
  } else {
    recentBlock.style.display = 'none';
  }

  if (suggestions.length) {
    suggestBlock.style.display = '';
    suggestList.innerHTML = suggestions.map(s => `
      <div class="search-dd-item" data-value="${escapeHtml(s)}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="11" cy="11" r="8"/>
          <line x1="21" y1="21" x2="16.65" y2="16.65"/>
        </svg>
        <span>${escapeHtml(s)}</span>
      </div>
    `).join('');
  } else {
    suggestBlock.style.display = 'none';
  }

  searchDdItems = Array.from(searchDropdown.querySelectorAll('.search-dd-item')).map(el => el.dataset.value);
  searchDdIndex = -1;
  if (empty) empty.style.display = searchDdItems.length ? 'none' : '';

  if (!searchDdItems.length) {
    hideSearchDropdown();
    return;
  }

  searchDropdown.querySelectorAll('.search-dd-item').forEach(el => {
    el.addEventListener('click', () => applyGlobalSearch(el.dataset.value));
  });
}

function moveSearchHighlight(delta) {
  if (!searchDdItems.length) return;
  searchDdIndex = (searchDdIndex + delta + searchDdItems.length) % searchDdItems.length;
  const nodes = searchDropdown.querySelectorAll('.search-dd-item');
  nodes.forEach((el, i) => el.classList.toggle('active', i === searchDdIndex));
  const active = nodes[searchDdIndex];
  if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
}

function preparePageForSearch() {
  const page = getActivePageId();
  if (page === 'adicionar-whatsapp' && currentPanelZapId != null) closeZapPanel();
  if (page === 'provedores' && currentEditingProvider != null && !provDirty) closeProviderConfig();
  if (page === 'treinamento' && currentTrainingZapId != null) closeTrainingEditor();
}

function refreshPageList() {
  const page = getActivePageId();
  if (page === 'adicionar-whatsapp') {
    renderZaps(zapsData);
  } else if (page === 'contatos') {
    renderContactsPage();
  } else if (page === 'assinaturas') {
    renderBillingPage();
  } else if (page === 'treinamento') {
    renderTrainingZapsList();
    renderTrainingsList();
  } else if (page === 'provedores') {
    renderProvidersList();
  } else if (page === 'conversas') {
    if (lastRenderedConversations != null) {
      renderConversations(lastRenderedConversations, lastRenderedConversationsZapId);
    }
  } else if (page === 'mensagem-automatica') {
    renderAutoMsgChat();
  } else if (page === 'gerenciar-servidor') {
    refreshServerOverview();
    renderServerTerminal();
  }
}

function applyGlobalSearch(value) {
  const raw = (value || '').trim();
  const query = raw.toLowerCase();
  if (!query) {
    clearGlobalSearch(true);
    return;
  }

  globalSearchQuery = query;
  searchInput.value = raw;
  updateSearchClearBtn();
  hideSearchDropdown();
  pushRecentSearch(raw);
  preparePageForSearch();
  if (getActivePageId() === 'contatos') filterContactsDOM();
  else refreshPageList();
}

function clearGlobalSearch(resetInput) {
  globalSearchQuery = '';
  if (resetInput && searchInput) searchInput.value = '';
  updateSearchClearBtn();
  hideSearchDropdown();
  if (getActivePageId() === 'contatos') filterContactsDOM();
  else refreshPageList();
}

function resetSearchForPage(page) {
  const hadQuery = !!globalSearchQuery;
  globalSearchQuery = '';
  if (searchInput) {
    searchInput.value = '';
    searchInput.placeholder = SEARCH_PLACEHOLDERS[page] || 'Buscar...';
  }
  updateSearchClearBtn();
  hideSearchDropdown();
  if (hadQuery) refreshPageList();
}

// ============================================
// Custom Select (dropdown estilizado)
// ============================================
const CSELECT_CHEVRON = '<svg class="cselect-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
const CSELECT_MAX_H = 232;

function closeCselect(wrap) {
  wrap.classList.remove('open');
  const list = wrap._cselectList || wrap.querySelector('.cselect-list');
  if (!list) return;
  list.querySelectorAll('.cselect-option').forEach(o => o.classList.remove('highlighted'));
  if (list.parentNode !== wrap) wrap.appendChild(list);
}

function closeAllCselects() {
  document.querySelectorAll('.cselect.open').forEach(closeCselect);
}

function positionCselectList(wrap) {
  const field = wrap.querySelector('.cselect-field');
  const list = wrap._cselectList || wrap.querySelector('.cselect-list');
  if (!field || !list) return;
  list.style.display = 'block';
  const rect = field.getBoundingClientRect();
  list.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 240) - 8)) + 'px';
  list.style.width = Math.max(rect.width, 240) + 'px';
  const h = Math.min(list.offsetHeight, CSELECT_MAX_H);
  if (rect.bottom + h + 8 > window.innerHeight && rect.top - h - 8 > 0) {
    list.style.top = (rect.top - h - 4) + 'px';
  } else {
    list.style.top = Math.min(rect.bottom + 4, window.innerHeight - h - 8) + 'px';
  }
}

function syncCselect(select) {
  const wrap = select && select.closest ? select.closest('.cselect') : null;
  if (!wrap) return;
  const list = wrap._cselectList || wrap.querySelector('.cselect-list');
  const valueEl = wrap.querySelector('.cselect-value');
  if (!list || !valueEl) return;
  list.innerHTML = '';
  Array.from(select.options).forEach(opt => {
    const el = document.createElement('div');
    el.className = 'cselect-option' + (opt.selected ? ' selected' : '');
    el.dataset.value = opt.value;
    el.textContent = opt.textContent;
    list.appendChild(el);
  });
  const selOpt = select.options[select.selectedIndex];
  valueEl.textContent = selOpt ? selOpt.textContent : (select.options.length ? select.options[0].textContent : '');
}

function setupCustomSelects() {
  document.querySelectorAll('select.cselect-source').forEach(select => {
    if (select.dataset.cselectReady) return;
    select.dataset.cselectReady = '1';

    const wrap = document.createElement('div');
    wrap.className = 'cselect';
    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    select.classList.add('cselect-hidden');
    select.setAttribute('aria-hidden', 'true');

    const field = document.createElement('div');
    field.className = 'cselect-field';
    field.tabIndex = 0;
    field.innerHTML = '<span class="cselect-value"></span>' + CSELECT_CHEVRON;
    const list = document.createElement('div');
    list.className = 'cselect-list';
    wrap._cselectList = list;
    wrap.appendChild(field);
    wrap.appendChild(list);

    const pick = (opt) => {
      try {
        select.value = opt.dataset.value;
        syncCselect(select);
        select.dispatchEvent(new Event('change', { bubbles: true }));
      } finally {
        closeCselect(wrap);
      }
    };

    const open = () => {
      closeAllCselects();
      syncCselect(select);
      wrap.classList.add('open');
      if (list.parentNode !== document.body) document.body.appendChild(list);
      positionCselectList(wrap);
      const sel = list.querySelector('.cselect-option.selected');
      if (sel) sel.classList.add('highlighted');
    };

    field.addEventListener('click', (e) => {
      e.stopPropagation();
      if (wrap.classList.contains('open')) closeCselect(wrap);
      else open();
    });

    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!wrap.classList.contains('open')) open();
      } else if (e.key === 'Escape') {
        closeCselect(wrap);
      }
      if (!wrap.classList.contains('open')) return;
      const opts = Array.from(list.querySelectorAll('.cselect-option'));
      if (!opts.length) return;
      const hlIdx = opts.findIndex(o => o.classList.contains('highlighted'));
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        const next = hlIdx < 0 ? (dir > 0 ? 0 : opts.length - 1) : Math.min(Math.max(hlIdx + dir, 0), opts.length - 1);
        opts.forEach(o => o.classList.remove('highlighted'));
        opts[next].classList.add('highlighted');
        opts[next].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' || e.key === ' ') {
        const target = opts[hlIdx] || list.querySelector('.cselect-option.selected') || opts[0];
        if (target) pick(target);
      }
    });

    list.addEventListener('click', (e) => {
      const opt = e.target && e.target.closest ? e.target.closest('.cselect-option') : null;
      if (opt) pick(opt);
    });

    syncCselect(select);
  });
}

// Fecha qualquer dropdown aberto ao clicar fora ou ao fechar o modal
document.addEventListener('click', (e) => {
  if (e.target && typeof e.target.closest === 'function' && (e.target.closest('.cselect') || e.target.closest('.cselect-list'))) return;
  closeAllCselects();
});

window.addEventListener('resize', () => {
  document.querySelectorAll('.cselect.open').forEach(positionCselectList);
});

// Escape fecha primeiro o dropdown aberto (e nao o modal por baixo)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.querySelector('.cselect.open')) {
    closeAllCselects();
    e.stopPropagation();
  }
}, true);

// ============================================
// Modal - Add Zap
// ============================================
function updateProvidersCheckboxes() {
  const container = document.getElementById('zapProvidersList');
  const modelGroup = document.getElementById('zapModelGroup');
  const modelSelect = document.getElementById('zapModel');

  container.innerHTML = '';

  if (providersData.length === 0) {
    container.innerHTML = '<p style="color: #999; font-size: 13px;">Nenhum provedor configurado. Adicione um em Provedores.</p>';
    modelGroup.style.display = 'none';
    return;
  }

  providersData.forEach(provider => {
    const item = document.createElement('div');
    item.className = 'checkbox-item';
    item.innerHTML = `
      <input type="checkbox" id="zap-prov-${provider.id}" value="${provider.id}" class="provider-checkbox">
      <label for="zap-prov-${provider.id}">
        <span class="checkbox-provider-name">${provider.name}</span>
        <span class="checkbox-models-count">(${provider.models.length} modelos)</span>
      </label>
    `;
    container.appendChild(item);
  });

  // Add event listeners to checkboxes
  container.querySelectorAll('.provider-checkbox').forEach(cb => {
    cb.addEventListener('change', updateModelSelect);
  });

  modelGroup.style.display = 'none';
}

function updateModelSelect() {
  const checked = document.querySelectorAll('.provider-checkbox:checked');
  const modelGroup = document.getElementById('zapModelGroup');
  const modelSelect = document.getElementById('zapModel');

  if (checked.length === 0) {
    modelGroup.style.display = 'none';
    return;
  }

  modelGroup.style.display = 'block';
  modelSelect.innerHTML = '<option value="auto">Automático (da melhor para a pior)</option>';

  const allModels = [];
  checked.forEach(cb => {
    const provider = providersData.find(p => p.id === cb.value);
    if (provider) {
      provider.models.forEach(model => {
        allModels.push({
          id: model.id || model,
          name: model.name || model,
          provider: provider.name,
          providerId: provider.id,
          free: model.free || false
        });
      });
    }
  });

  // Sort: free first, then by provider name
  allModels.sort((a, b) => {
    if (a.free && !b.free) return -1;
    if (!a.free && b.free) return 1;
    return a.provider.localeCompare(b.provider);
  });

  allModels.forEach(model => {
    const opt = document.createElement('option');
    opt.value = `${model.providerId}|${model.id}`;
    opt.textContent = `${model.name} (${model.provider})${model.free ? ' — Gratuito' : ''}`;
    modelSelect.appendChild(opt);
  });

  syncCselect(modelSelect);
}

function openModal() {
  updateProvidersCheckboxes();
  clearForm();
  closeAllCselects();
  addZapModal.classList.add('active');

  const zapPersonality = document.getElementById('zapPersonality');
  const zapAreaGroup = document.getElementById('zapAreaGroup');
  const zapNameInput = document.getElementById('zapName');
  const zapNumberInput = document.getElementById('zapNumber');

  // onchange (not addEventListener) so opening the modal many times never stacks handlers
  zapAreaGroup.style.display = zapPersonality.value === 'especialista' ? 'block' : 'none';
  zapPersonality.onchange = () => {
    zapAreaGroup.style.display = zapPersonality.value === 'especialista' ? 'block' : 'none';
  };

  // Ensure fields are editable (recover if a previous flow left them disabled/read-only)
  [zapNameInput, zapNumberInput].forEach(el => {
    if (!el) return;
    el.disabled = false;
    el.readOnly = false;
  });

  // Restaura o foco da janela depois de fechar o modal de exclusão.
  if (window.electronAPI && window.electronAPI.focusWindow) {
    window.electronAPI.focusWindow();
  }

  // Single focus on open — do NOT steal focus from other fields while typing
  requestAnimationFrame(() => {
    zapNameInput.focus();
    zapNameInput.select();
  });
}

function closeModalHandler() {
  if (!addZapModal.classList.contains('active')) return;
  addZapModal.classList.remove('active');
  const focused = document.activeElement;
  if (focused && addZapModal.contains(focused)) {
    focused.blur();
  }
}

function closeLogModal() {
  zapLogLoadVersion++;
  openLogZapId = null;
  document.getElementById('logModal').classList.remove('active');
}

async function openLogModal(zapId, zapName) {
  const logModal = document.getElementById('logModal');
  const logContainer = document.getElementById('logContainer');
  const version = ++zapLogLoadVersion;
  openLogZapId = String(zapId);
  if (zapLogBufferZapId !== openLogZapId) {
    zapLogBuffer = ZapLog.createLogBuffer(5000);
    zapLogBufferZapId = openLogZapId;
  }
  document.getElementById('logModalTitle').textContent = `Log — ${zapName}`;
  logContainer.dataset.zapId = openLogZapId;
  logContainer.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'log-loading';
  loading.textContent = 'Carregando histórico do Zap...';
  logContainer.appendChild(loading);
  logModal.classList.add('active');
  if (zapLogBuffer.list(openLogZapId).length) renderZapLog(openLogZapId, { scrollBottom: true });

  const api = window.electronAPI;
  if (!api || typeof api.loadZapLogs !== 'function') return;
  try {
    const result = await api.loadZapLogs(openLogZapId, 5000);
    if (version !== zapLogLoadVersion || openLogZapId !== String(zapId)) return;
    if (result && result.ok === false) throw new Error(result.error || 'Falha ao carregar histórico');
    zapLogBuffer.merge(result && result.events);
    renderZapLog(openLogZapId, { scrollBottom: true });
  } catch (error) {
    if (version !== zapLogLoadVersion || openLogZapId !== String(zapId)) return;
    console.warn('[ZAP-LOG] Falha ao carregar histórico:', error.message || error);
    logContainer.querySelector('.log-loading')?.remove();
    if (!zapLogBuffer.list(openLogZapId).length) {
      const failed = document.createElement('p');
      failed.className = 'log-load-error';
      failed.textContent = 'Não foi possível carregar o histórico agora. Novos eventos continuarão aparecendo.';
      logContainer.appendChild(failed);
    }
  }
}

// ============================================
// Zap Detail Panel - In-place (no modal)
// ============================================
let currentPanelZapId = null;

// Renomeia o Zap com edicao inline (Enter salva, Esc cancela)
function startRenameZap(zap, nameEl) {
  if (!zap || !nameEl || nameEl.dataset.renaming) return;
  nameEl.dataset.renaming = '1';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'zap-name-edit-input';
  input.value = zap.name || '';
  nameEl.style.display = 'none';
  nameEl.parentNode.insertBefore(input, nameEl);
  input.focus();
  input.select();

  let done = false;
  const commit = (save) => {
    if (done) return;
    done = true;
    const novo = input.value.trim();
    if (input.parentNode) input.parentNode.removeChild(input);
    delete nameEl.dataset.renaming;
    nameEl.style.display = '';
    if (save && novo && novo !== zap.name) {
      zap.name = novo;
      saveZaps();
      renderZaps(zapsData);
      if (currentPanelZapId != null && String(currentPanelZapId) === String(zap.id)) {
        document.getElementById('zapPanelName').textContent = novo;
      }
      renderAutoMsgAccounts();
    } else {
      nameEl.textContent = zap.name;
    }
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(true); }
    else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
  });
  input.addEventListener('blur', () => commit(true));
}

// ============================================
// Personalidades (lista + criacao)
// ============================================
const BUILTIN_PERSONALITIES = [
  { id: 'padrao', name: 'Jovem de 17 anos' },
  { id: 'vendedor', name: 'Vendedor' },
  { id: 'atendente', name: 'Atendente' },
  { id: 'especialista', name: 'Especialista' }
];

function loadCustomPersonalities() {
  try {
    const raw = localStorage.getItem('linknozap_personalities');
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter(p => p && p.id && p.name) : [];
  } catch (_) {
    return [];
  }
}

function saveCustomPersonalities(list) {
  try { localStorage.setItem('linknozap_personalities', JSON.stringify(list)); } catch (_) {}
}

function getPersonalitiesList() {
  return BUILTIN_PERSONALITIES.concat(loadCustomPersonalities());
}

function openPersonalityModal(onDone) {
  const modal = document.getElementById('personalityModal');
  const nameInput = document.getElementById('personalityName');
  const promptInput = document.getElementById('personalityPrompt');
  if (!modal || !nameInput || !promptInput) return;

  nameInput.value = '';
  promptInput.value = '';
  modal.classList.add('active');
  setTimeout(() => nameInput.focus(), 50);

  const close = () => modal.classList.remove('active');
  const closeBtn = document.getElementById('closePersonalityModal');
  const cancelBtn = document.getElementById('cancelPersonality');
  const saveBtn = document.getElementById('savePersonality');
  if (closeBtn) closeBtn.onclick = close;
  if (cancelBtn) cancelBtn.onclick = close;
  if (saveBtn) saveBtn.onclick = () => {
    const name = nameInput.value.trim();
    const instructions = promptInput.value.trim();
    if (!name) { nameInput.focus(); return; }
    if (!instructions) { promptInput.focus(); return; }
    const list = loadCustomPersonalities();
    const id = 'custom_' + Date.now().toString(36);
    list.push({ id, name, instructions });
    saveCustomPersonalities(list);
    close();
    if (typeof onDone === 'function') onDone(id);
  };
}

const BILLING_PAYMENT_DAYS_BEFORE = 5;

function billingMonthNow() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function billingMonthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function billingDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function billingAddMonths(period, amount) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!match) return period;
  return billingMonthKey(new Date(Number(match[1]), Number(match[2]) - 1 + amount, 1));
}

function billingPeriodSequence(start, end) {
  const valid = (value) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ''));
  if (!valid(start) || !valid(end)) return [];
  const periods = [];
  let current = start;
  for (let i = 0; i < 240 && current <= end; i++) {
    periods.push(current);
    current = billingAddMonths(current, 1);
  }
  return periods;
}

function billingPeriodDate(period, dueDay) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(year, month, 0).getDate();
  return new Date(year, month - 1, Math.min(Math.max(1, dueDay), lastDay), 0, 0, 0, 0);
}

function normalizeBillingDetail(result, zap, now = new Date()) {
  if (!result || typeof result !== 'object') return result;
  if (result.enabled === false || result.status === 'own_use') return result;
  const defaults = getZapBillingDefaults(zap);
  const savedPlan = zap && zap.billingPlan && typeof zap.billingPlan === 'object' ? zap.billingPlan : {};
  const dueDayValue = Number(result.dueDay == null ? (savedPlan.dueDay == null ? defaults.dueDay : savedPlan.dueDay) : result.dueDay);
  const dueDay = Number.isInteger(dueDayValue) && dueDayValue >= 1 && dueDayValue <= 31 ? dueDayValue : defaults.dueDay;
  const graceValue = Number(result.graceDays == null ? (savedPlan.graceDays == null ? defaults.graceDays : savedPlan.graceDays) : result.graceDays);
  const graceDays = Number.isInteger(graceValue) && graceValue >= 0 && graceValue <= 365 ? graceValue : defaults.graceDays;
  const amountValue = Number(result.monthlyAmount == null ? (savedPlan.monthlyAmount == null ? defaults.monthlyAmount : savedPlan.monthlyAmount) : result.monthlyAmount);
  const monthlyAmount = Number.isFinite(amountValue) ? Math.max(0, amountValue) : defaults.monthlyAmount;
  const currency = String(result.currency || savedPlan.currency || defaults.currency || 'BRL').toUpperCase().slice(0, 3);
  const periodPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
  const startMonth = periodPattern.test(String(result.startMonth || ''))
    ? result.startMonth
    : periodPattern.test(String(savedPlan.startMonth || ''))
      ? savedPlan.startMonth
      : defaults.startMonth;
  const currentPeriod = billingMonthKey(now);
  const nextPeriod = billingAddMonths(currentPeriod, 1);
  const paidMonths = { ...(savedPlan.paidMonths || {}), ...(result.paidMonths || {}) };
  const payments = Array.isArray(result.payments) ? result.payments : [];
  for (const payment of payments) {
    if (payment && periodPattern.test(String(payment.period || ''))) paidMonths[payment.period] = true;
  }
  const extensions = Array.isArray(result.extensions) ? result.extensions : [];
  const cancellations = Array.isArray(result.cancellations) ? result.cancellations : [];
  const cancelledMonths = { ...(savedPlan.cancelledMonths || {}), ...(result.cancelledMonths || {}) };
  for (const cancellation of cancellations) {
    if (cancellation && periodPattern.test(String(cancellation.period || ''))) cancelledMonths[cancellation.period] = true;
  }
  const amountCents = Math.round(monthlyAmount * 100);
  const sourceInvoices = Array.isArray(result.invoices) ? result.invoices : [];
  const periods = sourceInvoices.length
    ? sourceInvoices.map((invoice) => invoice.period).filter((period) => periodPattern.test(String(period || '')))
    : billingPeriodSequence(startMonth, nextPeriod);
  const invoices = periods.map((period) => {
    const source = sourceInvoices.find((invoice) => invoice.period === period) || {};
    const calculatedDue = billingPeriodDate(period, dueDay);
    const parsedDue = Date.parse(source.dueAt || (source.dueDate ? `${source.dueDate}T00:00:00` : ''));
    const dueAt = Number.isFinite(parsedDue) ? new Date(parsedDue) : calculatedDue;
    const paymentOpensAt = new Date(dueAt.getTime() - BILLING_PAYMENT_DAYS_BEFORE * 24 * 60 * 60 * 1000);
    const parsedGrace = Date.parse(source.graceEndsAt || '');
    const graceEndsAt = Number.isFinite(parsedGrace)
      ? new Date(parsedGrace)
      : new Date(dueAt.getTime() + graceDays * 24 * 60 * 60 * 1000);
    const paid = source.paid === true || paidMonths[period] === true || !!(paidMonths[period] && paidMonths[period].paidAt);
    const cancellation = cancellations.find((entry) => entry && entry.period === period) || (source.cancellation || null);
    const cancelled = !paid && (source.cancelled === true || source.status === 'cancelled' || cancelledMonths[period] === true || !!cancellation);
    const status = paid ? 'paid' : cancelled ? 'cancelled' : now < dueAt ? 'pending' : now < graceEndsAt ? 'grace' : 'overdue';
    return {
      ...source,
      id: source.id || `${zap ? zap.id : ''}:${period}`,
      zapId: String(zap ? zap.id : source.zapId || ''),
      period,
      dueAt: dueAt.toISOString(),
      dueDate: billingDateKey(dueAt),
      paymentOpensAt: paymentOpensAt.toISOString(),
      originalGraceEndsAt: source.originalGraceEndsAt || new Date(dueAt.getTime() + graceDays * 24 * 60 * 60 * 1000).toISOString(),
      graceEndsAt: graceEndsAt.toISOString(),
      amountCents: Number.isInteger(source.amountCents) ? source.amountCents : amountCents,
      amount: source.amount == null ? monthlyAmount : source.amount,
      currency: source.currency || currency,
      status,
      paid,
      cancelled,
      cancelledAt: cancelled ? (source.cancelledAt || (cancellation && cancellation.cancelledAt) || null) : null,
      cancellation: cancelled ? cancellation : null,
      payable: !paid && !cancelled && now >= paymentOpensAt,
      daysOverdue: status === 'overdue' ? Math.max(0, Math.floor((now.getTime() - graceEndsAt.getTime()) / (24 * 60 * 60 * 1000))) : 0,
      extensions: Array.isArray(source.extensions)
        ? source.extensions
        : extensions.filter((extension) => extension && extension.period === period)
    };
  });

  if (result.status === 'overdue' && !invoices.some((invoice) => invoice.status === 'overdue')) {
    const invoice = invoices.find((entry) => entry.period === currentPeriod && !entry.paid && !entry.cancelled) || invoices.find((entry) => !entry.paid && !entry.cancelled);
    const graceEndsAt = Date.parse(result.graceEndsAt || '');
    if (invoice) {
      if (Number.isFinite(graceEndsAt)) invoice.graceEndsAt = new Date(graceEndsAt).toISOString();
      invoice.status = 'overdue';
      invoice.payable = true;
      invoice.daysOverdue = Math.max(0, Math.floor((now.getTime() - Date.parse(invoice.graceEndsAt)) / (24 * 60 * 60 * 1000)));
    }
  } else if (result.status === 'grace' && !invoices.some((invoice) => invoice.period <= currentPeriod && invoice.status === 'grace')) {
    const invoice = invoices.find((entry) => entry.period === currentPeriod);
    const graceEndsAt = Date.parse(result.graceEndsAt || '');
    if (invoice && !invoice.paid && !invoice.cancelled && Number.isFinite(graceEndsAt) && now < graceEndsAt) {
      invoice.graceEndsAt = new Date(graceEndsAt).toISOString();
      invoice.status = 'grace';
      invoice.payable = true;
    }
  }

  const currentInvoice = invoices.find((invoice) => invoice.period === currentPeriod) || null;
  const dueMonths = invoices.filter((invoice) => invoice.payable);
  const overdueMonths = invoices.filter((invoice) => invoice.status === 'overdue');
  const oldestUnpaid = dueMonths[0] || null;
  const status = overdueMonths.length
    ? 'overdue'
    : invoices.some((invoice) => invoice.period <= currentPeriod && invoice.status === 'grace')
      ? 'grace'
      : !currentInvoice || currentInvoice.status === 'pending'
        ? 'pending'
        : currentInvoice.status === 'cancelled'
          ? 'cancelled'
          : 'paid';
  const nextPending = invoices.find((invoice) => !invoice.paid && !invoice.cancelled) || null;
  let nextDuePeriod = startMonth > currentPeriod ? startMonth : billingAddMonths(currentPeriod, 1);
  while (paidMonths[nextDuePeriod] === true || cancelledMonths[nextDuePeriod] === true) nextDuePeriod = billingAddMonths(nextDuePeriod, 1);
  const remainingMs = oldestUnpaid ? Math.max(0, Date.parse(oldestUnpaid.graceEndsAt) - now.getTime()) : 0;
  return {
    ...result,
    status,
    active: status !== 'overdue',
    reason: status === 'overdue' ? 'atrasado' : status === 'grace' ? 'carencia' : status === 'pending' ? 'no_vencimento' : status === 'cancelled' ? 'isento' : 'pago',
    enabled: true,
    todayKey: currentPeriod,
    currentPeriod,
    dueDay,
    dueDate: currentInvoice ? currentInvoice.dueDate : result.dueDate || null,
    graceDays,
    graceEndsAt: oldestUnpaid ? oldestUnpaid.graceEndsAt : currentInvoice && currentInvoice.status !== 'cancelled' ? currentInvoice.graceEndsAt : nextPending ? nextPending.graceEndsAt : null,
    nextDueDate: nextPending ? nextPending.dueDate : billingDateKey(billingPeriodDate(nextDuePeriod, dueDay)),
    daysRemaining: oldestUnpaid ? Math.ceil(remainingMs / (24 * 60 * 60 * 1000)) : null,
    hoursRemaining: oldestUnpaid ? Math.ceil(remainingMs / (60 * 60 * 1000)) : null,
    monthlyAmount,
    currency,
    startMonth,
    paidMonths,
    cancelledMonths,
    invoices,
    dueMonths,
    overdueMonths,
    arrearsCount: dueMonths.length,
    arrearsAmountCents: dueMonths.reduce((total, invoice) => total + invoice.amountCents, 0),
    oldestUnpaidPeriod: oldestUnpaid ? oldestUnpaid.period : null,
    payments,
    extensions,
    cancellations
  };
}

function getZapBillingDefaults(zap) {
  let created = null;
  const candidates = [zap && zap.createdAtISO, zap && zap.createdAt, zap && zap.id];
  for (const candidate of candidates) {
    if (candidate == null || candidate === '') continue;
    const raw = String(candidate).trim();
    const parsed = /^\d{13}$/.test(raw) ? new Date(Number(raw)) : new Date(raw);
    if (Number.isFinite(parsed.getTime())) {
      created = parsed;
      break;
    }
  }
  if (!created) created = new Date();
  return {
    dueDay: created.getDate(),
    graceDays: 3,
    monthlyAmount: 349,
    currency: 'BRL',
    startMonth: `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, '0')}`
  };
}

function applyBillingDetailToPanel(zapId, billing) {
  if (currentPanelZapId == null || String(currentPanelZapId) !== String(zapId)) return;
  const enabled = document.getElementById('panelSubscriptionEnabled');
  const label = document.getElementById('panelSubscriptionLabel');
  const config = document.getElementById('panelSubscriptionConfig');
  if (!enabled || !billing) return;
  enabled.checked = billing.enabled === true;
  if (label) label.textContent = enabled.checked ? 'Cobrança de assinatura ativada' : 'Cobrança de assinatura desativada';
  if (config) config.style.display = enabled.checked ? 'block' : 'none';
  const zap = zapsData.find((item) => String(item.id) === String(zapId));
  const defaults = getZapBillingDefaults(zap);
  document.getElementById('panelBillingDueDay').value = billing.dueDay == null ? defaults.dueDay : billing.dueDay;
  document.getElementById('panelBillingGraceDays').value = billing.graceDays == null ? defaults.graceDays : billing.graceDays;
  document.getElementById('panelBillingAmount').value = Number(billing.monthlyAmount == null ? defaults.monthlyAmount : billing.monthlyAmount).toFixed(2);
}

async function refreshPanelBilling(zapId) {
  if (!window.electronAPI || !window.electronAPI.billingDetail) return null;
  try {
    const result = await window.electronAPI.billingDetail(String(zapId));
    if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao carregar assinatura');
    const zap = zapsData.find((item) => String(item.id) === String(zapId));
    const normalized = normalizeBillingDetail(result, zap);
    applyBillingDetailToPanel(zapId, normalized);
    return normalized;
  } catch (error) {
    console.warn('Falha ao carregar assinatura:', error);
    return null;
  }
}

async function savePanelBilling(zapId, enabled) {
  if (!window.electronAPI || !window.electronAPI.billingSave) throw new Error('API de assinatura indisponível');
  const toggle = document.getElementById('panelSubscriptionEnabled');
  if (toggle) toggle.disabled = true;
  try {
    const result = await window.electronAPI.billingSave(String(zapId), {
      enabled: !!enabled,
      dueDay: Number(document.getElementById('panelBillingDueDay').value),
      graceDays: Number(document.getElementById('panelBillingGraceDays').value),
      monthlyAmount: Number(document.getElementById('panelBillingAmount').value),
      currency: 'BRL'
    });
    if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao salvar assinatura');
    const zap = zapsData.find((item) => String(item.id) === String(zapId));
    if (zap) {
      zap.billingPlan = result.billingPlan;
      try { localStorage.setItem('linknozap_zaps', JSON.stringify(zapsData)); } catch (_) {}
    }
    const normalizedBilling = normalizeBillingDetail(result.billing, zap);
    if (billingOverview && Array.isArray(billingOverview.subscriptions)) {
      const item = billingOverview.subscriptions.find((entry) => String(entry.zap.id) === String(zapId));
      if (item && normalizedBilling) {
        item.billing = normalizedBilling;
        if (zap) item.zap.billingPlan = result.billingPlan;
      }
    }
    applyBillingDetailToPanel(zapId, normalizedBilling);
    loadBillingOverview().catch(() => {});
    return result;
  } finally {
    if (toggle) toggle.disabled = false;
  }
}

function setupPanelBilling(zapId) {
  const toggle = document.getElementById('panelSubscriptionEnabled');
  if (!toggle) return;
  toggle.onchange = async () => {
    try {
      await savePanelBilling(zapId, toggle.checked);
    } catch (error) {
      toggle.checked = !toggle.checked;
      showAppAlert('Não foi possível salvar a assinatura: ' + (error.message || String(error)));
    }
  };
  ['panelBillingDueDay', 'panelBillingGraceDays', 'panelBillingAmount'].forEach((id) => {
    const input = document.getElementById(id);
    if (input) input.onchange = async () => {
      if (!toggle.checked) return;
      try {
        await savePanelBilling(zapId, true);
      } catch (error) {
        showAppAlert('Não foi possível salvar a assinatura: ' + (error.message || String(error)));
        await refreshPanelBilling(zapId);
      }
    };
  });
  const manage = document.getElementById('panelManageSubscription');
  if (manage) manage.onclick = () => {
    billingFocusZapId = String(zapId);
    billingExpandedIds.add(String(zapId));
    navigateTo('assinaturas');
  };
  refreshPanelBilling(zapId);
}

function openZapPanel(zapId) {
  const zap = zapsData.find(z => String(z.id) === String(zapId));
  if (!zap) return;

  currentPanelZapId = zapId;

  const listView = document.getElementById('zapsListView');
  const panelView = document.getElementById('zapPanelView');

  // Hide list, show panel
  listView.style.display = 'none';
  panelView.style.display = 'block';

  document.getElementById('zapPanelName').textContent = zap.name;
  document.getElementById('zapPanelPhone').textContent = zap.phone;

  // Editar nome do Zap (lapis)
  const editNameBtn = document.getElementById('panelEditName');
  editNameBtn.onclick = () => startRenameZap(zap, document.getElementById('zapPanelName'));

  // Copiar numero (somente o simbolo)
  const copyBtn = document.getElementById('copyZapPhone');
  copyBtn.onclick = () => {
    navigator.clipboard.writeText(zap.phone).then(() => {
      const orig = copyBtn.innerHTML;
      copyBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><polyline points="20 6 9 17 4 12"/></svg>';
      setTimeout(() => { copyBtn.innerHTML = orig; }, 2000);
    });
  };

  // Trocar icone do Zap (lapis no canto do icone)
  const editIconBtn = document.getElementById('panelEditIcon');
  const iconImg = document.getElementById('zapPanelIconImg');
  const defaultIcon = document.querySelector('#zapPanelIcon .panel-icon-default');
  const applyZapIcon = (z) => {
    if (z && z.icon) {
      if (iconImg) { iconImg.src = z.icon; iconImg.style.display = 'block'; }
      if (defaultIcon) defaultIcon.style.display = 'none';
    } else {
      if (iconImg) { iconImg.style.display = 'none'; iconImg.removeAttribute('src'); }
      if (defaultIcon) defaultIcon.style.display = 'block';
    }
  };
  applyZapIcon(zap);
  if (editIconBtn) {
    editIconBtn.onclick = async () => {
      if (!window.electronAPI || !window.electronAPI.pickZapIcon) return;
      try {
        const r = await window.electronAPI.pickZapIcon();
        if (!r || !r.ok || !r.dataUrl) return;
        const z = zapsData.find(x => String(x.id) === String(zapId));
        if (!z) return;
        z.icon = r.dataUrl;
        saveZaps();
        applyZapIcon(z);
        renderZaps(zapsData);
      } catch (e) {
        showAppAlert('Não foi possível trocar o ícone: ' + e.message);
      }
    };
  }

  // Indicador de status (circulo) - detalhe em refreshPanelStatusUI

  // Auto-reply toggle (na frente, junto do nome)
  const autoReplyCb = document.getElementById('panelAutoReply');
  autoReplyCb.checked = zap.autoReply !== false;
  autoReplyCb.onchange = () => {
    const z = zapsData.find(x => String(x.id) === String(zapId));
    if (z) {
      z.autoReply = autoReplyCb.checked;
      saveZaps();
    }
  };

  // Resposta instantanea (ignora o sorteio de 15/25/35s)
  const instantCb = document.getElementById('panelInstantReply');
  instantCb.checked = !!zap.instantReply;
  instantCb.onchange = () => {
    const z = zapsData.find(x => String(x.id) === String(zapId));
    if (z) {
      z.instantReply = instantCb.checked;
      saveZaps();
    }
  };

  // Horario de atendimento
  const whCb = document.getElementById('panelWorkHours');
  const whRow = document.getElementById('panelWorkHoursRow');
  const whDays = document.getElementById('panelWorkDays');
  const whStart = document.getElementById('panelWorkStart');
  const whEnd = document.getElementById('panelWorkEnd');
  const whLabel = document.getElementById('panelWorkHoursLabel');
  const whDayBoxes = Array.from(document.querySelectorAll('.panel-work-day'));
  const wh = zap.workHours || {};
  whCb.checked = wh.enabled === true;
  whStart.value = wh.start || '08:00';
  whEnd.value = wh.end || '18:00';
  const whDaysSel = Array.isArray(wh.days) ? wh.days.map(Number) : [1, 2, 3, 4, 5];
  whDayBoxes.forEach(cb => { cb.checked = whDaysSel.includes(Number(cb.value)); });
  const whToggleUI = () => {
    whRow.style.display = whCb.checked ? 'flex' : 'none';
    whDays.style.display = whCb.checked ? 'flex' : 'none';
    if (whLabel) whLabel.textContent = whCb.checked ? 'A IA responde só no horário definido' : 'IA responde a qualquer hora';
  };
  whToggleUI();
  const readWorkHoursForm = () => ({
    enabled: whCb.checked,
    start: whStart.value || '08:00',
    end: whEnd.value || '18:00',
    days: whDayBoxes.filter(cb => cb.checked).map(cb => Number(cb.value)),
    tz: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { return ''; } })()
  });
  const persistWorkHours = () => {
    const z = zapsData.find(x => String(x.id) === String(zapId));
    if (!z) return;
    z.workHours = readWorkHoursForm();
    saveZaps();
  };
  whCb.onchange = () => { whToggleUI(); persistWorkHours(); };
  whStart.onchange = persistWorkHours;
  whEnd.onchange = persistWorkHours;
  whDayBoxes.forEach(cb => { cb.onchange = persistWorkHours; });

  setupPanelBilling(zapId);

  // Personalidade (lista de opcoes)
  const areaRow = document.getElementById('panelAreaRow');
  const areaInput = document.getElementById('panelArea');
  const personalityBadge = document.getElementById('zapPanelPersonality');
  const personalityList = document.getElementById('panelPersonalityList');

  const currentZap = () => zapsData.find(x => String(x.id) === String(zapId));

  const updatePersonalityBadge = () => {
    if (!personalityBadge) return;
    const z = currentZap();
    const selId = (z && z.personality) || 'padrao';
    const item = getPersonalitiesList().find(p => p.id === selId);
    personalityBadge.textContent = item ? item.name : 'Jovem de 17 anos';
  };

  const renderPersonalityList = () => {
    if (!personalityList) return;
    const z = currentZap();
    const selId = (z && z.personality) || 'padrao';
    personalityList.innerHTML = getPersonalitiesList().map(p => `
      <label class="panel-personality-item ${p.id === selId ? 'selected' : ''}">
        <input type="radio" name="panelPersonalityRadio" value="${escapeHtml(p.id)}" ${p.id === selId ? 'checked' : ''}>
        <span class="panel-personality-name">${escapeHtml(p.name)}</span>
      </label>
    `).join('');
    personalityList.querySelectorAll('input[type="radio"]').forEach(radio => {
      radio.onchange = () => {
        const zz = currentZap();
        if (!zz) return;
        zz.personality = radio.value;
        saveZaps();
        areaRow.style.display = radio.value === 'especialista' ? 'flex' : 'none';
        renderPersonalityList();
        updatePersonalityBadge();
        renderZaps(zapsData);
      };
    });
  };

  const z0 = currentZap();
  areaInput.value = (z0 && z0.area) || '';
  areaRow.style.display = ((z0 && z0.personality) || 'padrao') === 'especialista' ? 'flex' : 'none';
  renderPersonalityList();
  updatePersonalityBadge();

  areaInput.oninput = () => {
    const zz = currentZap();
    if (zz) zz.area = areaInput.value.trim();
    updatePersonalityBadge();
  };
  areaInput.onchange = () => {
    const zz = currentZap();
    if (!zz) return;
    zz.area = areaInput.value.trim();
    saveZaps();
    renderZaps(zapsData);
  };

  const addPersonalityBtn = document.getElementById('addPersonalityBtn');
  if (addPersonalityBtn) {
    addPersonalityBtn.onclick = () => openPersonalityModal((id) => {
      const zz = currentZap();
      if (zz && id) { zz.personality = id; saveZaps(); }
      renderPersonalityList();
      updatePersonalityBadge();
      renderZaps(zapsData);
    });
  }

  // Connect/Disconnect button
  refreshPanelStatusUI(zapId);

  // Log button
  const logBtn = document.getElementById('zapPanelLog');
  logBtn.onclick = () => openLogModal(zap.id, zap.name);

  // Bloquear contatos existentes
  const blockAllBtn = document.getElementById('panelBlockAll');
  if (blockAllBtn) {
    blockAllBtn.onclick = null; // removido
  }

  // Save & Restart
  const saveRestartBtn = document.getElementById('panelSaveRestart');
  saveRestartBtn.onclick = async () => {
    const z = zapsData.find(x => String(x.id) === String(zapId));
    if (!z) return;

    // Apply personality changes
    z.area = areaInput.value.trim();
    if (z.personality === 'especialista' && !z.area) {
      showAppAlert('Informe a área de atuação do especialista.');
      areaInput.focus();
      return;
    }
    z.autoReply = autoReplyCb.checked;
    if (typeof readWorkHoursForm === 'function') z.workHours = readWorkHoursForm();
    saveZaps();
    renderZaps(zapsData);

    saveRestartBtn.disabled = true;
    const originalHTML = saveRestartBtn.innerHTML;
    saveRestartBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg> Salvando...`;

    try {
      if (serverManaged) {
        // O zap roda no servidor: so enviamos as configs (sem reiniciar local)
        saveRestartBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#2ecc71" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> Enviando...`;
        const r = await window.electronAPI.serverSyncNow();
        if (r && r.ok) {
          saveRestartBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#2ecc71" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> Salvo!`;
          setTimeout(() => { saveRestartBtn.innerHTML = originalHTML; saveRestartBtn.disabled = false; openZapPanel(zapId); }, 1500);
          return;
        } else {
          throw new Error((r && r.error) || 'erro');
        }
      } else {
        // Restart: disconnect then reconnect
        saveRestartBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Reiniciando...`;
        if (window.electronAPI && z.enabled !== false) {
          const wasOnline = getZapStatusInfo(z).online;
          if (wasOnline) {
            await window.electronAPI.whatsappDisconnect(zapId.toString());
          }
          applyRuntimeStatus(z, 'connecting');
          refreshPanelStatusUI(zapId);
          await window.electronAPI.whatsappConnect(zapId.toString(), (z.phone || '').replace(/\D/g, ''), 'pairing');
        }
        saveZaps();
        saveRestartBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#2ecc71" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> Salvo!`;
        setTimeout(() => { saveRestartBtn.innerHTML = originalHTML; saveRestartBtn.disabled = false; openZapPanel(zapId); }, 1500);
      }
    } catch (err) {
      saveRestartBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#e74c3c" stroke-width="3"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Erro!`;
      setTimeout(() => { saveRestartBtn.innerHTML = originalHTML; saveRestartBtn.disabled = false; }, 2000);
      showAppAlert('Erro ao salvar/reiniciar: ' + err.message);
      applyRuntimeStatus(z, 'disconnected');
    }
  };

  // Charts
  renderPanelCharts(zap);

  // Providers
  renderPanelProviders(zap);

  // Model config
  renderPanelModelConfig(zap);

  // Contacts
  loadPanelContacts(zapId);

  // Apagar Zap (modal de confirmacao)
  const deleteBtn = document.getElementById('panelDeleteZap');
  deleteBtn.onclick = () => openDeleteZapModal(zapId);
}

let pendingDeleteZapId = null;

function openDeleteZapModal(zapId) {
  const zap = zapsData.find((z) => String(z.id) === String(zapId));
  if (!zap) return;
  const modal = document.getElementById('deleteZapModal');
  if (!modal) return;
  pendingDeleteZapId = zap.id;

  const nome = String(zap.name);
  const warning = document.getElementById('deleteZapWarning');
  const input = document.getElementById('deleteZapConfirmInput');
  const confirmBtn = document.getElementById('confirmDeleteZap');
  const cancelBtn = document.getElementById('cancelDeleteZap');
  const closeBtn = document.getElementById('closeDeleteZapModal');
  const status = document.getElementById('deleteZapStatus');
  if (!warning || !input || !confirmBtn || !cancelBtn || !closeBtn || !status) return;

  warning.textContent = `"${nome}" será apagado do aplicativo e do servidor. O WhatsApp será desconectado e não vai mais responder mensagens. Essa ação não pode ser desfeita.`;
  input.value = '';
  status.textContent = '';
  status.classList.remove('error');
  confirmBtn.textContent = 'Apagar definitivamente';
  confirmBtn.disabled = true;
  delete confirmBtn.dataset.busy;
  modal.classList.add('active');
  setTimeout(() => input.focus(), 50);

  const syncBtn = () => {
    confirmBtn.disabled = confirmBtn.dataset.busy === '1' || input.value.trim() !== nome.trim();
  };
  input.oninput = syncBtn;

  const close = () => {
    if (confirmBtn.dataset.busy === '1') return;
    modal.classList.remove('active');
    pendingDeleteZapId = null;
  };
  closeBtn.onclick = close;
  cancelBtn.onclick = close;
  modal.onclick = (e) => { if (e.target === modal) close(); };
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !confirmBtn.disabled) confirmBtn.click();
  };

  confirmBtn.onclick = async () => {
    if (confirmBtn.disabled) return;
    const id = pendingDeleteZapId;
    if (id == null) return;
    confirmBtn.dataset.busy = '1';
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Apagando...';
    status.classList.remove('error');
    status.textContent = 'Apagando do aplicativo e do servidor...';
    try {
      const res = await deleteZapCompletely(id);
      status.textContent = res && res.synced
        ? 'Zap apagado. O servidor não vai mais responder por ele.'
        : 'Zap apagado do aplicativo. A sincronização com o servidor está pendente e será tentada novamente.';
      delete confirmBtn.dataset.busy;
      setTimeout(() => {
        modal.classList.remove('active');
        pendingDeleteZapId = null;
      }, res && res.synced ? 1200 : 2600);
    } catch (e) {
      status.classList.add('error');
      status.textContent = 'Falha ao apagar: ' + (e && e.message ? e.message : e);
      delete confirmBtn.dataset.busy;
      confirmBtn.textContent = 'Apagar definitivamente';
      syncBtn();
    }
  };
}

async function deleteZapCompletely(zapId) {
  const id = String(zapId);
  const zap = zapsData.find((z) => String(z.id) === id);
  if (!zap) throw new Error('Zap não encontrado');
  if (!window.electronAPI || !window.electronAPI.saveZaps) throw new Error('IPC saveZaps indisponível');

  if (currentPanelZapId != null && String(currentPanelZapId) === id) closeZapPanel();

  // Remove da UI e do cache imediatamente
  zapsData = zapsData.filter((z) => String(z.id) !== id);
  try { localStorage.setItem('linknozap_zaps', JSON.stringify(zapsData)); } catch (_) {}
  renderZaps(zapsData);
  if (typeof updateZapSelector === 'function') { try { updateZapSelector(); } catch (_) {} }

  // 1) persiste a remocao no zaps.json (processo principal)
  const saved = await window.electronAPI.saveZaps(zapsData, { allowEmpty: true });
  if (saved === false) throw new Error('não foi possível gravar o zaps.json');

  // 2) desconecta no app (se estiver conectado localmente)
  if (window.electronAPI.whatsappDisconnect) {
    try { await window.electronAPI.whatsappDisconnect(id); } catch (_) {}
  }

  // 3) empurra a config sem o zap; o servidor para de responder ao receber
  let synced = false;
  let lastErr = '';
  if (window.electronAPI.serverSyncNow) {
    for (let i = 0; i < 3 && !synced; i++) {
      try {
        const r = await window.electronAPI.serverSyncNow();
        if (r && (r.ok || r.disabled)) { synced = true; break; }
        lastErr = (r && r.error) || 'sincronizacao falhou';
      } catch (e) {
        lastErr = e && e.message ? e.message : String(e);
      }
      if (!synced) await new Promise((res) => setTimeout(res, 1500));
    }
    if (!synced) console.warn('[DELETE] sync imediato falhou:', lastErr);
  } else {
    synced = true;
  }

  // 4) apaga a sessao (repo de dados + pasta local) e os treinamentos
  if (window.electronAPI.serverDeleteZapSession) {
    try {
      const r = await window.electronAPI.serverDeleteZapSession(id);
      if (r && r.ok === false && !r.disabled) console.warn('[DELETE] sessao:', r.error);
    } catch (e) {
      console.warn('[DELETE] sessao:', e && e.message);
    }
  }
  delete trainingsData[id];
  if (window.electronAPI.deleteTrainingsForZap) {
    try { await window.electronAPI.deleteTrainingsForZap(id); } catch (_) {}
  }

  // 5) push final (garante sessao/treinos removidos no repo)
  if (window.electronAPI.serverSyncNow) {
    try { await window.electronAPI.serverSyncNow(); } catch (_) {}
  }

  if (window.electronAPI.focusWindow) { try { window.electronAPI.focusWindow(); } catch (_) {} }
  return { ok: true, synced };
}

function closeZapPanel() {
  const listView = document.getElementById('zapsListView');
  const panelView = document.getElementById('zapPanelView');
  listView.style.display = 'block';
  panelView.style.display = 'none';
  currentPanelZapId = null;
  clearTimeout(panelMidnightTimer);
  panelMidnightTimer = null;
}

function updateToggleZapBtn(zap) {
  const btn = document.getElementById('panelToggleZap');
  const text = document.getElementById('panelToggleZapText');
  if (!btn || !text) return;
  const enabled = zap.enabled !== false;
  text.textContent = enabled ? 'Desativar Zap' : 'Ativar Zap';
  btn.className = enabled ? 'btn-toggle-zap deactivate' : 'btn-toggle-zap activate';
}

// ============================================
// Panel Chart (Canvas) - Respostas da IA por hora
// ============================================
const panelActivityCache = new Map();
const panelActivityPending = new Map();
let panelMidnightTimer = null;

function currentLocalDayKey(now) {
  const date = now || new Date();
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function buildDailyActivity(hourly) {
  const values = Array.from({ length: 24 }, (_, hour) => Math.max(0, Number(hourly && hourly[hour]) || 0));
  let cumulative = 0;
  return values.map((value, hour) => {
    cumulative += value;
    return { hour, value, cumulative };
  });
}

function formatActivityPeak(buckets) {
  const max = Math.max(...buckets.map(bucket => bucket.value), 0);
  if (!max) return 'Sem respostas hoje';
  const hours = buckets.filter(bucket => bucket.value === max).map(bucket => bucket.hour);
  const shown = hours.slice(0, 3).map(hour => String(hour).padStart(2, '0') + 'h').join(', ');
  const extra = hours.length > 3 ? ' e mais ' + (hours.length - 3) : '';
  return (hours.length > 1 ? 'Picos às ' : 'Pico às ') + shown + extra + ': ' + max + (max === 1 ? ' resposta' : ' respostas');
}

function schedulePanelActivityRefresh(zapId) {
  clearTimeout(panelMidnightTimer);
  panelMidnightTimer = null;
  if (currentPanelZapId == null || String(currentPanelZapId) !== String(zapId)) return;
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  panelMidnightTimer = setTimeout(() => {
    const zap = zapsData.find(item => String(item.id) === String(zapId));
    if (zap && currentPanelZapId != null) renderPanelCharts(zap);
  }, Math.max(1000, midnight - now.getTime() + 1000));
}

async function renderPanelCharts(zap) {
  const zapId = String(zap.id);
  const applyActivity = (activity) => {
    if (currentPanelZapId == null || String(currentPanelZapId) !== zapId) return;
    const hourly = activity && Array.isArray(activity.hourly) ? activity.hourly : new Array(24).fill(0);
    const buckets = buildDailyActivity(hourly);
    const total = buckets.reduce((sum, bucket) => sum + bucket.value, 0);
    const valueEl = document.getElementById('usageValue');
    const peakEl = document.getElementById('usagePeak');
    if (valueEl) valueEl.textContent = total.toLocaleString('pt-BR');
    if (peakEl) peakEl.textContent = formatActivityPeak(buckets);
    drawActivityChart('usageChart', 'usageTooltip', hourly);
  };

  const cached = panelActivityCache.get(zapId);
  if (cached && cached.activity.day === currentLocalDayKey() && Date.now() - cached.fetchedAt < 5000) {
    applyActivity(cached.activity);
    schedulePanelActivityRefresh(zapId);
    return;
  }

  if (!window.electronAPI || typeof window.electronAPI.messageActivity !== 'function') {
    applyActivity({ day: currentLocalDayKey(), hourly: new Array(24).fill(0) });
    schedulePanelActivityRefresh(zapId);
    return;
  }

  let pending = panelActivityPending.get(zapId);
  if (!pending) {
    pending = Promise.resolve(window.electronAPI.messageActivity(zapId)).catch(() => null);
    panelActivityPending.set(zapId, pending);
  }
  try {
    const activity = await pending;
    if (activity && Array.isArray(activity.hourly)) {
      panelActivityCache.set(zapId, { activity, fetchedAt: Date.now() });
    }
    applyActivity(activity || { day: currentLocalDayKey(), hourly: new Array(24).fill(0) });
  } finally {
    if (panelActivityPending.get(zapId) === pending) panelActivityPending.delete(zapId);
    if (currentPanelZapId != null && String(currentPanelZapId) === zapId) schedulePanelActivityRefresh(zapId);
  }
}

// Curva suave (Catmull-Rom -> Bezier) sem ultrapassar a area do grafico
function smoothLinePath(ctx, pts, minY, maxY) {
  if (!pts.length) return;
  const clampY = (y) => Math.min(Math.max(y, minY), maxY);
  const minX = pts[0].x;
  const maxX = pts[pts.length - 1].x;
  const clampX = (x) => Math.min(Math.max(x, minX), maxX);
  ctx.moveTo(pts[0].x, clampY(pts[0].y));
  if (pts.length === 1) return;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || p2;
    ctx.bezierCurveTo(
      clampX(p1.x + (p2.x - p0.x) / 6),
      clampY(p1.y + (p2.y - p0.y) / 6),
      clampX(p2.x - (p3.x - p1.x) / 6),
      clampY(p2.y - (p3.y - p1.y) / 6),
      p2.x,
      clampY(p2.y)
    );
  }
}

function drawActivityChart(canvasId, tooltipId, hourly) {
  const canvas = document.getElementById(canvasId);
  const tooltip = document.getElementById(tooltipId);
  if (!canvas) return;

  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, w, h);

  const pad = { l: 10, r: 14, t: 16, b: 30 };
  const innerW = Math.max(1, w - pad.l - pad.r);
  const innerH = Math.max(1, h - pad.t - pad.b);
  const baseY = pad.t + innerH;
  const buckets = buildDailyActivity(hourly);
  const hasData = buckets.some(bucket => bucket.value > 0);
  const stepX = innerW / (buckets.length - 1);

  ctx.fillStyle = '#777777';
  ctx.font = '8px Inter, sans-serif';
  ctx.textAlign = 'center';
  buckets.forEach((bucket, index) => {
    ctx.fillText(String(bucket.hour).padStart(2, '0') + ':00', pad.l + index * stepX, h - 9);
  });

  if (!hasData) {
    ctx.fillStyle = '#777777';
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Nenhuma resposta da IA hoje', w / 2, pad.t + innerH / 2);
    if (tooltip) tooltip.style.display = 'none';
    canvas.style.cursor = 'default';
    canvas.onmousemove = null;
    canvas.onmouseleave = null;
    return;
  }

  const maxVal = Math.max(...buckets.map(bucket => bucket.value), 1);
  const points = buckets.map((bucket, index) => ({
    x: pad.l + index * stepX,
    y: baseY - (bucket.value / maxVal) * innerH,
    bucket
  }));

  const fill = ctx.createLinearGradient(0, pad.t, 0, baseY);
  fill.addColorStop(0, 'rgba(255,255,255,0.20)');
  fill.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.beginPath();
  smoothLinePath(ctx, points, pad.t, baseY);
  ctx.lineTo(points[points.length - 1].x, baseY);
  ctx.lineTo(points[0].x, baseY);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.beginPath();
  smoothLinePath(ctx, points, pad.t, baseY);
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  canvas.style.cursor = 'crosshair';
  canvas.onmousemove = (event) => {
    const canvasRect = canvas.getBoundingClientRect();
    const mouseX = event.clientX - canvasRect.left;
    let nearest = null;
    let best = Infinity;
    points.forEach((point) => {
      const distance = Math.abs(point.x - mouseX);
      if (distance < best) { best = distance; nearest = point; }
    });
    if (!nearest || best > stepX / 2 + 6 || !tooltip) {
      tooltip.style.display = 'none';
      canvas.style.cursor = 'default';
      return;
    }
    const hour = String(nearest.bucket.hour).padStart(2, '0') + ':00';
    const replies = nearest.bucket.value + (nearest.bucket.value === 1 ? ' resposta' : ' respostas');
    const accumulated = formatCount(nearest.bucket.cumulative, 'resposta acumulada', 'respostas acumuladas');
    tooltip.textContent = hour + ' — ' + replies + ' — ' + accumulated;
    tooltip.style.display = 'block';
    const tooltipWidth = tooltip.offsetWidth || 150;
    tooltip.style.left = (canvas.offsetLeft + Math.min(nearest.x + 10, w - tooltipWidth - 4)) + 'px';
    tooltip.style.top = (canvas.offsetTop + Math.max(nearest.y - 36, 0)) + 'px';
    canvas.style.cursor = 'crosshair';
  };
  canvas.onmouseleave = () => {
    if (tooltip) tooltip.style.display = 'none';
    canvas.style.cursor = 'crosshair';
  };
}

// ============================================
// Panel Providers
// ============================================
function maskApiKey(key) {
  if (!key) return 'Vazia';
  if (key.length <= 12) return key.substring(0, 4) + '...';
  return key.substring(0, 8) + '...' + key.substring(key.length - 4);
}

function renderPanelProviders(zap) {
  const container = document.getElementById('panelProvidersList');
  container.innerHTML = '';

  if (providersData.length === 0) {
    container.innerHTML = '<p style="font-size:12px;color:#999;">Nenhum provedor configurado.</p>';
    return;
  }

  const selectedProviders = zap.providers || [];
  if (!zap.apiKeySelections) zap.apiKeySelections = {};

  providersData.forEach(provider => {
    const isChecked = selectedProviders.includes(provider.id);
    const providerKeys = provider.apiKeys && provider.apiKeys.length
      ? provider.apiKeys
      : (provider.apiKey ? [provider.apiKey] : []);

    const item = document.createElement('div');
    item.className = 'provider-toggle-item';

    let keyControlHtml = '';
    if (providerKeys.length > 1) {
      const selIndex = zap.apiKeySelections[provider.id] != null
        ? zap.apiKeySelections[provider.id]
        : 0;
      const options = providerKeys.map((k, i) => {
        const label = (provider.apiKeyNames && provider.apiKeyNames[i]) || `Chave ${i + 1}`;
        return `<option value="${i}" ${i === selIndex ? 'selected' : ''}>${escapeHtml(label)} · ${maskApiKey(k)}</option>`;
      }).join('');
      keyControlHtml = `
        <div class="provider-key-row">
          <select class="provider-key-select" data-provider="${provider.id}" title="Chave API">
            ${options}
          </select>
        </div>
      `;
    } else if (providerKeys.length === 1) {
      const label = (provider.apiKeyNames && provider.apiKeyNames[0]) || 'Chave 1';
      keyControlHtml = `
        <div class="provider-key-row">
          <span class="provider-key-value" title="Chave API">${escapeHtml(label)} · ${maskApiKey(providerKeys[0])}</span>
        </div>
      `;
    } else {
      keyControlHtml = `
        <div class="provider-key-row">
          <span class="provider-key-empty">Sem chave</span>
        </div>
      `;
    }

    item.innerHTML = `
      <input type="checkbox" data-provider="${provider.id}" ${isChecked ? 'checked' : ''}>
      <div class="provider-toggle-info">
        <div class="provider-toggle-name">${provider.name}</div>
        ${keyControlHtml}
      </div>
    `;
    container.appendChild(item);

    const cb = item.querySelector('input');
    cb.addEventListener('change', () => {
      const z = zapsData.find(x => String(x.id) === String(zap.id));
      if (!z) return;
      if (!z.providers) z.providers = [];
      if (cb.checked) {
        if (!z.providers.includes(provider.id)) z.providers.push(provider.id);
      } else {
        z.providers = z.providers.filter(id => id !== provider.id);
      }
      saveZaps();
      renderPanelModelConfig(z);
    });

    const keySelect = item.querySelector('.provider-key-select');
    if (keySelect) {
      keySelect.addEventListener('change', () => {
        const z = zapsData.find(x => String(x.id) === String(zap.id));
        if (!z) return;
        if (!z.apiKeySelections) z.apiKeySelections = {};
        z.apiKeySelections[provider.id] = parseInt(keySelect.value, 10);
        saveZaps();
      });
      // Prevent checkbox toggle when interacting with select
      keySelect.addEventListener('click', (e) => e.stopPropagation());
    }
  });
}

// ============================================
// Panel Model Config (lista de modelos p/ marcar)
// ============================================
function modelKeyOf(provider, model) {
  return `${provider.id}|${model.id}`;
}

function getPanelModelEntries(zap) {
  const entries = [];
  (zap.providers || []).forEach(pId => {
    const provider = providersData.find(p => p.id === pId);
    if (!provider) return;
    (provider.models || []).forEach(model => {
      entries.push({ provider, model, key: modelKeyOf(provider, model) });
    });
  });
  return entries;
}

function savePanelModelSelection(zapId) {
  const z = zapsData.find(x => String(x.id) === String(zapId));
  if (!z) return;

  const boxes = document.querySelectorAll('#panelModelsList input[type="checkbox"]');
  z.selectedModels = Array.from(boxes)
    .filter(cb => cb.checked)
    .map(cb => cb.dataset.key);
  saveZaps();

  const selectAll = document.getElementById('panelSelectAllModels');
  if (selectAll) {
    selectAll.disabled = boxes.length === 0;
    selectAll.checked = boxes.length > 0 && z.selectedModels.length === boxes.length;
  }
}

function renderPanelModelConfig(zap) {
  const list = document.getElementById('panelModelsList');
  const selectAll = document.getElementById('panelSelectAllModels');
  const autoSwitch = document.getElementById('panelAutoSwitch');
  if (!list) return;

  if (autoSwitch) {
    autoSwitch.checked = zap.autoSwitch !== false;
    autoSwitch.onchange = () => {
      const z = zapsData.find(x => String(x.id) === String(zap.id));
      if (z) { z.autoSwitch = autoSwitch.checked; saveZaps(); }
    };
  }

  const entries = getPanelModelEntries(zap);

  if (entries.length === 0) {
    list.innerHTML = '<p class="panel-models-empty">Selecione pelo menos um provedor para ver os modelos disponíveis.</p>';
    if (selectAll) {
      selectAll.checked = false;
      selectAll.disabled = true;
      selectAll.onchange = null;
    }
    return;
  }

  const available = new Set(entries.map(e => e.key));
  let saved = Array.isArray(zap.selectedModels)
    ? zap.selectedModels.filter(k => available.has(k))
    : null;

  // Migracao: zap.model especifico salvo pelo antigo select
  if (saved === null && zap.model && zap.model !== 'auto' && zap.model.includes('|')) {
    const sep = zap.model.indexOf('|');
    const provName = zap.model.slice(0, sep);
    const modelId = zap.model.slice(sep + 1);
    const prov = providersData.find(p => p.id === provName || p.name === provName);
    const legacyKey = prov ? `${prov.id}|${modelId}` : null;
    if (legacyKey && available.has(legacyKey)) saved = [legacyKey];
  }

  const selected = new Set(saved !== null ? saved : entries.map(e => e.key));

  list.innerHTML = '';
  entries.forEach(entry => {
    const row = document.createElement('div');
    row.className = 'panel-model-item';
    const providerKeys = entry.provider.apiKeys && entry.provider.apiKeys.length
      ? entry.provider.apiKeys
      : (entry.provider.apiKey ? [entry.provider.apiKey] : []);
    const keyIdx = (zap.apiKeySelections && zap.apiKeySelections[entry.provider.id] != null)
      ? zap.apiKeySelections[entry.provider.id]
      : 0;
    const keyLabel = (entry.provider.apiKeyNames && entry.provider.apiKeyNames[keyIdx]) || ('Chave ' + (keyIdx + 1));
    const hasManyKeys = providerKeys.length > 1;
    row.innerHTML = `
      <input type="checkbox" data-key="${entry.key}" ${selected.has(entry.key) ? 'checked' : ''}>
      <div class="panel-model-info">
        <div class="panel-model-name-row">
          <button type="button" class="panel-model-key-btn ${hasManyKeys ? '' : 'single'}" data-provider="${entry.provider.id}" title="${hasManyKeys ? 'Chave: ' + escapeHtml(keyLabel) + ' (clique para alternar)' : 'Uma única chave configurada'}">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>
            </svg>
          </button>
          <span class="panel-model-name">${entry.model.name || entry.model.id}</span>
        </div>
        <span class="panel-model-provider">${entry.provider.name} &middot; ${entry.model.id}</span>
      </div>
      <button type="button" class="panel-test-btn" data-provider="${entry.provider.id}" data-model="${entry.model.id}" title="Testar modelo">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        Testar
      </button>
    `;
    list.appendChild(row);
  });

  list.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', () => savePanelModelSelection(zap.id));
  });

  list.querySelectorAll('.panel-test-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const provider = providersData.find(p => p.id === btn.dataset.provider);
      if (!provider) return;
      const model = (provider.models || []).find(m => m.id === btn.dataset.model);
      if (!model) return;
      openTestChatWith(provider, model);
    });
  });

  // Icone do provedor: alterna entre as chaves de API configuradas
  list.querySelectorAll('.panel-model-key-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const provider = providersData.find(p => p.id === btn.dataset.provider);
      if (!provider) return;
      const keys = provider.apiKeys && provider.apiKeys.length
        ? provider.apiKeys
        : (provider.apiKey ? [provider.apiKey] : []);
      if (keys.length < 2) return;
      const z = zapsData.find(x => String(x.id) === String(zap.id));
      if (!z) return;
      if (!z.apiKeySelections) z.apiKeySelections = {};
      const cur = z.apiKeySelections[provider.id] != null ? z.apiKeySelections[provider.id] : 0;
      z.apiKeySelections[provider.id] = (cur + 1) % keys.length;
      saveZaps();
      renderPanelModelConfig(z);
      renderPanelProviders(z);
    });
  });

  if (selectAll) {
    selectAll.disabled = false;
    selectAll.checked = entries.every(e => selected.has(e.key));
    selectAll.onchange = () => {
      list.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        cb.checked = selectAll.checked;
      });
      savePanelModelSelection(zap.id);
    };
  }
}

// ============================================
// Panel Contacts
// ============================================
// Bloqueios podem estar salvos como JID (@c.us/@s.whatsapp.net/@lid) ou so
// numero (agente). Compara pelos digitos para os dois formatos baterem.
function phoneKeyVariants(value) {
  const n = String(value == null ? '' : value).split('@')[0].split(':')[0].replace(/\D/g, '');
  if (!n) return [];
  const out = [n];
  if (/^55\d{10,13}$/.test(n)) out.push(n.slice(2));
  else if (/^\d{10,11}$/.test(n)) out.push('55' + n);
  return out;
}

function contactKeyMatch(a, b) {
  const va = phoneKeyVariants(a);
  const vb = phoneKeyVariants(b);
  return va.some(x => vb.includes(x));
}

function buildBlockedContactIndex(zap) {
  const index = new Set();
  for (const blocked of (zap && zap.blockedContacts) || []) {
    for (const key of phoneKeyVariants(blocked)) index.add(key);
  }
  return index;
}

function contactAliases(conv) {
  const contact = (conv && conv.contact) || {};
  return [...new Set([conv && conv.chatId, contact.id, contact.number]
    .map((v) => String(v == null ? '' : v).trim()).filter(Boolean))];
}

function contactIsBlocked(zap, conv, blockedIndex) {
  const aliases = contactAliases(conv);
  const index = blockedIndex || buildBlockedContactIndex(zap);
  return aliases.some((alias) => phoneKeyVariants(alias).some((key) => index.has(key)));
}

function setContactAliasesBlocked(zap, aliases, blocked) {
  if (!Array.isArray(zap.blockedContacts)) zap.blockedContacts = [];
  const ids = aliases.map((v) => String(v == null ? '' : v).trim()).filter(Boolean);
  if (blocked) {
    for (const id of ids) {
      if (!zap.blockedContacts.some((saved) => contactKeyMatch(saved, id))) zap.blockedContacts.push(id);
    }
  } else {
    zap.blockedContacts = zap.blockedContacts.filter((saved) => !ids.some((id) => contactKeyMatch(saved, id)));
  }
}

function setContactBlocked(zap, conv, blocked) {
  setContactAliasesBlocked(zap, contactAliases(conv), blocked);
}

function setContactsBlocked(zap, conversations, blocked) {
  if (!Array.isArray(zap.blockedContacts)) zap.blockedContacts = [];
  const valid = (conversations || []).filter((conv) => conv && conv.contact && conv.contact.id);
  if (!blocked) {
    const aliases = new Set();
    for (const conv of valid) {
      for (const alias of contactAliases(conv)) {
        for (const key of phoneKeyVariants(alias)) aliases.add(key);
      }
    }
    zap.blockedContacts = zap.blockedContacts.filter((saved) => !phoneKeyVariants(saved).some((key) => aliases.has(key)));
    return;
  }
  const existing = buildBlockedContactIndex(zap);
  const additions = new Set();
  for (const conv of valid) {
    const aliases = contactAliases(conv);
    const alreadyBlocked = aliases.some((alias) => phoneKeyVariants(alias).some((key) => existing.has(key)));
    if (alreadyBlocked) continue;
    for (const alias of aliases) {
      additions.add(alias);
      for (const key of phoneKeyVariants(alias)) existing.add(key);
    }
  }
  zap.blockedContacts = [...zap.blockedContacts, ...additions];
}

async function loadPanelContacts(zapId) {
  const container = document.getElementById('panelContactsList');
  if (!container) return;
  const renderId = ++panelContactsRenderId;
  const isStale = () => renderId !== panelContactsRenderId || String(currentPanelZapId) !== String(zapId) || !container.isConnected;
  container.innerHTML = '<div class="spinner" style="margin:16px auto;"></div>';

  if (!window.electronAPI) {
    container.innerHTML = '<p style="font-size:12px;color:#999;">API não disponível.</p>';
    return;
  }

  try {
    const conversations = await fetchZapConversations(zapId);
    if (isStale()) return;
    const zap = zapsData.find(z => String(z.id) === String(zapId));
    const contacts = (conversations || []).filter((conv) => conv && conv.contact && conv.contact.id &&
      !conv.contact.id.includes('@g.us') && !conv.contact.id.includes('@newsletter'));

    if (contacts.length === 0) {
      container.innerHTML = '<p style="font-size:12px;color:#999;">Nenhum contato encontrado. Conecte o Zap e receba mensagens.</p>';
      return;
    }

    let blockedIndex = buildBlockedContactIndex(zap);
    container.innerHTML = '';
    container.onchange = (event) => {
      const input = event.target;
      if (!input || !input.matches || !input.matches('input[data-contact-index]')) return;
      const conv = contacts[Number(input.dataset.contactIndex)];
      const z = zapsData.find(x => String(x.id) === String(zapId));
      if (!conv || !z) return;
      setContactBlocked(z, conv, !input.checked);
      blockedIndex = buildBlockedContactIndex(z);
      const item = input.closest('.panel-contact-item');
      const status = item && item.querySelector('.panel-contact-auth');
      if (status) status.textContent = input.checked ? 'Autorizado' : 'Bloqueado';
      saveZaps();
    };

    for (let start = 0; start < contacts.length; start += UI_LIST_BATCH_SIZE) {
      if (isStale()) return;
      let html = '';
      const end = Math.min(start + UI_LIST_BATCH_SIZE, contacts.length);
      for (let index = start; index < end; index++) {
        const conv = contacts[index];
        const isBlocked = contactIsBlocked(zap, conv, blockedIndex);
        const name = escapeHtml(conv.contact.name || 'Sem nome');
        const number = escapeHtml(conv.contact.number || '');
        html += `
          <div class="panel-contact-item">
            <input type="checkbox" data-contact-index="${index}" ${!isBlocked ? 'checked' : ''}>
            <div class="panel-contact-avatar"></div>
            <div class="panel-contact-info">
              <div class="panel-contact-name">${name}</div>
              <div class="panel-contact-number">${number}</div>
            </div>
            <div class="panel-contact-auth">${!isBlocked ? 'Autorizado' : 'Bloqueado'}</div>
          </div>`;
      }
      container.insertAdjacentHTML('beforeend', html);
      await yieldToUI();
    }
  } catch (err) {
    if (!isStale()) container.innerHTML = `<p style="font-size:12px;color:#dc2626;">Erro: ${escapeHtml(err.message)}</p>`;
  }
}

// ============================================
// Pagina Contatos
// ============================================
function renderContactsPage() {
  const container = document.getElementById('contactsZapsList');
  if (!container) return;

  container.innerHTML = '';

  if (zapsData.length === 0) {
    container.innerHTML = '<p class="empty-hint">Nenhum Zap criado ainda.</p>';
    return;
  }

  zapsData.forEach(zap => {
    const item = document.createElement('div');
    item.className = 'contact-zap-item';
    item.innerHTML = `
      <div class="contact-zap-card">
        <div class="contact-zap-info">
          <div class="contact-zap-name">${escapeHtml(zap.name)}</div>
          <div class="contact-zap-phone">${escapeHtml(zap.phone || '')}</div>
        </div>
        <button class="contact-zap-lock-btn" data-zap="${zap.id}" title="Desativar todos os contatos">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
          </svg>
        </button>
        <span class="contact-zap-chevron">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="9 18 15 12 9 6"/>
          </svg>
        </span>
      </div>
      <div class="contact-zap-contacts"><div class="spinner" style="margin:14px auto;"></div></div>
    `;
    container.appendChild(item);

    item.querySelector('.contact-zap-card').addEventListener('click', () => {
      item.classList.toggle('collapsed');
    });

    item.querySelector('.contact-zap-lock-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      const z = zapsData.find(x => String(x.id) === String(zap.id));
      if (!z) return;
      if (!z.blockedContacts) z.blockedContacts = [];
      try {
        const conversations = await fetchZapConversations(zap.id);
        const contacts = (conversations || []).filter(c => c && c.contact && c.contact.id && !c.contact.id.includes('@g.us'));
        setContactsBlocked(z, contacts, true);
        saveZaps();
        await loadContactsForZap(z, item.querySelector('.contact-zap-contacts'));
        clearTimeout(item.contactCheckboxTimer);
        item.classList.add('show-contact-checkboxes');
        item.contactCheckboxTimer = setTimeout(() => item.classList.remove('show-contact-checkboxes'), 4000);
        showAppAlert('Todos os contatos do Zap "' + zap.name + '" foram desativados!');
      } catch (err) {
        showAppAlert('Erro ao desativar: ' + err.message);
      }
    });

    loadContactsForZap(zap, item.querySelector('.contact-zap-contacts'));
  });

  filterContactsDOM();
}

// Esconde zaps/contatos que nao batem com a busca ativa
function filterContactsDOM() {
  const container = document.getElementById('contactsZapsList');
  if (!container) return;

  const items = container.querySelectorAll('.contact-zap-item');

  if (!globalSearchQuery) {
    items.forEach(item => { item.style.display = ''; });
    return;
  }

  items.forEach(item => {
    const name = item.querySelector('.contact-zap-name');
    const phone = item.querySelector('.contact-zap-phone');
    const zapMatch = searchMatches(name ? name.textContent : '', globalSearchQuery)
      || searchMatches(phone ? phone.textContent : '', globalSearchQuery);

    let rowMatch = false;
    item.querySelectorAll('.contact-row').forEach(row => {
      const match = zapMatch || searchMatches(row.dataset.search || '', globalSearchQuery);
      row.style.display = match ? '' : 'none';
      if (match) rowMatch = true;
    });

    item.style.display = (zapMatch || rowMatch) ? '' : 'none';
    if (zapMatch || rowMatch) item.classList.remove('collapsed');
  });
}

async function loadContactsForZap(zap, container) {
  if (!container) return;
  const renderId = (contactListRenderTokens.get(container) || 0) + 1;
  contactListRenderTokens.set(container, renderId);
  const isStale = () => renderId !== contactListRenderTokens.get(container) || !container.isConnected;

  if (!window.electronAPI) {
    container.innerHTML = '<p class="empty-hint">API não disponível.</p>';
    filterContactsDOM();
    return;
  }

  try {
    const conversations = await fetchZapConversations(zap.id);
    if (isStale()) return;
    const contacts = (conversations || []).filter(c =>
      c && c.contact && c.contact.id &&
      !c.contact.id.includes('@g.us') &&
      !c.contact.id.includes('@newsletter')
    );

    if (contacts.length === 0) {
      container.innerHTML = '<p class="empty-hint">Nenhum contato encontrado. Conecte o Zap e receba mensagens.</p>';
      return;
    }

    let blockedIndex = buildBlockedContactIndex(zap);
    container.innerHTML = '';
    container.onclick = (event) => {
      const button = event.target.closest && event.target.closest('.contact-chat-btn');
      if (!button || !container.contains(button)) return;
      const conv = contacts[Number(button.dataset.contactIndex)];
      if (conv) openContactChat(zap.id, conv.contact.id);
    };
    container.onchange = (event) => {
      const input = event.target;
      if (!input || !input.matches || !input.matches('input[data-contact-index]')) return;
      const conv = contacts[Number(input.dataset.contactIndex)];
      const z = zapsData.find(x => String(x.id) === String(zap.id));
      if (!conv || !z) return;
      setContactBlocked(z, conv, !input.checked);
      blockedIndex = buildBlockedContactIndex(z);
      saveZaps();
    };

    for (let start = 0; start < contacts.length; start += UI_LIST_BATCH_SIZE) {
      if (isStale()) return;
      let html = '';
      const end = Math.min(start + UI_LIST_BATCH_SIZE, contacts.length);
      for (let index = start; index < end; index++) {
        const conv = contacts[index];
        const isBlocked = contactIsBlocked(zap, conv, blockedIndex);
        const rawName = conv.contact.name || 'Sem nome';
        const rawNumber = conv.contact.number || '';
        const name = escapeHtml(rawName);
        const number = escapeHtml(rawNumber);
        const search = escapeHtml(`${rawName} ${rawNumber}`.toLowerCase());
        html += `
          <div class="contact-row" data-contact-index="${index}" data-search="${search}">
            <div class="contact-row-info">
              <span class="contact-row-name">${name}</span>
              <span class="contact-row-number">${number}</span>
            </div>
            <div class="contact-row-actions">
              <button type="button" class="contact-chat-btn" data-contact-index="${index}" title="Conversar"></button>
              <input type="checkbox" class="contact-ai-check" data-contact-index="${index}" title="A IA tem acesso para responder" ${!isBlocked ? 'checked' : ''}>
            </div>
          </div>`;
      }
      container.insertAdjacentHTML('beforeend', html);
      await yieldToUI();
    }
  } catch (err) {
    if (!isStale()) container.innerHTML = `<p class="empty-hint" style="color:#dc2626;">Erro: ${escapeHtml(err.message)}</p>`;
  } finally {
    if (!isStale()) filterContactsDOM();
  }
}

let billingRequestId = 0;

function billingStatusMeta(status) {
  const labels = {
    paid: ['Pago', 'paid'],
    pending: ['A vencer', 'pending'],
    grace: ['Em carência', 'grace'],
    overdue: ['Em atraso', 'overdue'],
    cancelled: ['Cancelado', 'cancelled'],
    own_use: ['Desativada', 'pending'],
    no_plan: ['Sem assinatura', 'pending']
  };
  const item = labels[status] || [status || 'Indefinido', 'pending'];
  return { label: item[0], className: item[1] };
}

function formatBillingDate(value, withTime = false) {
  if (!value) return '--';
  const raw = String(value);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T12:00:00`) : new Date(raw);
  if (Number.isNaN(date.getTime())) return '--';
  return (withTime ? BILLING_DATETIME_FORMATTER : SHORT_DATE_FORMATTER).format(date);
}

function formatBillingPeriod(period) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  return match ? `${match[2]}/${match[1]}` : String(period || '--');
}

function formatBillingMoney(amountCents, currency = 'BRL') {
  const value = Number(amountCents || 0) / 100;
  try {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency }).format(value);
  } catch (_) {
    return `R$ ${value.toFixed(2)}`;
  }
}

function formatCount(value, singular, plural) {
  const count = Number(value) || 0;
  return `${count} ${count === 1 ? singular : plural}`;
}

async function loadBillingOverview() {
  const request = ++billingRequestId;
  if (!window.electronAPI || !window.electronAPI.billingOverview) {
    billingOverview = { error: 'API de assinaturas indisponível.' };
    renderBillingPage();
    return;
  }
  try {
    const result = await window.electronAPI.billingOverview();
    if (request !== billingRequestId) return;
    if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao carregar assinaturas');
    if (Array.isArray(result.subscriptions)) {
      result.subscriptions = result.subscriptions.map((item) => ({
        ...item,
        billing: normalizeBillingDetail(item.billing, item.zap)
      }));
    } else if (Array.isArray(result.items)) {
      result.subscriptions = result.items
        .filter((item) => !['no_plan', 'own_use'].includes(item.status))
        .map((item) => {
          const zap = zapsData.find((entry) => String(entry.id) === String(item.zapId)) || { id: item.zapId, name: item.name, phone: '' };
          return { zap, billing: normalizeBillingDetail({ ...item, enabled: true }, zap) };
        });
    }
    if (!result.totals && Array.isArray(result.subscriptions)) {
      result.totals = {
        active: result.subscriptions.filter((item) => item.billing.active).length,
        grace: result.subscriptions.filter((item) => item.billing.status === 'grace').length,
        overdue: result.subscriptions.filter((item) => item.billing.status === 'overdue').length,
        amountDueCents: result.subscriptions.reduce((sum, item) => sum + Number(item.billing.arrearsAmountCents || 0), 0)
      };
    }
    billingOverview = result;
    renderBillingPage();
  } catch (error) {
    if (request !== billingRequestId) return;
    billingOverview = { error: error.message || String(error) };
    renderBillingPage();
  }
}

const BILLING_ACTION_ICONS = {
  pay: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>',
  extend: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><line x1="16" y1="3" x2="16" y2="7"/><line x1="8" y1="3" x2="8" y2="7"/><line x1="3" y1="11" x2="21" y2="11"/><path d="m9 16 2 2 4-4"/></svg>',
  cancel: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 8 8 8M16 8l-8 8"/></svg>'
};

function billingInvoiceHtml(invoice, payments) {
  const status = billingStatusMeta(invoice.status);
  const payment = payments.find((item) => item.period === invoice.period) || null;
  const extensions = Array.isArray(invoice.extensions) ? invoice.extensions : [];
  const actions = [];
  if (!invoice.paid && !invoice.cancelled && invoice.payable) {
    const period = escapeHtml(formatBillingPeriod(invoice.period));
    actions.push(`<button type="button" class="billing-invoice-action billing-pay-btn" data-period="${escapeHtml(invoice.period)}" title="Pagar fatura ${period}" aria-label="Pagar fatura ${period}">${BILLING_ACTION_ICONS.pay}</button>`);
    actions.push(`<button type="button" class="billing-invoice-action billing-extend-btn" data-period="${escapeHtml(invoice.period)}" title="Prorrogar fatura ${period}" aria-label="Prorrogar fatura ${period}">${BILLING_ACTION_ICONS.extend}</button>`);
    actions.push(`<button type="button" class="billing-invoice-action billing-cancel-btn" data-period="${escapeHtml(invoice.period)}" title="Cancelar pagamento de ${period}" aria-label="Cancelar pagamento de ${period}">${BILLING_ACTION_ICONS.cancel}</button>`);
  }
  const cancellationReason = invoice.cancellation && invoice.cancellation.reason;
  return `
    <div class="billing-invoice ${invoice.paid ? 'is-paid' : ''} ${invoice.cancelled ? 'is-cancelled' : ''}">
      <div class="billing-invoice-main">
        <div class="billing-invoice-top">
          <strong class="billing-invoice-period">${escapeHtml(formatBillingPeriod(invoice.period))}</strong>
          <span class="billing-status-badge billing-status-${status.className}">${status.label}</span>
        </div>
        <div class="billing-invoice-dates">
          <span>Vencimento: <strong>${escapeHtml(formatBillingDate(invoice.dueDate))}</strong></span>
          ${invoice.paid
            ? `<span class="billing-paid-label">Pagamento realizado em ${escapeHtml(formatBillingDate(payment && payment.paidAt, true))}</span>`
            : invoice.cancelled
              ? `<span class="billing-cancelled-label">Pagamento cancelado em ${escapeHtml(formatBillingDate(invoice.cancelledAt, true))}${cancellationReason ? ` — ${escapeHtml(cancellationReason)}` : ''}</span>`
              : `<span>Carência até: <strong>${escapeHtml(formatBillingDate(invoice.graceEndsAt))}</strong></span>`}
          ${invoice.status === 'overdue' ? `<span class="billing-overdue-days">${formatCount(invoice.daysOverdue, 'dia', 'dias')} de atraso</span>` : ''}
        </div>
        ${extensions.length ? `<div class="billing-invoice-extensions">${extensions.map((extension) => `<span>Prorrogado em ${escapeHtml(formatBillingDate(extension.createdAt, true))}: +${formatCount(extension.days, 'dia', 'dias')}, até ${escapeHtml(formatBillingDate(extension.newGraceEndsAt))}${extension.reason ? ` — ${escapeHtml(extension.reason)}` : ''}</span>`).join('')}</div>` : ''}
      </div>
      <div class="billing-invoice-side">
        <strong class="billing-invoice-amount">${escapeHtml(formatBillingMoney(invoice.amountCents, invoice.currency))}</strong>
        ${actions.length ? `<div class="billing-invoice-actions">${actions.join('')}</div>` : ''}
      </div>
    </div>
  `;
}

function billingCardHtml(item) {
  const { zap, billing } = item;
  const id = String(zap.id);
  const expanded = billingExpandedIds.has(id);
  const status = billingStatusMeta(billing.status);
  const payments = Array.isArray(billing.payments) ? billing.payments : [];
  const invoices = Array.isArray(billing.invoices) ? billing.invoices.slice().sort((a, b) => String(a.period).localeCompare(String(b.period))) : [];
  const dueText = billing.nextDueDate ? `Próximo vencimento: ${formatBillingDate(billing.nextDueDate)}` : 'Sem vencimento definido';
  return `
    <div class="billing-zap-item ${expanded ? '' : 'collapsed'}" data-billing-zap="${escapeHtml(id)}">
      <div class="billing-zap-card" role="button" tabindex="0" aria-expanded="${expanded}">
        <div class="billing-zap-info">
          <div class="billing-zap-name-line">
            <strong class="billing-zap-name">${escapeHtml(zap.name || id)}</strong>
            <span class="billing-status-badge billing-status-${status.className}">${status.label}</span>
          </div>
          <div class="billing-zap-meta">${escapeHtml(dueText)}</div>
        </div>
        <div class="billing-zap-card-right">
          <div class="billing-zap-amount">${escapeHtml(formatBillingMoney(billing.monthlyAmount * 100, billing.currency))}<span>/mês</span></div>
          <span class="billing-zap-chevron">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 15 12 9 18 15"/></svg>
          </span>
        </div>
      </div>
      <div class="billing-zap-details">
        <form class="billing-plan-form" data-zap="${escapeHtml(id)}">
          <div class="billing-section-heading">
            <h3>Configuração da assinatura</h3>
            <button type="submit" class="btn btn-primary btn-sm">Salvar</button>
          </div>
          <div class="billing-plan-fields">
            <label>Dia de vencimento<input type="number" name="dueDay" min="1" max="31" value="${Number(billing.dueDay || 1)}" required></label>
            <label>Carência (dias)<input type="number" name="graceDays" min="0" max="365" value="${Number(billing.graceDays == null ? 3 : billing.graceDays)}" required></label>
            <label>Valor mensal<input type="number" name="monthlyAmount" min="0" step="0.01" value="${Number(billing.monthlyAmount == null ? 349 : billing.monthlyAmount).toFixed(2)}" required></label>
          </div>
        </form>

        <section class="billing-detail-section">
          <div class="billing-section-heading"><h3>Faturas mensais</h3></div>
          <div class="billing-invoices">${invoices.length ? invoices.map((invoice) => billingInvoiceHtml(invoice, payments)).join('') : '<p class="billing-empty-hint">Nenhuma fatura gerada ainda.</p>'}</div>
        </section>

        <section class="billing-detail-section">
          <div class="billing-section-heading"><h3>Histórico de pagamentos</h3></div>
          <div class="billing-payment-history">
            ${payments.length ? payments.map((payment) => `
              <div class="billing-history-row">
                <div class="billing-history-info">
                  <strong>Pagamento realizado</strong>
                  <span>${escapeHtml(formatBillingPeriod(payment.period))} — ${escapeHtml(formatBillingDate(payment.paidAt, true))}</span>
                  <span>${escapeHtml(formatBillingMoney(payment.amountCents, payment.currency))}${payment.note ? ` — ${escapeHtml(payment.note)}` : ''}</span>
                </div>
                ${payment.signature ? `<img class="billing-history-signature" src="${escapeHtml(payment.signature)}" alt="Assinatura do pagamento de ${escapeHtml(formatBillingPeriod(payment.period))}">` : '<span class="billing-empty-hint">Assinatura não disponível</span>'}
              </div>
            `).join('') : '<p class="billing-empty-hint">Nenhum pagamento realizado.</p>'}
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderBillingPage() {
  const container = document.getElementById('billingList');
  if (!container) return;
  if (!billingOverview) {
    container.innerHTML = '<div class="spinner" style="margin:36px auto;"></div>';
    return;
  }
  if (billingOverview.error) {
    container.innerHTML = `<div class="billing-error-box">${escapeHtml(billingOverview.error)}<button type="button" class="btn btn-outline btn-sm" id="retryBillingBtn">Tentar novamente</button></div>`;
    const retry = document.getElementById('retryBillingBtn');
    if (retry) retry.onclick = loadBillingOverview;
    return;
  }
  const subscriptions = Array.isArray(billingOverview.subscriptions) ? billingOverview.subscriptions : [];
  if (!subscriptions.length) {
    container.innerHTML = '<div class="billing-empty-message"><strong>Nenhuma assinatura ativa</strong><p>Ative a assinatura no painel de um Zap para começar a acompanhar os pagamentos.</p></div>';
    return;
  }
  let visibleSubscriptions = billingExpandedIds.size
    ? subscriptions.filter((item) => billingExpandedIds.has(String(item.zap.id)))
    : subscriptions;
  if (!visibleSubscriptions.length) {
    billingExpandedIds.clear();
    visibleSubscriptions = subscriptions;
  }
  container.innerHTML = visibleSubscriptions.map(billingCardHtml).join('');
  container.querySelectorAll('.billing-zap-item').forEach((card) => {
    const id = card.dataset.billingZap;
    const header = card.querySelector('.billing-zap-card');
    const toggle = () => {
      if (billingExpandedIds.has(id)) billingExpandedIds.delete(id);
      else {
        billingExpandedIds.clear();
        billingExpandedIds.add(id);
      }
      renderBillingPage();
    };
    header.addEventListener('click', toggle);
    header.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    const form = card.querySelector('.billing-plan-form');
    if (form) form.onsubmit = async (event) => {
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await saveBillingPlan(id, {
          enabled: true,
          dueDay: Number(form.elements.dueDay.value),
          graceDays: Number(form.elements.graceDays.value),
          monthlyAmount: Number(form.elements.monthlyAmount.value)
        });
      } catch (error) {
        showAppAlert('Não foi possível salvar a assinatura: ' + (error.message || String(error)));
        button.disabled = false;
      }
    };
    card.querySelectorAll('.billing-pay-btn').forEach((button) => {
      button.onclick = () => openBillingPaymentModal(id, button.dataset.period);
    });
    card.querySelectorAll('.billing-extend-btn').forEach((button) => {
      button.onclick = () => openBillingExtensionModal(id, button.dataset.period);
    });
    card.querySelectorAll('.billing-cancel-btn').forEach((button) => {
      button.onclick = () => cancelMonthlyBillingPayment(id, button.dataset.period, button);
    });
  });
  filterBillingDOM();
  if (billingFocusZapId) {
    const id = billingFocusZapId;
    billingFocusZapId = null;
    requestAnimationFrame(() => {
      const card = container.querySelector(`[data-billing-zap="${CSS.escape(id)}"]`);
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

function filterBillingDOM() {
  const container = document.getElementById('billingList');
  if (!container || !billingOverview || billingOverview.error) return;
  container.querySelectorAll('.billing-zap-item').forEach((card) => {
    card.style.display = !globalSearchQuery || searchMatches(card.textContent, globalSearchQuery) ? '' : 'none';
  });
}

async function saveBillingPlan(zapId, data) {
  if (!window.electronAPI || !window.electronAPI.billingSave) throw new Error('API de assinatura indisponível');
  const result = await window.electronAPI.billingSave(String(zapId), data);
  if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao salvar assinatura');
  const zap = zapsData.find((item) => String(item.id) === String(zapId));
  if (zap) {
    zap.billingPlan = result.billingPlan;
    try { localStorage.setItem('linknozap_zaps', JSON.stringify(zapsData)); } catch (_) {}
  }
  const normalizedBilling = normalizeBillingDetail(result.billing, zap);
  if (billingOverview && Array.isArray(billingOverview.subscriptions)) {
    const item = billingOverview.subscriptions.find((entry) => String(entry.zap.id) === String(zapId));
    if (item && normalizedBilling) {
      item.billing = normalizedBilling;
      if (zap) item.zap.billingPlan = result.billingPlan;
    }
  }
  renderBillingPage();
  return result;
}

async function cancelMonthlyBillingPayment(zapId, period, button) {
  const item = findBillingItem(zapId);
  const invoice = item && item.billing.invoices.find((entry) => entry.period === period);
  if (!item || !invoice || invoice.paid || invoice.cancelled) return;
  const periodLabel = formatBillingPeriod(period);
  if (!(await confirmAppAction(`Cancelar o pagamento de ${periodLabel}? O mês será isento, não gerará atraso ou bloqueio e o sistema passará para o próximo mês.`, { danger: true }))) return;
  if (!window.electronAPI || !window.electronAPI.billingCancel) {
    showAppAlert('API de cancelamento indisponível.');
    return;
  }
  if (button) button.disabled = true;
  try {
    const result = await window.electronAPI.billingCancel(String(zapId), period, 'Cancelamento manual do pagamento mensal');
    if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao cancelar pagamento');
    await loadBillingOverview();
  } catch (error) {
    showAppAlert('Não foi possível cancelar o pagamento: ' + (error.message || String(error)));
    if (button) button.disabled = false;
  }
}

function findBillingItem(zapId) {
  if (!billingOverview || !Array.isArray(billingOverview.subscriptions)) return null;
  return billingOverview.subscriptions.find((item) => String(item.zap.id) === String(zapId)) || null;
}

function updateBillingPaymentButton() {
  const button = document.getElementById('confirmBillingPayment');
  const checkbox = document.getElementById('billingPaymentConfirm');
  const modal = document.getElementById('billingPaymentModal');
  if (!button || !checkbox) return;
  button.disabled = !billingSignatureHasInk || !checkbox.checked || !pendingBillingPayment || (modal && modal.dataset.busy === '1');
}

function clearBillingSignature() {
  const canvas = document.getElementById('billingSignatureCanvas');
  const placeholder = document.getElementById('billingSignaturePlaceholder');
  if (!canvas) return;
  const context = canvas.getContext('2d');
  context.save();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.restore();
  billingSignatureHasInk = false;
  billingSignatureDrawing = false;
  if (placeholder) placeholder.style.display = '';
  updateBillingPaymentButton();
}

function setupBillingSignatureCanvas() {
  const canvas = document.getElementById('billingSignatureCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const ratio = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  canvas.width = Math.max(1, Math.round(rect.width * ratio));
  canvas.height = Math.max(1, Math.round(rect.height * ratio));
  const context = canvas.getContext('2d');
  context.lineWidth = 2.4 * ratio;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = '#111111';
  const point = (event) => {
    const bounds = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) * canvas.width / bounds.width,
      y: (event.clientY - bounds.top) * canvas.height / bounds.height
    };
  };
  canvas.onpointerdown = (event) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    billingSignatureDrawing = true;
    billingSignatureHasInk = true;
    const position = point(event);
    context.beginPath();
    context.moveTo(position.x, position.y);
    context.lineTo(position.x + 0.1, position.y + 0.1);
    context.stroke();
    try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
    document.getElementById('billingSignaturePlaceholder').style.display = 'none';
    updateBillingPaymentButton();
  };
  canvas.onpointermove = (event) => {
    if (!billingSignatureDrawing) return;
    event.preventDefault();
    const position = point(event);
    context.lineTo(position.x, position.y);
    context.stroke();
  };
  const finish = (event) => {
    billingSignatureDrawing = false;
    try { if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId); } catch (_) {}
  };
  canvas.onpointerup = finish;
  canvas.onpointercancel = finish;
}

function openBillingPaymentModal(zapId, period) {
  const item = findBillingItem(zapId);
  const invoice = item && item.billing.invoices.find((entry) => entry.period === period);
  if (!item || !invoice) return;
  if (!invoice.payable || invoice.paid) {
    showAppAlert(invoice && invoice.paid ? 'Esta fatura já foi paga.' : 'O pagamento só pode ser confirmado a partir de 5 dias antes do vencimento.');
    return;
  }
  pendingBillingPayment = { zapId: String(zapId), period, invoice };
  document.getElementById('billingPaymentTitle').textContent = `Confirmar pagamento — ${item.zap.name}`;
  document.getElementById('billingPaymentSubtitle').textContent = 'O registro será permanente e incluirá a assinatura desenhada.';
  document.getElementById('billingPaymentPeriod').textContent = formatBillingPeriod(period);
  document.getElementById('billingPaymentDue').textContent = formatBillingDate(invoice.dueDate);
  document.getElementById('billingPaymentAmount').textContent = formatBillingMoney(invoice.amountCents, invoice.currency);
  document.getElementById('billingPaymentConfirm').checked = false;
  document.getElementById('billingPaymentStatus').textContent = '';
  document.getElementById('billingPaymentStatus').classList.remove('error');
  const modal = document.getElementById('billingPaymentModal');
  delete modal.dataset.busy;
  modal.classList.add('active');
  clearBillingSignature();
  requestAnimationFrame(setupBillingSignatureCanvas);
  updateBillingPaymentButton();
}

function setBillingPaymentBusy(busy) {
  const modal = document.getElementById('billingPaymentModal');
  if (!modal) return;
  if (busy) modal.dataset.busy = '1';
  else delete modal.dataset.busy;
  modal.classList.toggle('is-busy', busy);
  ['closeBillingPaymentModal', 'cancelBillingPayment', 'clearBillingSignature', 'billingPaymentConfirm'].forEach((id) => {
    const element = document.getElementById(id);
    if (element) element.disabled = busy;
  });
  updateBillingPaymentButton();
}

function closeBillingPaymentModal() {
  const modal = document.getElementById('billingPaymentModal');
  if (!modal || modal.dataset.busy === '1') return;
  modal.classList.remove('active');
  pendingBillingPayment = null;
  billingSignatureDrawing = false;
  billingSignatureHasInk = false;
}

async function confirmBillingPayment() {
  if (!pendingBillingPayment || !billingSignatureHasInk) return;
  const checkbox = document.getElementById('billingPaymentConfirm');
  if (!checkbox.checked) return;
  const canvas = document.getElementById('billingSignatureCanvas');
  const status = document.getElementById('billingPaymentStatus');
  setBillingPaymentBusy(true);
  status.textContent = 'Registrando pagamento...';
  status.classList.remove('error');
  try {
    const result = await window.electronAPI.billingPay(pendingBillingPayment.zapId, pendingBillingPayment.period, canvas.toDataURL('image/png'));
    if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao registrar pagamento');
    setBillingPaymentBusy(false);
    document.getElementById('billingPaymentModal').classList.remove('active');
    pendingBillingPayment = null;
    await loadBillingOverview();
  } catch (error) {
    status.textContent = error.message || String(error);
    status.classList.add('error');
    setBillingPaymentBusy(false);
  }
}

function updateBillingExtensionPreview() {
  if (!pendingBillingExtension) return;
  const days = Number(document.getElementById('billingExtensionDays').value);
  const preview = document.getElementById('billingExtensionPreview');
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    preview.textContent = 'Informe entre 1 e 365 dias.';
    return;
  }
  const next = new Date(Date.parse(pendingBillingExtension.invoice.graceEndsAt) + days * 24 * 60 * 60 * 1000);
  preview.textContent = `Nova carência: ${formatBillingDate(next.toISOString())} (${formatCount(days, 'dia adicional', 'dias adicionais')}).`;
}

function openBillingExtensionModal(zapId, period) {
  const item = findBillingItem(zapId);
  const invoice = item && item.billing.invoices.find((entry) => entry.period === period);
  if (!item || !invoice || invoice.paid) return;
  const requestId = window.crypto && typeof window.crypto.randomUUID === 'function'
    ? window.crypto.randomUUID()
    : `ext-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  pendingBillingExtension = { zapId: String(zapId), period, invoice, requestId };
  document.getElementById('billingExtensionSubtitle').textContent = `${item.zap.name} — fatura ${formatBillingPeriod(period)}`;
  document.getElementById('billingExtensionDays').value = '5';
  document.getElementById('billingExtensionReason').value = '';
  document.getElementById('billingExtensionStatus').textContent = '';
  document.getElementById('billingExtensionStatus').classList.remove('error');
  const modal = document.getElementById('billingExtensionModal');
  delete modal.dataset.busy;
  modal.classList.remove('is-busy');
  ['confirmBillingExtension', 'cancelBillingExtension', 'closeBillingExtensionModal'].forEach((id) => { document.getElementById(id).disabled = false; });
  modal.classList.add('active');
  updateBillingExtensionPreview();
}

function closeBillingExtensionModal() {
  const modal = document.getElementById('billingExtensionModal');
  if (!modal || modal.dataset.busy === '1') return;
  modal.classList.remove('active');
  pendingBillingExtension = null;
}

async function confirmBillingExtension() {
  if (!pendingBillingExtension) return;
  const days = Number(document.getElementById('billingExtensionDays').value);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    document.getElementById('billingExtensionStatus').textContent = 'Informe entre 1 e 365 dias.';
    return;
  }
  const modal = document.getElementById('billingExtensionModal');
  const status = document.getElementById('billingExtensionStatus');
  modal.dataset.busy = '1';
  modal.classList.add('is-busy');
  document.getElementById('confirmBillingExtension').disabled = true;
  document.getElementById('cancelBillingExtension').disabled = true;
  document.getElementById('closeBillingExtensionModal').disabled = true;
  status.textContent = 'Salvando prorrogação...';
  status.classList.remove('error');
  try {
    const result = await window.electronAPI.billingExtend(
      pendingBillingExtension.zapId,
      pendingBillingExtension.period,
      days,
      document.getElementById('billingExtensionReason').value,
      pendingBillingExtension.requestId
    );
    if (!result || result.ok === false) throw new Error((result && result.error) || 'falha ao prorrogar');
    delete modal.dataset.busy;
    modal.classList.remove('active', 'is-busy');
    pendingBillingExtension = null;
    await loadBillingOverview();
  } catch (error) {
    status.textContent = error.message || String(error);
    status.classList.add('error');
    delete modal.dataset.busy;
    modal.classList.remove('is-busy');
    document.getElementById('confirmBillingExtension').disabled = false;
    document.getElementById('cancelBillingExtension').disabled = false;
    document.getElementById('closeBillingExtensionModal').disabled = false;
  }
}

function initBillingPage() {
  setInterval(() => {
    if (getActivePageId() !== 'assinaturas') return;
    if (document.querySelector('#billingPaymentModal.active, #billingExtensionModal.active')) return;
    const active = document.activeElement;
    const list = document.getElementById('billingList');
    if (active && list && list.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(active.tagName)) return;
    loadBillingOverview().catch(() => {});
  }, 5000);
  const paymentModal = document.getElementById('billingPaymentModal');
  const extensionModal = document.getElementById('billingExtensionModal');
  document.getElementById('closeBillingPaymentModal').onclick = closeBillingPaymentModal;
  document.getElementById('cancelBillingPayment').onclick = closeBillingPaymentModal;
  document.getElementById('clearBillingSignature').onclick = clearBillingSignature;
  document.getElementById('confirmBillingPayment').onclick = confirmBillingPayment;
  document.getElementById('billingPaymentConfirm').onchange = updateBillingPaymentButton;
  if (paymentModal) paymentModal.onclick = (event) => { if (event.target === paymentModal) closeBillingPaymentModal(); };
  document.getElementById('closeBillingExtensionModal').onclick = closeBillingExtensionModal;
  document.getElementById('cancelBillingExtension').onclick = closeBillingExtensionModal;
  document.getElementById('confirmBillingExtension').onclick = confirmBillingExtension;
  document.getElementById('billingExtensionDays').oninput = updateBillingExtensionPreview;
  if (extensionModal) extensionModal.onclick = (event) => { if (event.target === extensionModal) closeBillingExtensionModal(); };
}

async function openContactChat(zapId, contactId) {
  navigateTo('conversas');
  updateZapSelector();

  const selector = document.getElementById('zapSelector');
  if (selector) selector.value = String(zapId);
  conversationZapId = String(zapId);

  try {
    const conversations = await fetchZapConversations(zapId);
    renderConversations(conversations, zapId);
    const conv = (conversations || []).find(c => c.contact && c.contact.id === contactId);
    if (conv) await openChat(zapId, conv);
  } catch (err) {
    console.error('Erro ao abrir conversa:', err);
  }
}

async function openZapContactsModal(zapId, zapName) {
  const modal = document.getElementById('zapContactsModal');
  const listContainer = document.getElementById('zapContactsList');
  if (!modal || !listContainer) return;
  const renderId = ++zapContactsModalRenderId;
  const isStale = () => renderId !== zapContactsModalRenderId || !modal.classList.contains('active');
  let modalContacts = [];

  document.getElementById('zapContactsModalTitle').textContent = `Contatos — ${zapName}`;

  const btnLock = document.getElementById('lockAllContactsBtn');
  if (btnLock) {
    btnLock.onclick = () => {
      const zap = zapsData.find(z => String(z.id) === String(zapId));
      if (!zap) return;
      const before = buildBlockedContactIndex(zap);
      let added = 0;
      for (const conv of modalContacts) {
        if (contactIsBlocked(zap, conv, before)) continue;
        added++;
        for (const alias of contactAliases(conv)) {
          for (const key of phoneKeyVariants(alias)) before.add(key);
        }
      }
      setContactsBlocked(zap, modalContacts, true);
      listContainer.querySelectorAll('.contact-auth-checkbox').forEach(cb => { cb.checked = false; });
      saveZaps();
      showAppAlert('Todos os contatos foram desativados (' + added + ' desativados).');
    };
  }

  modal.classList.add('active');
  listContainer.innerHTML = '<div class="spinner" style="margin: 20px auto;"></div>';

  try {
    const conversations = await fetchZapConversations(zapId);
    if (isStale()) return;
    const zap = zapsData.find(z => String(z.id) === String(zapId));
    modalContacts = (conversations || []).filter((conv) => conv && conv.contact && conv.contact.id &&
      !conv.contact.id.includes('@g.us'));

    if (modalContacts.length === 0) {
      listContainer.innerHTML = '<p style="text-align:center; padding: 20px; color:#666;">Nenhum contato encontrado para este Zap.</p>';
      return;
    }

    let blockedIndex = buildBlockedContactIndex(zap);
    const byContact = new Map();
    for (const conv of modalContacts) byContact.set(String(conv.contact.id), conv);
    listContainer.innerHTML = '';
    listContainer.onchange = (event) => {
      const input = event.target;
      if (!input || !input.matches || !input.matches('.contact-auth-checkbox')) return;
      const currentZap = zapsData.find(z => String(z.id) === String(input.dataset.zap));
      const conv = byContact.get(String(input.dataset.contact));
      if (!currentZap || !conv) return;
      setContactBlocked(currentZap, conv, !input.checked);
      blockedIndex = buildBlockedContactIndex(currentZap);
      saveZaps();
    };

    for (let start = 0; start < modalContacts.length; start += UI_LIST_BATCH_SIZE) {
      if (isStale()) return;
      let html = '';
      const end = Math.min(start + UI_LIST_BATCH_SIZE, modalContacts.length);
      for (let index = start; index < end; index++) {
        const conv = modalContacts[index];
        const isBlocked = contactIsBlocked(zap, conv, blockedIndex);
        const name = escapeHtml(conv.contact.name || conv.contact.number || 'Sem nome');
        const number = escapeHtml(conv.contact.number || '');
        html += `
          <div class="provider-item">
            <div class="provider-item-icon"></div>
            <div class="provider-item-info">
              <div class="provider-item-name">${name}</div>
              <div class="provider-item-models">${number}</div>
            </div>
            <div class="provider-item-actions">
              <label class="auto-reply-toggle">
                <input type="checkbox" class="contact-auth-checkbox" data-zap="${escapeHtml(zapId)}" data-contact="${escapeHtml(conv.contact.id)}" data-chat="${escapeHtml(conv.chatId || '')}" data-number="${number}" ${!isBlocked ? 'checked' : ''}>
                <span class="auto-reply-label">Autorizado</span>
              </label>
            </div>
          </div>`;
      }
      listContainer.insertAdjacentHTML('beforeend', html);
      if (end < modalContacts.length) await yieldToUI();
    }
  } catch (err) {
    if (!isStale()) listContainer.innerHTML = `<p class="error-text">Erro ao buscar contatos: ${escapeHtml(err.message)}</p>`;
  }
}

function clearForm() {
  document.getElementById('zapName').value = '';
  document.getElementById('zapNumber').value = '';
  document.getElementById('zapPersonality').value = 'padrao';
  document.getElementById('zapArea').value = '';
  document.getElementById('zapAreaGroup').style.display = 'none';
  document.getElementById('zapModelGroup').style.display = 'none';
  document.getElementById('zapModel').innerHTML = '<option value="auto">Automático (da melhor para a pior)</option>';
  document.querySelectorAll('.provider-checkbox:checked').forEach(cb => { cb.checked = false; });
  syncCselect(document.getElementById('zapPersonality'));
  syncCselect(document.getElementById('zapModel'));
}

// ============================================
// Add New Zap
// ============================================
function addNewZap() {
  const name = document.getElementById('zapName').value.trim();
  const phone = document.getElementById('zapNumber').value.trim();
  const personality = document.getElementById('zapPersonality').value;
  const area = document.getElementById('zapArea').value.trim();
  const selectedProviders = Array.from(document.querySelectorAll('.provider-checkbox:checked')).map(cb => cb.value);
  const modelValue = document.getElementById('zapModel').value;

  if (!name) {
    showAppAlert('Por favor, insira um nome para o Zap.');
    return;
  }

  if (!phone) {
    showAppAlert('Por favor, insira o número do WhatsApp.');
    return;
  }
  const digitsOnly = phone.replace(/\D/g, '');
  if (digitsOnly.length < 10 || digitsOnly.length > 15) {
    showAppAlert('Número inválido. Use o formato internacional: código do país + DDD + número (exemplo: 5511999999999) — 10 a 15 dígitos.');
    return;
  }

  if (personality === 'especialista' && !area) {
    showAppAlert('Por favor, informe a área de atuação do especialista (exemplo: Psicologia, Dentista).');
    return;
  }

  if (selectedProviders.length === 0) {
    showAppAlert('Por favor, selecione pelo menos um provedor de IA.');
    return;
  }

  const now = new Date();
  const newZapId = Date.now();

  const newZap = {
    id: newZapId,
    name: name,
    phone: phone,
    personality: personality,
    area: area,
    providers: selectedProviders,
    model: modelValue,
    autoReply: true,
    enabled: true,
    workHours: { enabled: false, start: '08:00', end: '18:00', days: [1, 2, 3, 4, 5] },
    runtimeStatus: 'disconnected',
    status: 'Desconectado',
    statusClass: 'offline',
    createdAt: now.toISOString(),
    billingPlan: {
      enabled: true,
      ...getZapBillingDefaults({ id: newZapId, createdAt: now.toISOString() }),
      startedAt: now.toISOString(),
      updatedAt: now.toISOString()
    }
  };

  zapsData.unshift(newZap);
  saveZaps();
  renderZaps(zapsData);
  closeModalHandler();

  if (serverManaged && window.electronAPI && window.electronAPI.serverSyncNow) {
    // Envia na hora; o servidor conecta/pareia e o codigo chega pelo watcher
    window.electronAPI.serverSyncNow().catch(() => {});
    setTimeout(() => {
      if (typeof openConnectModal === 'function') openConnectModal(newZap.id, newZap.name, newZap.phone);
    }, 1500);
  }
}

// ============================================
// Providers System
// ============================================
let currentProviderModels = [];
let currentProviderOriginal = null;
let currentProviderDirty = false;
let currentProviderModelEditId = null;
let providerModelIdMap = new Map();
let providerDeletedModelIds = new Set();
const PROVIDER_MODEL_TEST_ICONS = {
  idle: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/></svg>',
  loading: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 9 9"/></svg>',
  success: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>',
  error: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>'
};

function setProviderModelTestState(button, state) {
  button.classList.toggle('is-loading', state === 'loading');
  button.classList.toggle('is-success', state === 'success');
  button.classList.toggle('is-error', state === 'error');
  button.innerHTML = PROVIDER_MODEL_TEST_ICONS[state] || PROVIDER_MODEL_TEST_ICONS.idle;
  const labels = { idle: 'Testar modelo', loading: 'Testando modelo', success: 'Modelo respondeu', error: 'Falha no teste do modelo' };
  button.title = labels[state] || labels.idle;
  button.setAttribute('aria-label', button.title);
}

function initProviders() {
  const addProviderBtn = document.getElementById('addProviderBtn');
  const providerModal = document.getElementById('providerModal');
  const closeProviderModalBtn = document.getElementById('closeProviderModal');
  const saveProviderConfig = document.getElementById('saveProviderConfig');
  const discoverBtn = document.getElementById('discoverProviderModelsBtn');
  const addModelBtn = document.getElementById('addProviderModelBtn');
  const saveModelBtn = document.getElementById('saveProviderModelBtn');
  const cancelModelBtn = document.getElementById('cancelProviderModelBtn');

  if (addProviderBtn) addProviderBtn.addEventListener('click', () => openProviderModal());
  if (closeProviderModalBtn) closeProviderModalBtn.addEventListener('click', closeProviderModal);
  if (saveProviderConfig) saveProviderConfig.addEventListener('click', saveProviderConfigHandler);
  if (discoverBtn) discoverBtn.addEventListener('click', discoverProviderModels);
  if (addModelBtn) addModelBtn.addEventListener('click', () => startProviderModelEdit(null));
  if (saveModelBtn) saveModelBtn.addEventListener('click', saveProviderModel);
  if (cancelModelBtn) cancelModelBtn.addEventListener('click', closeProviderModelForm);

  ['providerName', 'apiKey', 'providerUrl'].forEach((id) => {
    const input = document.getElementById(id);
    if (input) input.addEventListener('input', () => { currentProviderDirty = true; });
  });
  ['providerModelName', 'providerModelId'].forEach((id) => {
    const input = document.getElementById(id);
    if (input) input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); saveProviderModel(); }
      if (event.key === 'Escape') { event.preventDefault(); closeProviderModelForm(); }
    });
  });

  if (providerModal) {
    providerModal.addEventListener('click', (e) => {
      if (e.target === providerModal) closeProviderModal();
    });
  }

  renderProvidersList();
}

function renderProvidersList() {
  const container = document.getElementById('providersList');
  if (!container) return;

  const list = globalSearchQuery
    ? providersData.filter(p => searchMatches(p.name, globalSearchQuery)
        || (p.models || []).some(m => searchMatches(m.name || m, globalSearchQuery)))
    : providersData;

  if (list.length === 0) {
    container.innerHTML = globalSearchQuery
      ? '<div class="provider-empty">Nenhum provedor encontrado para a busca.</div>'
      : '<div class="provider-empty">Nenhum provedor adicionado. Clique em "Adicionar Provedor" para começar.</div>';
    return;
  }

  container.innerHTML = '';
  list.forEach(provider => {
    const item = document.createElement('div');
    item.className = 'provider-item';
    item.innerHTML = `
      <div class="provider-item-icon">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#111" stroke-width="2">
          <rect x="2" y="2" width="20" height="8" rx="2" ry="2"/>
          <rect x="2" y="14" width="20" height="8" rx="2" ry="2"/>
          <line x1="6" y1="6" x2="6.01" y2="6"/>
          <line x1="6" y1="18" x2="6.01" y2="18"/>
        </svg>
      </div>
      <div class="provider-item-info">
        <div class="provider-item-name">${escapeHtml(provider.name)}</div>
        <div class="provider-item-models">${escapeHtml((provider.models || []).length)} modelos disponíveis</div>
      </div>
      <div class="provider-item-actions">
        <button class="provider-card-edit" data-id="${escapeHtml(provider.id)}" title="Configurar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="3"/>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
          </svg>
        </button>
        <button class="provider-item-btn delete" data-id="${escapeHtml(provider.id)}" title="Excluir">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
          </svg>
        </button>
      </div>
    `;
    container.appendChild(item);
  });

  // Add edit listeners
  container.querySelectorAll('.provider-card-edit').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      openProviderModal(id);
    });
  });

  // Add delete listeners
  container.querySelectorAll('.provider-item-btn.delete').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      deleteProvider(id);
    });
  });
}

function defaultProviderUrl(name) {
  const value = String(name || '').toLowerCase();
  if (value.includes('openrouter')) return 'https://openrouter.ai/api/v1';
  if (value.includes('google') || value.includes('gemini')) return 'https://generativelanguage.googleapis.com/v1beta';
  if (value.includes('groq')) return 'https://api.groq.com/openai/v1';
  if (value.includes('deepseek')) return 'https://api.deepseek.com/v1';
  if (value.includes('mistral')) return 'https://api.mistral.ai/v1';
  return 'https://api.openai.com/v1';
}

function cacheProvidersLocal() {
  try {
    const safe = providersData.map(provider => {
      const copy = JSON.parse(JSON.stringify(provider || {}));
      const keys = Array.isArray(copy.apiKeys) ? copy.apiKeys : (Array.isArray(copy.keys) ? copy.keys : (copy.apiKey ? [copy.apiKey] : []));
      copy.hasKey = keys.some(key => !!String(key || '').trim());
      copy.keyCount = keys.filter(key => !!String(key || '').trim()).length;
      delete copy.apiKey;
      delete copy.apiKeys;
      delete copy.keys;
      return copy;
    });
    localStorage.setItem('linknozap_providers', JSON.stringify(safe));
  } catch (_) {}
}

function openProviderModal(providerId) {
  const existing = providerId ? providersData.find((provider) => String(provider.id) === String(providerId)) : null;
  currentProviderOriginal = existing ? JSON.parse(JSON.stringify(existing)) : null;
  currentProviderModels = existing ? JSON.parse(JSON.stringify(existing.models || [])) : [];
  currentProviderDirty = false;
  providerModelIdMap = new Map();
  providerDeletedModelIds = new Set();
  closeProviderModelForm();

  document.getElementById('providerModalTitle').textContent = existing ? 'Editar Provedor' : 'Adicionar Provedor';
  document.getElementById('providerName').value = existing ? existing.name : '';
  document.getElementById('apiKey').value = existing ? (existing.apiKey || (existing.apiKeys || [])[0] || '') : '';
  document.getElementById('providerUrl').value = existing ? (existing.baseUrl || existing.url || defaultProviderUrl(existing.name)) : defaultProviderUrl('');
  setProviderModelsStatus('');
  renderModelsList();
  document.getElementById('providerModal').classList.add('active');
  setTimeout(() => document.getElementById('providerName').focus(), 50);
}

async function closeProviderModal() {
  if (currentProviderDirty && !(await confirmAppAction('Descartar as alterações feitas neste provedor?', { danger: true }))) return;
  document.getElementById('providerModal').classList.remove('active');
  currentProviderOriginal = null;
  currentProviderModels = [];
  currentProviderDirty = false;
  providerModelIdMap = new Map();
  providerDeletedModelIds = new Set();
  closeProviderModelForm();
}

function setProviderModelsStatus(message, type) {
  const status = document.getElementById('providerModelsStatus');
  if (!status) return;
  status.textContent = message || '';
  status.className = `provider-model-status${message ? ` ${type || ''}` : ''}`;
}

function providerFormData() {
  return {
    name: document.getElementById('providerName').value.trim(),
    apiKey: document.getElementById('apiKey').value.trim(),
    baseUrl: document.getElementById('providerUrl').value.trim(),
    models: JSON.parse(JSON.stringify(currentProviderModels))
  };
}

function validateProviderForm(data) {
  if (!data.name) throw new Error('Informe um nome para o provedor.');
  try {
    const url = new URL(data.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
  } catch (_) {
    throw new Error('Informe uma URL válida usando http:// ou https://.');
  }
  if (!data.models.length) throw new Error('Adicione ou busque pelo menos um modelo.');
}

async function discoverProviderModels() {
  const data = providerFormData();
  if (!data.name || !data.baseUrl) {
    setProviderModelsStatus('Preencha o nome e a URL antes de buscar os modelos.', 'error');
    return;
  }
  const button = document.getElementById('discoverProviderModelsBtn');
  button.disabled = true;
  setProviderModelsStatus('Buscando modelos na API...', 'loading');
  try {
    const response = await window.electronAPI.discoverProviderModels({
      ...data,
      id: currentProviderOriginal ? currentProviderOriginal.id : undefined
    });
    const found = Array.isArray(response && response.models) ? response.models : [];
    const merged = new Map(currentProviderModels.map((model) => [model.id, model]));
    found.forEach((model) => merged.set(model.id, { ...model, ...(merged.get(model.id) || {}) }));
    currentProviderModels = [...merged.values()];
    currentProviderDirty = true;
    renderModelsList();
    setProviderModelsStatus(`${formatCount(found.length, 'modelo encontrado', 'modelos encontrados')}. Os já cadastrados foram preservados.`, 'success');
  } catch (error) {
    setProviderModelsStatus(`Não foi possível buscar os modelos: ${error.message || error}`, 'error');
  } finally {
    button.disabled = false;
  }
}

function renderModelsList() {
  const container = document.getElementById('modelsList');
  if (!container) return;
  container.innerHTML = '';
  if (!currentProviderModels.length) {
    container.innerHTML = '<div class="provider-empty">Nenhum modelo adicionado. Use o botão + ou busque na API.</div>';
    return;
  }

  currentProviderModels.forEach((model) => {
    const row = document.createElement('div');
    row.className = 'provider-modal-model-row';

    const info = document.createElement('div');
    info.className = 'provider-modal-model-info';
    const name = document.createElement('span');
    name.className = 'provider-modal-model-name';
    name.textContent = model.name || model.id;
    const id = document.createElement('span');
    id.className = 'provider-modal-model-id';
    id.textContent = model.id;
    info.appendChild(name);
    info.appendChild(id);

    const actions = document.createElement('div');
    actions.className = 'provider-modal-model-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'prov-icon-btn';
    edit.title = 'Editar modelo';
    edit.setAttribute('aria-label', 'Editar modelo');
    edit.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/></svg>';
    edit.addEventListener('click', () => startProviderModelEdit(model));
    const test = document.createElement('button');
    test.type = 'button';
    test.className = 'prov-icon-btn';
    setProviderModelTestState(test, 'idle');
    test.addEventListener('click', () => testProviderModelDraft(test, model));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'prov-icon-btn danger';
    remove.title = 'Apagar modelo';
    remove.setAttribute('aria-label', 'Apagar modelo');
    remove.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    remove.addEventListener('click', () => removeProviderModel(model));
    actions.appendChild(edit);
    actions.appendChild(test);
    actions.appendChild(remove);

    row.appendChild(info);
    row.appendChild(actions);
    container.appendChild(row);
  });
}

async function testProviderModelDraft(button, model) {
  const data = providerFormData();
  if (!data.name || !data.baseUrl) {
    setProviderModelsStatus('Preencha o nome e a URL antes de testar o modelo.', 'error');
    return;
  }
  const original = currentProviderOriginal;
  const draftProvider = {
    ...data,
    id: original ? original.id : 'rascunho',
    apiKey: data.apiKey || (original && original.apiKey) || (original && original.apiKeys && original.apiKeys[0]) || ''
  };
  button.disabled = true;
  setProviderModelTestState(button, 'loading');
  setProviderModelsStatus(`Testando ${model.name || model.id}...`, 'loading');
  try {
    const response = await window.electronAPI.testProviderModel({
      providerId: draftProvider.id,
      modelId: model.id,
      provider: draftProvider,
      model
    });
    if (!response || !String(response.text || '').trim()) throw new Error('O modelo não retornou uma resposta.');
    setProviderModelTestState(button, 'success');
    setProviderModelsStatus(`${model.name || model.id} respondeu com sucesso.`, 'success');
  } catch (error) {
    setProviderModelTestState(button, 'error');
    setProviderModelsStatus(`Falha ao testar ${model.name || model.id}: ${error.message || error}`, 'error');
  } finally {
    button.disabled = false;
  }
}

function startProviderModelEdit(model) {
  currentProviderModelEditId = model ? model.id : null;
  document.getElementById('providerModelName').value = model ? model.name || '' : '';
  document.getElementById('providerModelId').value = model ? model.id : '';
  document.getElementById('providerModelForm').style.display = 'grid';
  document.getElementById('providerModelName').focus();
}

function closeProviderModelForm() {
  currentProviderModelEditId = null;
  const form = document.getElementById('providerModelForm');
  if (form) form.style.display = 'none';
  const name = document.getElementById('providerModelName');
  const id = document.getElementById('providerModelId');
  if (name) name.value = '';
  if (id) id.value = '';
}

function saveProviderModel() {
  const name = document.getElementById('providerModelName').value.trim();
  const id = document.getElementById('providerModelId').value.trim();
  if (!name || !id) {
    setProviderModelsStatus('Preencha o nome e o ID do modelo.', 'error');
    return;
  }
  const duplicate = currentProviderModels.some((model) => model.id === id && model.id !== currentProviderModelEditId);
  if (duplicate) {
    setProviderModelsStatus('Já existe um modelo com este ID.', 'error');
    return;
  }
  if (currentProviderModelEditId) {
    const index = currentProviderModels.findIndex((model) => model.id === currentProviderModelEditId);
    if (index >= 0) {
      const previousId = currentProviderModels[index].id;
      currentProviderModels[index] = { ...currentProviderModels[index], name, id };
      if (previousId !== id) providerModelIdMap.set(previousId, id);
    }
  } else {
    currentProviderModels.push({ id, name, free: false });
  }
  currentProviderDirty = true;
  closeProviderModelForm();
  renderModelsList();
  setProviderModelsStatus('Modelo salvo na lista. Clique em Salvar Provedor para gravar.', 'success');
}

async function removeProviderModel(model) {
  if (!(await confirmAppAction(`Apagar o modelo "${model.name || model.id}"?`, { danger: true }))) return;
  currentProviderModels = currentProviderModels.filter((item) => item.id !== model.id);
  providerDeletedModelIds.add(model.id);
  if (currentProviderModelEditId === model.id) closeProviderModelForm();
  currentProviderDirty = true;
  renderModelsList();
}

function syncZapsAfterProviderSave(original, saved) {
  let changed = false;
  const validIds = new Set((saved.models || []).map((model) => model.id));
  const oldName = original && original.name ? original.name : saved.name;
  zapsData.forEach((zap) => {
    if (Array.isArray(zap.selectedModels)) {
      const next = [];
      zap.selectedModels.forEach((key) => {
        const sep = String(key).indexOf('|');
        const providerId = sep >= 0 ? String(key).slice(0, sep) : '';
        const modelId = sep >= 0 ? String(key).slice(sep + 1) : '';
        if (providerId !== saved.id) { next.push(key); return; }
        const mapped = providerModelIdMap.get(modelId) || modelId;
        if (validIds.has(mapped)) next.push(`${saved.id}|${mapped}`);
        else changed = true;
      });
      if (next.length !== zap.selectedModels.length || next.some((key, index) => key !== zap.selectedModels[index])) changed = true;
      if (next.length) zap.selectedModels = next;
      else delete zap.selectedModels;
    }

    if (typeof zap.model === 'string' && zap.model.includes('|')) {
      const sep = zap.model.indexOf('|');
      const providerRef = zap.model.slice(0, sep);
      const modelId = zap.model.slice(sep + 1);
      if (providerRef === saved.id || providerRef === oldName) {
        const mapped = providerModelIdMap.get(modelId) || modelId;
        const next = validIds.has(mapped) ? `${saved.id}|${mapped}` : 'auto';
        if (next !== zap.model) { zap.model = next; changed = true; }
      }
    }
  });
  return changed;
}

async function saveProviderConfigHandler() {
  const button = document.getElementById('saveProviderConfig');
  button.disabled = true;
  setProviderModelsStatus('');
  try {
    const data = providerFormData();
    validateProviderForm(data);
    const id = currentProviderOriginal ? currentProviderOriginal.id : `prov-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const saved = await window.electronAPI.saveProvider(id, data);
    if (!saved || !saved.id) throw new Error('O servidor não confirmou a gravação do provedor.');
    const original = currentProviderOriginal;
    const index = providersData.findIndex((provider) => String(provider.id) === id);
    if (index >= 0) providersData[index] = saved;
    else providersData.push(saved);
    if (syncZapsAfterProviderSave(original, saved)) {
      await saveZaps();
      renderZaps(zapsData);
    }
    cacheProvidersLocal();
    renderProvidersList();
    currentProviderDirty = false;
    closeProviderModal();
  } catch (error) {
    setProviderModelsStatus(`Não foi possível salvar: ${error.message || error}`, 'error');
  } finally {
    button.disabled = false;
  }
}

async function deleteProvider(providerId) {
  const provider = providersData.find((item) => String(item.id) === String(providerId));
  if (!provider) return;
  if (!(await confirmAppAction(`Excluir "${provider.name}"? Os Zaps que usam este provedor serão atualizados.`, { danger: true }))) return;
  try {
    const ok = await window.electronAPI.deleteProvider(providerId);
    if (!ok) throw new Error('O servidor não confirmou a exclusão.');
    providersData = providersData.filter((item) => String(item.id) !== String(providerId));
    if (String(agentSelectedProvider) === String(providerId)) {
      agentSelectedProvider = 'all';
      try { localStorage.setItem(AGENT_PROVIDER_KEY, 'all'); } catch (_) {}
      updateAgentProviderLabel();
    }
    let changed = false;
    zapsData.forEach((zap) => {
      if (Array.isArray(zap.providers) && zap.providers.includes(providerId)) {
        zap.providers = zap.providers.filter((id) => id !== providerId);
        changed = true;
      }
      if (zap.apiKeySelections) delete zap.apiKeySelections[providerId];
      if (Array.isArray(zap.selectedModels)) {
        const next = zap.selectedModels.filter((key) => !String(key).startsWith(`${providerId}|`));
        if (next.length !== zap.selectedModels.length) changed = true;
        if (next.length) zap.selectedModels = next;
        else delete zap.selectedModels;
      }
      if (typeof zap.model === 'string' && (zap.model.startsWith(`${providerId}|`) || zap.model.startsWith(`${provider.name}|`))) {
        zap.model = 'auto';
        changed = true;
      }
    });
    if (changed) { await saveZaps(); renderZaps(zapsData); }
    cacheProvidersLocal();
    renderProvidersList();
  } catch (error) {
    showAppAlert(`Não foi possível excluir o provedor: ${error.message || error}`);
  }
}

// ============================================
// Provider Config Page
// ============================================
let currentEditingProvider = null;
let providerSnapshot = null;
let provDirty = false;
let currentTestProvider = null;
let currentTestModel = null;
let testChatHistory = [];

function initProviderConfig() {
  const backBtn = document.getElementById('provBackBtn');
  const saveBtn = document.getElementById('provSaveBtn');
  const renameBtn = document.getElementById('provRenameBtn');
  const nameConfirm = document.getElementById('provNameConfirm');
  const nameCancel = document.getElementById('provNameCancel');
  const nameInput = document.getElementById('provNameInput');
  const addKeyBtn = document.getElementById('provAddKeyBtn');
  const keyConfirm = document.getElementById('provKeyConfirmBtn');
  const keyCancel = document.getElementById('provKeyCancelBtn');
  const keyNameInput = document.getElementById('provKeyNameInput');
  const keyValueInput = document.getElementById('provKeyValueInput');

  const closeChatBtn = document.getElementById('closeTestChatModal');
  const sendBtn = document.getElementById('sendTestMessage');
  const chatInput = document.getElementById('testChatInput');

  if (backBtn) backBtn.addEventListener('click', closeProviderConfig);
  if (saveBtn) saveBtn.addEventListener('click', saveProviderChanges);
  if (renameBtn) renameBtn.addEventListener('click', startEditProvName);
  if (nameConfirm) nameConfirm.addEventListener('click', confirmEditProvName);
  if (nameCancel) nameCancel.addEventListener('click', cancelEditProvName);
  if (nameInput) {
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmEditProvName(); }
      if (e.key === 'Escape') { e.preventDefault(); cancelEditProvName(); }
    });
  }
  if (addKeyBtn) addKeyBtn.addEventListener('click', openProvKeyForm);
  if (keyConfirm) keyConfirm.addEventListener('click', confirmAddProvKey);
  if (keyCancel) keyCancel.addEventListener('click', closeProvKeyForm);
  if (keyValueInput) {
    keyValueInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmAddProvKey(); }
      if (e.key === 'Escape') { e.preventDefault(); closeProvKeyForm(); }
    });
  }
  if (keyNameInput) {
    keyNameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmAddProvKey(); }
      if (e.key === 'Escape') { e.preventDefault(); closeProvKeyForm(); }
    });
  }

  if (closeChatBtn) closeChatBtn.addEventListener('click', closeTestChat);
  if (sendBtn) sendBtn.addEventListener('click', sendTestMessage);
  if (chatInput) {
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendTestMessage();
      }
    });
  }

  const chatModal = document.getElementById('testChatModal');
  if (chatModal) {
    chatModal.addEventListener('click', (e) => {
      if (e.target === chatModal) closeTestChat();
    });
  }
}

function openProviderConfig(providerId) {
  const provider = providersData.find(p => p.id === providerId);
  if (!provider) return;

  currentEditingProvider = provider;
  providerSnapshot = JSON.parse(JSON.stringify(provider));
  provDirty = false;

  // Normaliza estrutura de chaves (legado: s apiKey)
  if (!Array.isArray(provider.apiKeys) || provider.apiKeys.length === 0) {
    provider.apiKeys = provider.apiKey ? [provider.apiKey] : [];
  }
  provider.apiKeyNames = provider.apiKeys.map((k, i) =>
    (Array.isArray(provider.apiKeyNames) && provider.apiKeyNames[i]) || `Chave ${i + 1}`
  );

  document.getElementById('providersListView').style.display = 'none';
  document.getElementById('providerDetailView').style.display = 'block';

  document.getElementById('provDetailName').textContent = provider.name;
  cancelEditProvName();
  closeProvKeyForm();
  setProvDirty(false);
  renderProvKeysList();
  renderProvModelsList();
}

async function closeProviderConfig() {
  if (provDirty && providerSnapshot) {
    if (!(await confirmAppAction('Descartar as alterações feitas neste provedor?', { danger: true }))) return;
    const idx = providersData.findIndex(p => p.id === providerSnapshot.id);
    if (idx >= 0) providersData[idx] = providerSnapshot;
  }

  currentEditingProvider = null;
  providerSnapshot = null;
  provDirty = false;

  const detail = document.getElementById('providerDetailView');
  const list = document.getElementById('providersListView');
  if (detail) detail.style.display = 'none';
  if (list) list.style.display = 'block';
  renderProvidersList();
}

function setProvDirty(value) {
  provDirty = !!value;
  const btn = document.getElementById('provSaveBtn');
  if (btn) btn.style.display = provDirty ? 'inline-flex' : 'none';
}

function provKeyNameAt(provider, index) {
  const names = provider.apiKeyNames || [];
  return names[index] || `Chave ${index + 1}`;
}

function normalizeKeyValue(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

function keyPrefixHint(providerId) {
  const id = String(providerId || '').toLowerCase();
  if (id.includes('openrouter')) return 'sk-or-...';
  if (id.includes('google')) return 'AIza... ou AQ....';
  return null;
}

function keyLooksValidFor(providerId, key) {
  const k = normalizeKeyValue(key);
  if (k.length < 16) return false;
  const id = String(providerId || '').toLowerCase();
  if (id.includes('openrouter')) return k.startsWith('sk-or-');
  if (id.includes('google')) return k.startsWith('AIza') || k.startsWith('AQ.');
  return true;
}

// Persiste o estado atual das chaves imediatamente (localStorage + providers.json
// via IPC). Chaves NUNCA devem depender do botao "Salvar" principal: se o app
// fechar ou o usuario navegar, a chave tem que estar gravada.
function persistProviderKeys() {
  const provider = currentEditingProvider;
  if (!provider) return;
  provider.apiKeys = (provider.apiKeys || [])
    .map(k => normalizeKeyValue(k))
    .filter(Boolean);
  provider.apiKey = provider.apiKeys[0] || '';
  saveProviders();
  const oldName = providerSnapshot ? providerSnapshot.name : provider.name;
  if (typeof syncZapsWithProvider === 'function' && syncZapsWithProvider(provider, oldName)) {
    saveZaps();
    renderZaps(zapsData);
  }
  providerSnapshot = JSON.parse(JSON.stringify(provider));
  setProvDirty(false);
  renderProvKeysList();
}

function renderProvKeysList() {
  const provider = currentEditingProvider;
  const container = document.getElementById('provKeysList');
  if (!container) return;
  if (!provider) { container.innerHTML = ''; return; }

  const keys = provider.apiKeys || [];
  if (keys.length === 0) {
    container.innerHTML = '<div class="prov-empty">Nenhuma chave API cadastrada.</div>';
    return;
  }

  container.innerHTML = '';
  keys.forEach((key, index) => {
    const item = document.createElement('div');
    item.className = 'prov-key-row';
    item.dataset.index = index;
    item.innerHTML = `
      <div class="prov-key-main">
        <span class="prov-key-name">${escapeHtml(provKeyNameAt(provider, index))}</span>
        <span class="prov-key-secret">${escapeHtml(maskApiKey(key))}</span>
      </div>
      <div class="prov-key-actions">
        <button class="prov-icon-btn" data-action="reveal" title="Mostrar/Ocultar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
            <circle cx="12" cy="12" r="3"/>
          </svg>
        </button>
        <button class="prov-icon-btn" data-action="edit" title="Editar chave">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>
          </svg>
        </button>
        <button class="prov-icon-btn danger" data-action="remove" title="Remover chave">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
          </svg>
        </button>
      </div>
    `;
    container.appendChild(item);
  });

  container.querySelectorAll('.prov-key-row').forEach(row => {
    const index = parseInt(row.dataset.index, 10);
    row.querySelectorAll('[data-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const action = btn.dataset.action;
        if (action === 'reveal') toggleProvKeySecret(row, index);
        if (action === 'edit') startEditProvKey(row, index);
        if (action === 'remove') removeProvKey(index);
      });
    });
  });
}

function toggleProvKeySecret(row, index) {
  const provider = currentEditingProvider;
  if (!provider) return;
  const secret = row.querySelector('.prov-key-secret');
  if (!secret) return;
  const revealed = secret.dataset.revealed === '1';
  secret.dataset.revealed = revealed ? '0' : '1';
  secret.textContent = revealed
    ? maskApiKey((provider.apiKeys || [])[index] || '')
    : ((provider.apiKeys || [])[index] || '');
}

function startEditProvKey(row, index) {
  const provider = currentEditingProvider;
  if (!provider) return;
  const key = (provider.apiKeys || [])[index] || '';
  const main = row.querySelector('.prov-key-main');
  const actions = row.querySelector('.prov-key-actions');
  if (!main || row.dataset.editing === '1') return;
  row.dataset.editing = '1';
  actions.style.display = 'none';
  main.className = 'prov-key-edit';
  main.innerHTML = `
    <input type="text" class="prov-key-edit-input name" value="${escapeHtml(provKeyNameAt(provider, index))}" placeholder="Nome da chave" maxlength="40">
    <input type="password" class="prov-key-edit-input value" value="${escapeHtml(key)}" placeholder="Chave API">
    <button class="prov-icon-btn ok" data-action="confirm" title="Salvar">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
    </button>
    <button class="prov-icon-btn" data-action="cancel" title="Cancelar">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"/>
        <line x1="6" y1="6" x2="18" y2="18"/>
      </svg>
    </button>
  `;
  const nameInput = main.querySelector('.name');
  const valueInput = main.querySelector('.value');
  const confirmBtn = main.querySelector('[data-action="confirm"]');
  const cancelBtn = main.querySelector('[data-action="cancel"]');

  confirmBtn.addEventListener('click', async () => {
    const newValue = normalizeKeyValue(valueInput.value);
    if (!newValue) { showAppAlert('Informe a chave API.'); return; }
    const hint = keyPrefixHint(provider.id);
    if (hint && !keyLooksValidFor(provider.id, newValue)) {
      if (!(await confirmAppAction(`Esta chave não parece válida para ${provider.name} (formato esperado: ${hint}).\nSalvar mesmo assim?`, { danger: true }))) {
        return;
      }
    }
    provider.apiKeys[index] = newValue;
    provider.apiKeyNames = provider.apiKeyNames || [];
    provider.apiKeyNames[index] = nameInput.value.trim() || `Chave ${index + 1}`;
    persistProviderKeys();
  });

  cancelBtn.addEventListener('click', () => renderProvKeysList());

  const onKey = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); confirmBtn.click(); }
    if (e.key === 'Escape') { e.preventDefault(); cancelBtn.click(); }
  };
  nameInput.addEventListener('keydown', onKey);
  valueInput.addEventListener('keydown', onKey);
  // Seleciona tudo: se o usuario colar por cima sem Ctrl+A, substitui a chave
  // antiga inteira em vez de concatenar (causa classica de chave invalida)
  valueInput.focus();
  valueInput.select();
}

async function removeProvKey(index) {
  const provider = currentEditingProvider;
  if (!provider) return;
  const keys = provider.apiKeys || [];
  if (keys.length <= 1) {
    showAppAlert('O provedor precisa de pelo menos uma chave API.');
    return;
  }
  if (!(await confirmAppAction('Remover esta chave API?', { danger: true }))) return;
  keys.splice(index, 1);
  provider.apiKeys = keys;
  if (Array.isArray(provider.apiKeyNames)) provider.apiKeyNames.splice(index, 1);
  persistProviderKeys();
}

function openProvKeyForm() {
  const form = document.getElementById('provKeyForm');
  if (!form) return;
  form.style.display = 'flex';
  document.getElementById('provKeyNameInput').value = '';
  document.getElementById('provKeyValueInput').value = '';
  document.getElementById('provKeyNameInput').focus();
}

function closeProvKeyForm() {
  const form = document.getElementById('provKeyForm');
  if (form) form.style.display = 'none';
}

async function confirmAddProvKey() {
  const provider = currentEditingProvider;
  if (!provider) return;
  const name = document.getElementById('provKeyNameInput').value.trim();
  const value = normalizeKeyValue(document.getElementById('provKeyValueInput').value);
  if (!value) { showAppAlert('Informe a chave API.'); return; }

  const hint = keyPrefixHint(provider.id);
  if (hint && !keyLooksValidFor(provider.id, value)) {
    if (!(await confirmAppAction(`Esta chave não parece válida para ${provider.name} (formato esperado: ${hint}).\nAdicionar mesmo assim?`, { danger: true }))) {
      return;
    }
  }

  provider.apiKeys = provider.apiKeys || [];
  provider.apiKeyNames = provider.apiKeyNames || [];
  provider.apiKeys.push(value);
  provider.apiKeyNames.push(name || `Chave ${provider.apiKeys.length}`);
  const newIndex = provider.apiKeys.length - 1;

  closeProvKeyForm();
  persistProviderKeys();

  // A chave recem-adicionada passa a valer nos zaps que usam este provedor -
  // senao ela fica guardada e o zap continua tentando a chave antiga (que e
  // exatamente o "adicionei a chave e nao funciona").
  let selectionChanged = false;
  (zapsData || []).forEach(zap => {
    if (!Array.isArray(zap.providers) || !zap.providers.includes(provider.id)) return;
    if (!zap.apiKeySelections) zap.apiKeySelections = {};
    if (zap.apiKeySelections[provider.id] !== newIndex) {
      zap.apiKeySelections[provider.id] = newIndex;
      selectionChanged = true;
    }
  });
  if (selectionChanged) {
    saveZaps();
    renderZaps(zapsData);
  }
}

function renderProvModelsList() {
  const provider = currentEditingProvider;
  const container = document.getElementById('provModelsList');
  const count = document.getElementById('provModelsCount');
  if (!container) return;
  if (!provider) { container.innerHTML = ''; if (count) count.textContent = ''; return; }

  const models = provider.models || [];
  if (count) count.textContent = models.length ? `${models.length} modelos` : '';

  if (models.length === 0) {
    container.innerHTML = '<div class="prov-empty">Nenhum modelo disponível.</div>';
    return;
  }

  container.innerHTML = '';
  models.forEach(model => {
    const item = document.createElement('div');
    item.className = 'prov-model-row';
    item.innerHTML = `
      <span class="prov-model-name">${escapeHtml(model.name || model.id)}</span>
      <span class="prov-model-id">${escapeHtml(model.id)}</span>
      <button class="prov-icon-btn" data-model-id="${escapeHtml(model.id)}" title="Testar modelo">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
      </button>
    `;
    container.appendChild(item);
  });

  container.querySelectorAll('[data-model-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const model = models.find(m => m.id === btn.dataset.modelId);
      if (model) openTestChatWith(provider, model);
    });
  });
}

function startEditProvName() {
  if (!currentEditingProvider) return;
  document.getElementById('provDetailName').style.display = 'none';
  document.getElementById('provRenameBtn').style.display = 'none';
  const editor = document.getElementById('provNameEditor');
  editor.style.display = 'flex';
  const input = document.getElementById('provNameInput');
  input.value = currentEditingProvider.name;
  input.focus();
  input.select();
}

function confirmEditProvName() {
  if (!currentEditingProvider) return;
  const input = document.getElementById('provNameInput');
  const value = input.value.trim();
  if (!value) { showAppAlert('Informe um nome para o provedor.'); return; }
  if (value !== currentEditingProvider.name) {
    currentEditingProvider.name = value;
    document.getElementById('provDetailName').textContent = value;
    setProvDirty(true);
  }
  cancelEditProvName();
}

function cancelEditProvName() {
  const editor = document.getElementById('provNameEditor');
  const name = document.getElementById('provDetailName');
  const renameBtn = document.getElementById('provRenameBtn');
  if (editor) editor.style.display = 'none';
  if (name) name.style.display = '';
  if (renameBtn) renameBtn.style.display = '';
}

function syncZapsWithProvider(provider, oldName) {
  let changed = false;
  const keys = provider.apiKeys || [];
  const validModelKeys = new Set();
  providersData.forEach(p => (p.models || []).forEach(m => validModelKeys.add(`${p.id}|${m.id}`)));

  zapsData.forEach(zap => {
    // Selecao de chave invalidada pela remocao de chaves
    if (zap.apiKeySelections && zap.apiKeySelections[provider.id] != null) {
      const idx = zap.apiKeySelections[provider.id];
      if (idx >= keys.length) {
        delete zap.apiKeySelections[provider.id];
        changed = true;
      }
    }

    // Referencia legada "Nome do Provedor|modelId"
    if (typeof zap.model === 'string' && zap.model.includes('|')) {
      const [provName, modelId] = zap.model.split('|');
      if (provName === oldName && provider.name !== oldName) {
        zap.model = `${provider.name}|${modelId}`;
        changed = true;
      } else if (provName === provider.name && !(provider.models || []).some(m => m.id === modelId)) {
        zap.model = 'auto';
        changed = true;
      }
    }

    // Modelos marcados que deixaram de existir
    if (Array.isArray(zap.selectedModels) && zap.selectedModels.length) {
      const before = zap.selectedModels.length;
      zap.selectedModels = zap.selectedModels.filter(k => validModelKeys.has(k));
      if (zap.selectedModels.length !== before) changed = true;
      if (zap.selectedModels.length === 0) delete zap.selectedModels;
    }
  });

  return changed;
}

function saveProviderChanges() {
  const provider = currentEditingProvider;
  if (!provider) return;

  const name = (document.getElementById('provDetailName').textContent || '').trim();
  if (!name) { showAppAlert('Por favor, insira um nome para o provedor.'); return; }
  provider.name = name;

  const keys = (provider.apiKeys || []).map(k => (k || '').trim()).filter(Boolean);
  if (keys.length === 0) { showAppAlert('Por favor, mantenha pelo menos uma chave API.'); return; }
  provider.apiKeys = keys;
  provider.apiKey = keys[0];

  const oldName = providerSnapshot ? providerSnapshot.name : provider.name;

  saveProviders();

  if (syncZapsWithProvider(provider, oldName)) {
    saveZaps();
    renderZaps(zapsData);
  }

  providerSnapshot = JSON.parse(JSON.stringify(provider));
  setProvDirty(false);
  document.getElementById('provDetailName').textContent = provider.name;
  cancelEditProvName();
  closeProvKeyForm();
  renderProvKeysList();
  renderProvModelsList();
  renderProvidersList();

  // Reaplica as mudancas no painel do Zap aberto
  if (currentPanelZapId != null) {
    const zap = zapsData.find(z => String(z.id) === String(currentPanelZapId));
    if (zap) {
      renderPanelProviders(zap);
      renderPanelModelConfig(zap);
    }
  }

  refreshAllZapStatuses();
}

// ============================================
// Test Chat
// ============================================
function openTestChat(modelId) {
  if (!currentEditingProvider) return;

  const model = currentEditingProvider.models.find(m => m.id === modelId);
  if (!model) return;

  openTestChatWith(currentEditingProvider, model);
}

function openTestChatWith(provider, model) {
  if (!provider || !model) return;

  currentTestModel = model;
  currentTestProvider = provider;
  testChatHistory = [];

  document.getElementById('testChatTitle').textContent = `Testar: ${model.name || model.id}`;
  document.getElementById('testChatHistory').innerHTML = `<div class="test-chat-empty">Conversando com <strong>${provider.name}</strong> / ${model.id}<br>Envie uma mensagem para testar o modelo...</div>`;
  document.getElementById('testChatInput').value = '';
  document.getElementById('testChatModal').classList.add('active');

  setTimeout(() => {
    document.getElementById('testChatInput').focus();
  }, 100);
}

function closeTestChat() {
  document.getElementById('testChatModal').classList.remove('active');
  currentTestModel = null;
  currentTestProvider = null;
  testChatHistory = [];
}

async function sendTestMessage() {
  const input = document.getElementById('testChatInput');
  const message = input.value.trim();

  if (!message || !currentTestModel || !currentTestProvider) return;

  // Clear input
  input.value = '';

  // Add user message to history
  addChatMessage('user', message);

  // Show loading
  const loadingId = addChatMessage('assistant', 'Pensando...', true);

  try {
    const response = await window.electronAPI.testProviderModel({
      providerId: currentTestProvider.id,
      modelId: currentTestModel.id,
      provider: currentTestProvider,
      model: currentTestModel
    });
    updateChatMessage(loadingId, 'assistant', response.text || 'Sem resposta');
  } catch (error) {
    updateChatMessage(loadingId, 'error', `Erro: ${error.message || error}`);
  }
}

function addChatMessage(role, content, isLoading = false) {
  const container = document.getElementById('testChatHistory');
  const emptyMsg = container.querySelector('.test-chat-empty');
  if (emptyMsg) emptyMsg.remove();

  const id = 'msg-' + Date.now();
  const div = document.createElement('div');
  div.className = `test-chat-message ${role}`;
  div.id = id;
  div.textContent = content;

  if (isLoading) {
    div.style.opacity = '0.6';
  }

  container.appendChild(div);
  container.scrollTop = container.scrollHeight;

  return id;
}

function updateChatMessage(id, role, content) {
  const div = document.getElementById(id);
  if (!div) return;

  div.className = `test-chat-message ${role}`;
  div.textContent = content;
  div.style.opacity = '1';

  const container = document.getElementById('testChatHistory');
  container.scrollTop = container.scrollHeight;
}

// ============================================
// WhatsApp Integration
// ============================================
let selectedConversation = null;
let currentZapId = null;
let conversationZapId = null;
let currentConnectMethod = 'pairing';
let renderedMessageKeys = new Set();
let incomingSoundCtx = null;
const conversationUnread = new Map();

function initWhatsApp() {
  if (!window.electronAPI) return;

  window.electronAPI.onWhatsAppPairingCode((data) => {
    const { zapId, code } = data;
    showPairingCode(zapId, code);
  });

  window.electronAPI.onWhatsAppStatus((data) => {
    const { zapId, status, error } = data;
    updateZapStatus(zapId, status, error);
  });

  window.electronAPI.onWhatsAppMessage((data) => {
    handleIncomingMessage(data);
    // Track usage when AI sends a reply
    if (data.isReply && data.reply) {
      const tokens = estimateTokens(data.reply) + estimateTokens(data.body || '');
      trackUsage(data.zapId, tokens, 1);
    } else if (!data.fromMe && data.body && data.body !== '[AUDIO]') {
      // Track incoming message count
      trackUsage(data.zapId, 0, 1);
    }
  });

  window.electronAPI.onWhatsAppTyping((data) => {
    const { zapId, chatId, isTyping } = data;
    showTypingIndicator(zapId, chatId, isTyping);
  });

  if (window.electronAPI && typeof window.electronAPI.onZapLog === 'function') {
    window.electronAPI.onZapLog((data) => {
      if (!data) return;
      addLog(data.zapId, data.type, data.msg, data);
      if (data.type === 'error' && data.zapId != null) {
        const z = zapsData.find(x => String(x.id) === String(data.zapId));
        if (z) z.lastErrorAt = Date.now();
        if (currentPanelZapId != null && String(currentPanelZapId) === String(data.zapId)) {
          try { refreshPanelStatusUI(data.zapId); } catch (_) {}
        }
      }
    });
  }

  if (window.electronAPI.onWhatsAppContactsUpdated) {
    window.electronAPI.onWhatsAppContactsUpdated((data) => {
      agentContactsCache = null;
      if (currentPanelZapId != null && String(data.zapId) === String(currentPanelZapId)) {
        loadPanelContacts(currentPanelZapId);
      }
    });
  }

  initConnectModal();
  initConversationsPage();
  try { initAutoMsgPage(); } catch (e) { console.error('Erro em initAutoMsgPage:', e); }
  try { initDashboardChat(); } catch (e) { console.error('Erro em initDashboardChat:', e); }
}

// ============================================
// Typing Indicator
// ============================================
function showTypingIndicator(zapId, chatId, isTyping) {
  const chatMessages = document.getElementById('chatMessages');
  if (!chatMessages) return;

  // Só mostra o indicador se for o Zap/contato que está aberto na tela
  if (!selectedConversation) return;
  if (String(conversationZapId) !== String(zapId)) return;
  if (String(selectedConversation.chatId) !== String(chatId)) return;

  // Remove existing typing indicator
  const existing = chatMessages.querySelector('.typing-indicator');
  if (existing) existing.remove();

  if (isTyping) {
    const typingDiv = document.createElement('div');
    typingDiv.className = 'typing-indicator';
    typingDiv.innerHTML = `
      <div class="typing-bubble">
        <span class="typing-dot"></span>
        <span class="typing-dot"></span>
        <span class="typing-dot"></span>
      </div>
      <span class="typing-text">digitando...</span>
    `;
    chatMessages.appendChild(typingDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
}

// ============================================
// Connection Modal
// ============================================
let pairingPollTimer = null;

function stopPairingPoll() {
  if (pairingPollTimer) {
    clearTimeout(pairingPollTimer);
    pairingPollTimer = null;
  }
}

function initConnectModal() {
  const modal = document.getElementById('connectModal');
  const closeBtn = document.getElementById('closeConnectModal');
  const copyBtn = document.getElementById('copyPairingCode');
  const phoneInput = document.getElementById('pairingPhone');

  if (closeBtn) closeBtn.addEventListener('click', closeConnectModal);
  if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closeConnectModal(); });

  if (copyBtn) {
    const copyIcon = copyBtn.innerHTML;
    let copyResetTimer = null;
    copyBtn.addEventListener('click', () => {
      const code = document.getElementById('pairingCodeValue').textContent;
      if (!code) return;
      navigator.clipboard.writeText(code).then(() => {
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
        copyBtn.title = 'Copiado!';
        copyBtn.setAttribute('aria-label', 'Copiado!');
        clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.innerHTML = copyIcon;
          copyBtn.title = 'Copiar código';
          copyBtn.setAttribute('aria-label', 'Copiar código');
        }, 2000);
      });
    });
  }

  if (phoneInput) {
    // Gera o codigo automaticamente assim que o numero fica completo.
    let debounce = null;
    const schedule = () => {
      const digits = phoneInput.value.replace(/\D/g, '');
      if (debounce) clearTimeout(debounce);
      if (digits.length < 10) {
        stopPairingPoll();
        const progress = document.getElementById('connectProgress');
        if (progress) progress.style.display = 'none';
        const st = document.getElementById('pairingStatus');
        if (st) {
          st.textContent = digits.length
            ? 'Digite o número completo (DDI + DDD + número).'
            : 'Digite o número do celular para gerar o código.';
          st.className = 'connect-status';
        }
        return;
      }
      debounce = setTimeout(() => {
        if (!currentZapId) return;
        autoGeneratePairingCode(currentZapId, digits);
      }, 700);
    };
    phoneInput.addEventListener('input', schedule);
    phoneInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (debounce) clearTimeout(debounce);
        const digits = phoneInput.value.replace(/\D/g, '');
        if (currentZapId && digits.length >= 10) autoGeneratePairingCode(currentZapId, digits);
      }
    });
  }
}

function openConnectModal(zapId, zapName, zapPhone, opts) {
  currentZapId = zapId;
  const modal = document.getElementById('connectModal');
  const nameEl = document.getElementById('connectZapNamePair');
  if (nameEl) nameEl.textContent = zapName || '';

  stopPairingPoll();

  // Reset UI
  const codeDisplay = document.getElementById('pairingCodeDisplay');
  if (codeDisplay) codeDisplay.style.display = 'none';
  const codeValue = document.getElementById('pairingCodeValue');
  if (codeValue) codeValue.textContent = '';
  const status = document.getElementById('pairingStatus');
  if (status) { status.textContent = ''; status.className = 'connect-status'; }
  const progress = document.getElementById('connectProgress');
  if (progress) progress.style.display = 'flex';
  const progressText = document.getElementById('connectProgressText');
  if (progressText) progressText.textContent = 'Gerando código de pareamento...';

  const phoneInput = document.getElementById('pairingPhone');
  const cleanPhone = zapPhone ? String(zapPhone).replace(/\D/g, '') : '';
  if (phoneInput) phoneInput.value = cleanPhone;

  currentConnectMethod = 'pairing';
  modal.classList.add('active');

  if (cleanPhone.length >= 10 && !(opts && opts.skipPair)) {
    // O codigo comeca a ser gerado imediatamente, sem clique em botao.
    autoGeneratePairingCode(zapId, cleanPhone);
  } else if (opts && opts.skipPair) {
    if (progress) progress.style.display = 'none';
    if (status) {
      status.textContent = 'Este Zap já está conectado. Altere o número para parear outro dispositivo.';
      status.className = 'connect-status ready';
    }
  } else {
    if (progress) progress.style.display = 'none';
    if (status) status.textContent = 'Digite o número do celular para gerar o código.';
    if (phoneInput) setTimeout(() => phoneInput.focus(), 50);
  }
}

function closeConnectModal() {
  stopPairingPoll();
  const modal = document.getElementById('connectModal');
  if (modal) modal.classList.remove('active');
  currentZapId = null;
}

function showPairingCode(zapId, code) {
  if (currentZapId == null) return;
  if (String(currentZapId) !== String(zapId)) return;

  stopPairingPoll();

  const progress = document.getElementById('connectProgress');
  if (progress) progress.style.display = 'none';
  const pairingForm = document.getElementById('pairingForm');
  // Mantem o campo do numero visivel para permitir corrigir e gerar outro.
  if (pairingForm) pairingForm.style.display = 'block';
  const codeDisplay = document.getElementById('pairingCodeDisplay');
  if (codeDisplay) codeDisplay.style.display = 'block';
  const codeValue = document.getElementById('pairingCodeValue');
  if (codeValue) codeValue.textContent = code;
  const status = document.getElementById('pairingStatus');
  if (status) {
    status.textContent = 'Código gerado! Copie e use no celular.';
    status.className = 'connect-status';
  }
}

function autoGeneratePairingCode(zapId, zapPhone) {
  const cleanPhone = zapPhone ? String(zapPhone).replace(/\D/g, '') : '';
  const status = document.getElementById('pairingStatus');
  const progress = document.getElementById('connectProgress');
  const progressText = document.getElementById('connectProgressText');

  stopPairingPoll();

  if (cleanPhone.length < 10) {
    if (progress) progress.style.display = 'none';
    if (status) {
      status.textContent = 'Digite o número do celular (DDI + DDD + número) para gerar o código.';
      status.className = 'connect-status';
    }
    return;
  }

  // Esconde um codigo antigo enquanto o novo e gerado.
  const codeDisplay = document.getElementById('pairingCodeDisplay');
  if (codeDisplay) codeDisplay.style.display = 'none';
  if (progress) progress.style.display = 'flex';
  if (progressText) progressText.textContent = 'Gerando código de pareamento...';
  if (status) { status.textContent = 'Aguarde enquanto o código é gerado...'; status.className = 'connect-status'; }

  let elapsed = 0;
  const tick = () => {
    elapsed += 5;
    if (!progress || progress.style.display === 'none') return;
    if (elapsed < 30) {
      if (progressText) progressText.textContent = `Iniciando WhatsApp Web... (${elapsed} ${elapsed === 1 ? 'segundo' : 'segundos'})`;
    } else if (elapsed < 60) {
      if (progressText) progressText.textContent = `Gerando código de pareamento... (${elapsed} ${elapsed === 1 ? 'segundo' : 'segundos'})`;
    } else {
      if (progressText) progressText.textContent = `Ainda processando... (${elapsed} ${elapsed === 1 ? 'segundo' : 'segundos'}) — pode demorar um pouco mais`;
    }
    pairingPollTimer = setTimeout(tick, 5000);
  };
  pairingPollTimer = setTimeout(tick, 5000);

  connectZapWithMethod(zapId, cleanPhone, 'pairing');
}


async function connectZapWithMethod(zapId, phone, method) {
  if (!window.electronAPI) { showAppAlert('Integração com WhatsApp não disponível.'); return; }

  const cleanPhone = phone ? String(phone).replace(/\D/g, '') : '';
  if (!cleanPhone) {
    const status = document.getElementById('pairingStatus');
    if (status) {
      status.textContent = 'Informe o número do celular para gerar o código.';
      status.className = 'connect-status error';
    }
    return;
  }

  if (serverManaged) {
    // No modo servidor o PC nao abre o WhatsApp: pedimos ao servidor que
    // pareie este zap e consultamos o codigo publicado no repo de dados.
    stopPairingPoll();

    const progress = document.getElementById('connectProgress');
    const progressText = document.getElementById('connectProgressText');
    const status = document.getElementById('pairingStatus');
    if (progress) progress.style.display = 'flex';
    if (progressText) progressText.textContent = 'Solicitando código ao servidor...';
    if (status) { status.textContent = 'Conectando ao servidor 24h...'; status.className = 'connect-status'; }

    try {
      if (window.electronAPI.serverConnectZap) {
        await window.electronAPI.serverConnectZap(zapId, cleanPhone);
      }
      if (window.electronAPI.serverSyncNow) {
        try { await window.electronAPI.serverSyncNow(); } catch (_) {}
      }
    } catch (_) {}

    // Polling: o servidor publica o codigo em pairing-codes.json e o app
    // sincroniza esse arquivo periodicamente. Consulta ate aparecer.
    const deadline = Date.now() + 5 * 60 * 1000;
    const poll = async () => {
      if (currentZapId == null || String(currentZapId) !== String(zapId)) return;
      try {
        const info = window.electronAPI.serverCurrentQr
          ? await window.electronAPI.serverCurrentQr(zapId)
          : null;
        if (info && info.pairingCode) {
          showPairingCode(zapId, info.pairingCode);
          return;
        }
        if (info && info.status === 'ready') {
          if (progress) progress.style.display = 'none';
          if (status) { status.textContent = 'Este Zap já está conectado.'; status.className = 'connect-status ready'; }
          return;
        }
      } catch (_) {}

      if (Date.now() > deadline) {
        if (progress) progress.style.display = 'none';
        if (status) {
          status.textContent = 'O servidor ainda não publicou o código. Confira se o Zap está ativo no servidor e tente novamente.';
          status.className = 'connect-status error';
        }
        return;
      }
      if (status) status.textContent = 'O servidor está gerando o código. Ele aparecerá aqui em instantes...';
      pairingPollTimer = setTimeout(poll, 3000);
    };
    poll();
    return;
  }

  const progress = document.getElementById('connectProgress');
  const progressText = document.getElementById('connectProgressText');
  if (progress) progress.style.display = 'flex';
  if (progressText) progressText.textContent = 'Gerando código...';

  try {
    const result = await window.electronAPI.whatsappConnect(zapId.toString(), cleanPhone, 'pairing');
    const zap = zapsData.find(z => String(z.id) === String(zapId));
    if (zap) {
      if (cleanPhone && !zap.phone) zap.phone = cleanPhone;
      zap.lastConnectMethod = 'pairing';
      saveZaps();
    }
    if (result && result.status === 'already_connected') {
      stopPairingPoll();
      if (progress) progress.style.display = 'none';
      const status = document.getElementById('pairingStatus');
      if (status) { status.textContent = 'Este Zap já está conectado.'; status.className = 'connect-status ready'; }
      setTimeout(closeConnectModal, 1200);
    } else if (result && (result.status === 'error' || result.status === 'readonly')) {
      stopPairingPoll();
      if (progress) progress.style.display = 'none';
      const status = document.getElementById('pairingStatus');
      if (status) {
        status.textContent = (result.status === 'readonly' ? '' : 'Erro: ') + (result.error || 'não foi possível gerar o código');
        status.className = 'connect-status error';
      }
    }
  } catch (error) {
    console.error('Erro ao conectar:', error);
    stopPairingPoll();
    if (progress) progress.style.display = 'none';
    const status = document.getElementById('pairingStatus');
    if (status) { status.textContent = 'Erro ao gerar código: ' + error.message; status.className = 'connect-status error'; }
  }
}

function updateZapStatus(zapId, status, error) {
  if (currentZapId == zapId) {
    const connectProgress = document.getElementById('connectProgress');
    const pairingStatus = document.getElementById('pairingStatus');

    if (status === 'connecting') {
      connectProgress.style.display = 'flex';
      document.getElementById('connectProgressText').textContent = 'Conectando...';
    } else if (status === 'waiting_qr' || status === 'waiting_pairing') {
      // O codigo chegou (ou esta chegando) por outro canal: mantem o spinner
      // ate showPairingCode exibir o codigo.
      if (!document.getElementById('pairingCodeValue').textContent) {
        connectProgress.style.display = 'flex';
      }
    } else if (status === 'pairing_accepted') {
      stopPairingPoll();
      // Celular ja aceitou o codigo - so falta sincronizar (watchdog de pareamento)
      connectProgress.style.display = 'none';
      pairingStatus.textContent = 'Código aceito! Sincronizando conversas...';
      pairingStatus.className = 'connect-status';
    } else if (status === 'authenticated') {
      stopPairingPoll();
      connectProgress.style.display = 'none';
      pairingStatus.textContent = 'Autenticado! Preparando sistema...';
      pairingStatus.className = 'connect-status';
    } else if (status === 'ready') {
      stopPairingPoll();
      connectProgress.style.display = 'none';
      pairingStatus.textContent = 'Conectado com sucesso!';
      pairingStatus.className = 'connect-status ready';
      setTimeout(closeConnectModal, 1500);
    } else if (status === 'auth_failure' || status === 'pairing_error') {
      stopPairingPoll();
      connectProgress.style.display = 'none';
      let friendlyMsg = error || 'Autenticação negada';

      if (error && (error.includes('query_link') || error.includes('not allowed') || error.includes('linked'))) {
        friendlyMsg = 'Não foi possível vincular. Verifique:\n1. O número está correto?\n2. O WhatsApp está aberto no celular?\n3. Já existe outro dispositivo vinculado?';
      }

      pairingStatus.textContent = 'Erro: ' + friendlyMsg;
      pairingStatus.className = 'connect-status error';
      const form = document.getElementById('pairingForm');
      if (form) form.style.display = 'block';
      const codeDisplay = document.getElementById('pairingCodeDisplay');
      if (codeDisplay) codeDisplay.style.display = 'none';
    } else if (status === 'disconnected') {
      stopPairingPoll();
      connectProgress.style.display = 'none';
      pairingStatus.textContent = 'Desconectado';
      pairingStatus.className = 'connect-status error';
    }
  }

  const zap = zapsData.find(z => z.id == zapId);
  if (zap) {
    const runtimeMap = {
      'connecting': 'connecting', 'waiting_qr': 'waiting_qr',
      'waiting_pairing': 'waiting_pairing', 'pairing_accepted': 'pairing_accepted',
      'authenticated': 'authenticated',
      'ready': 'ready', 'auth_failure': 'auth_failure', 'disconnected': 'disconnected'
    };
    const runtime = runtimeMap[status] || status;
    applyRuntimeStatus(zap, runtime);
    saveZaps();
    renderZaps(zapsData);

    // Refresh panel status if open for this zap
    if (currentPanelZapId != null && String(currentPanelZapId) === String(zapId)) {
      refreshPanelStatusUI(zapId);
      const info = getZapStatusInfo(zap);
      if (info.online) {
        loadPanelContacts(zapId);
      }
    }
  }
}

// ============================================
// Conversations Page
// ============================================
function initConversationsPage() {
  const zapSelector = document.getElementById('zapSelector');
  const sendChatBtn = document.getElementById('sendChatBtn');
  const chatInput = document.getElementById('chatInput');

  if (zapSelector) {
    zapSelector.addEventListener('change', (e) => {
      const zapId = e.target.value;
      conversationZapId = zapId || null;
      selectedConversation = null;
      renderedMessageKeys = new Set();
      conversationUnread.clear();
      setActiveChatOnServer(null);
      if (zapId) {
        loadConversations(zapId);
      } else {
        clearConversations();
      }
    });
  }

  if (sendChatBtn) {
    sendChatBtn.addEventListener('click', sendChatMessage);
  }

  if (chatInput) {
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage();
      }
    });
    chatInput.addEventListener('input', () => {
      chatInput.style.height = 'auto';
      chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
    });
  }

  updateZapSelector();
}

function updateZapSelector() {
  const selector = document.getElementById('zapSelector');
  if (!selector) return;

  const previous = selector.value;
  selector.innerHTML = '<option value="">Selecione um Zap</option>';
  zapsData.forEach(zap => {
    const opt = document.createElement('option');
    opt.value = zap.id;
    opt.textContent = `${zap.name} — ${zap.phone || 'sem número'}`;
    selector.appendChild(opt);
  });
  if (previous && zapsData.some(z => String(z.id) === String(previous))) {
    selector.value = previous;
  }
}

function setActiveChatOnServer(chatId) {
  if (!window.electronAPI || typeof window.electronAPI.whatsappSetActiveChat !== 'function') return;
  try {
    window.electronAPI.whatsappSetActiveChat(conversationZapId ? String(conversationZapId) : '', chatId ? String(chatId) : '');
  } catch (_) { /* ignora */ }
}

async function loadConversations(zapId) {
  const container = document.getElementById('conversationsList');
  if (!container) return;

  const requestId = ++conversationsRenderId;
  container._conversationsRenderComplete = false;
  container.innerHTML = '<div class="conversations-empty"><p>Carregando conversas...</p></div>';

  try {
    const conversations = await fetchZapConversations(zapId);
    if (requestId !== conversationsRenderId || String(conversationZapId) !== String(zapId)) return;
    renderConversations(conversations, zapId);
  } catch (error) {
    if (requestId !== conversationsRenderId) return;
    container.innerHTML = '<div class="conversations-empty"><p>Erro ao carregar conversas</p></div>';
  }
}

function isNumericName(value) {
  const s = String(value || '').trim();
  if (!s) return true;
  return /^[\d\s()+\-]*$/.test(s);
}

// Melhor nome disponível para exibir: prefere o nome salvo, cai para o número
function contactDisplayName(contact) {
  if (!contact) return 'Contato';
  const name = String(contact.name || '').trim();
  if (name && !isNumericName(name)) return name;
  return String(contact.number || name || 'Contato');
}

function contactInitials(contact) {
  const name = contactDisplayName(contact);
  if (isNumericName(name)) return name.slice(-2);
  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]);
  return name.slice(0, 2);
}

async function renderConversations(conversations, zapId) {
  const container = document.getElementById('conversationsList');
  if (!container) return;

  lastRenderedConversations = conversations || [];
  lastRenderedConversationsZapId = zapId;

  if (container._conversationSource === conversations && container._conversationsRenderComplete &&
      String(container.dataset.zapId || '') === String(zapId)) {
    filterConversationsDOM(container);
    return;
  }

  const renderId = ++conversationsRenderId;
  const isStale = () => renderId !== conversationsRenderId;
  container._conversationSource = conversations;
  container._conversationsRenderComplete = false;
  container.dataset.zapId = String(zapId);

  if (!conversations || conversations.length === 0) {
    container._conversationByChat = new Map();
    container._conversationRows = [];
    container._conversationFilterEmpty = null;
    container.innerHTML = '<div class="conversations-empty"><p>Nenhuma conversa ainda</p></div>';
    container._conversationsRenderComplete = true;
    return;
  }

  const list = [...conversations].sort((a, b) => {
    const ta = a.lastMessage ? (a.lastMessage.timestamp || 0) : 0;
    const tb = b.lastMessage ? (b.lastMessage.timestamp || 0) : 0;
    return tb - ta;
  });
  const byChat = new Map();
  for (const conv of list) byChat.set(conv.chatId, conv);
  container._conversationByChat = byChat;
  container.innerHTML = '';
  container.onclick = (event) => {
    const item = event.target.closest && event.target.closest('.conversation-item');
    if (!item || !container.contains(item)) return;
    const conv = byChat.get(item.dataset.chatId);
    if (conv) openChat(zapId, conv);
  };

  const timeCache = new Map();
  for (let start = 0; start < list.length; start += UI_LIST_BATCH_SIZE) {
    if (isStale()) return;
    let html = '';
    const end = Math.min(start + UI_LIST_BATCH_SIZE, list.length);
    for (let index = start; index < end; index++) {
      const conv = list[index];
      const lastMsg = conv.lastMessage;
      let lastMsgText = conversationPreviewText(lastMsg);
      if (lastMsg && lastMsg.fromMe) {
        lastMsgText = (lastMsg.isReply || lastMsg.origin === 'ai' ? 'IA: ' : 'Você: ') + lastMsgText;
      }
      const timestamp = lastMsg ? lastMsg.timestamp : 0;
      if (!timeCache.has(timestamp)) timeCache.set(timestamp, formatTime(timestamp));
      const lastMsgTime = timestamp ? timeCache.get(timestamp) : '';
      const unread = conversationUnread.get(conv.chatId) || 0;
      const name = contactDisplayName(conv.contact);
      const number = String(conv.contact ? conv.contact.number || '' : '');
      const search = escapeHtml(`${name} ${number} ${lastMsg && lastMsg.body || ''}`.toLowerCase());
      const active = selectedConversation && String(selectedConversation.chatId) === String(conv.chatId);
      html += `
        <div class="conversation-item${active ? ' active' : ''}" data-chat-id="${escapeHtml(conv.chatId)}" data-search="${search}">
          <div class="conversation-avatar">${escapeHtml(contactInitials(conv.contact))}</div>
          <div class="conversation-info">
            <div class="conversation-name">${escapeHtml(name)}</div>
            <div class="conversation-last-msg">${escapeHtml(lastMsgText)}</div>
          </div>
          <div class="conversation-meta">
            <div class="conversation-time">${escapeHtml(lastMsgTime)}</div>
            ${unread > 0 ? `<div class="conversation-badge">${unread > 99 ? '99+' : unread}</div>` : ''}
          </div>
        </div>`;
    }
    container.insertAdjacentHTML('beforeend', html);
    if (end < list.length) await yieldToUI();
  }

  container.insertAdjacentHTML('beforeend', '<div class="conversations-empty conversations-filter-empty" style="display:none;"><p>Nenhuma conversa encontrada para a busca</p></div>');
  container._conversationRows = Array.from(container.querySelectorAll('.conversation-item'));
  container._conversationFilterEmpty = container.querySelector('.conversations-filter-empty');
  container._conversationsRenderComplete = true;
  filterConversationsDOM(container);
}

function filterConversationsDOM(container) {
  if (!container || !container._conversationRows) return;
  const query = globalSearchQuery;
  let visible = 0;
  for (const row of container._conversationRows) {
    const match = !query || (row.dataset.search || '').includes(query);
    const wasVisible = row.style.display !== 'none';
    if (match !== wasVisible) row.style.display = match ? '' : 'none';
    if (match) visible++;
  }
  if (container._conversationFilterEmpty) {
    container._conversationFilterEmpty.style.display = visible ? 'none' : '';
  }
}

function clearConversations() {
  conversationsRenderId++;
  lastRenderedConversations = null;
  lastRenderedConversationsZapId = null;
  conversationUnread.clear();
  const container = document.getElementById('conversationsList');
  if (container) {
    container._conversationSource = null;
    container._conversationRows = null;
    container._conversationByChat = null;
    container._conversationFilterEmpty = null;
    container._conversationsRenderComplete = false;
    container.innerHTML = '<div class="conversations-empty"><p>Selecione um Zap para ver as conversas</p></div>';
  }
  clearChat();
}

async function openChat(zapId, conversation, opts) {
  if (!conversation || !conversation.contact) return;
  const forceReload = !!(opts && opts.forceReload);
  const sameChat = selectedConversation && String(selectedConversation.chatId) === String(conversation.chatId);

  selectedConversation = conversation;
  conversationZapId = zapId;
  conversationUnread.delete(conversation.chatId);

  // Header
  document.getElementById('chatContactName').textContent = contactDisplayName(conversation.contact);
  const rawNumber = String(conversation.contact.number || '');
  document.getElementById('chatContactStatus').textContent = rawNumber && !rawNumber.startsWith('+') ? `+${rawNumber}` : rawNumber;
  const avatar = document.getElementById('chatAvatar');
  if (avatar) {
    avatar.classList.add('chat-avatar-initials');
    avatar.textContent = contactInitials(conversation.contact);
  }

  // Highlight selected conversation (e limpa o contador de não lidas)
  document.querySelectorAll('.conversation-item').forEach(item => {
    item.classList.remove('active');
    if (item.dataset.chatId === conversation.chatId) {
      item.classList.add('active');
      const badge = item.querySelector('.conversation-badge');
      if (badge) badge.remove();
    }
  });

  // Show input area + tell the manager which chat is open (para detecção de "digitando")
  document.getElementById('chatInputArea').style.display = 'flex';
  setActiveChatOnServer(conversation.chatId);

  if (sameChat && !forceReload) return;

  stopChatMediaPlayback();
  renderedMessageKeys = new Set();
  const container = document.getElementById('chatMessages');
  if (container) {
    container.innerHTML = '<div class="chat-empty"><p>Carregando histórico...</p></div>';
  }

  // Histórico completo direto do WhatsApp (recebidas, suas e da IA) + cache em memória
  try {
    if (window.electronAPI.whatsappChatHistory) {
      const messages = await window.electronAPI.whatsappChatHistory(zapId.toString(), conversation.chatId, 80);
      renderChatMessages(messages);
      return;
    }
  } catch (error) {
    console.error('Erro ao carregar histórico do WhatsApp:', error);
  }

  try {
    const messages = await window.electronAPI.whatsappMessages(zapId.toString(), conversation.chatId);
    renderChatMessages(messages);
  } catch (error) {
    console.error('Erro ao carregar mensagens:', error);
  }
}

function chatMessageKey(msg) {
  if (!msg) return '';
  if (msg.id) return String(msg.id);
  return `${msg.fromMe ? 'me' : 'them'}-${msg.timestamp || 0}-${String(msg.body || '').slice(0, 24)}`;
}

function messageClass(msg) {
  if (msg.isReply || msg.origin === 'ai') return 'ai-reply';
  if (msg.fromMe) return 'outgoing';
  return 'incoming';
}

function messageAuthor(msg) {
  if (msg.isReply || msg.origin === 'ai') return 'IA';
  if (msg.fromMe) return 'Você';
  return '';
}

// --- Midia no historico da conversa (audio, imagem, figurinha, video) ---
// O historico so trazia o texto "[midia]". Agora cada mensagem de midia vira um
// card: audio com play + linha de progresso e imagem/figurinha aparecendo.
const chatMediaCache = new Map();   // chave da mensagem -> Promise<{ url, mimetype }>
const chatMediaBlobs = [];          // blob: URLs criadas (para revogar)
const chatAudioPlayers = new Set(); // <audio> ativos (pausados ao trocar de conversa)
let chatMediaObserver = null;

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function sniffMediaBytes(bytes) {
  if (!bytes || bytes.length < 12) return '';
  const b = bytes;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'audio/ogg';
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'video/mp4';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  return '';
}

function normalizeChatMediaMime(mime, type, bytes) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  const sniffed = sniffMediaBytes(bytes);
  if (clean && clean !== 'application/octet-stream') {
    // O tipo "de verdade" manda: se o mime veio trocado (audio x imagem),
    // o navegador nao conseguiria exibir o conteudo.
    if (sniffed && sniffed.split('/')[0] !== clean.split('/')[0]) return sniffed;
    return clean;
  }
  if (sniffed) return sniffed;
  const t = String(type || '').toLowerCase();
  if (t === 'image') return 'image/jpeg';
  if (t === 'sticker') return 'image/webp';
  if (t === 'video' || t === 'gif') return 'video/mp4';
  return 'audio/ogg';
}

function formatMediaDuration(value) {
  const total = Math.max(0, Math.round(Number(value) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Tipo de midia da mensagem (vazio = sem midia exibivel: texto/documento)
function chatMediaKind(msg) {
  if (!msg) return '';
  const t = String(msg.type || '').toLowerCase();
  if (t === 'ptt' || t === 'audio') return 'audio';
  if (t === 'image') return 'image';
  if (t === 'sticker') return 'sticker';
  if (t === 'video' || t === 'gif') return 'video';
  const mime = String(msg.mimetype || '').toLowerCase();
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'image/webp') return 'sticker';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (!msg.hasMedia) return '';
  const body = String(msg.body || '').trim().toUpperCase();
  if (body === '[AUDIO]' || body === '[ÁUDIO]') return 'audio';
  return '';
}

const CHAT_MEDIA_PLACEHOLDER_RE = /^\[(audio|áudio|midia|mídia|imagem|figurinha|sticker|vídeo|video|documento)\]$/i;

function chatMessageText(msg, kind) {
  const body = String(msg.body || '').trim();
  if (kind && (!body || CHAT_MEDIA_PLACEHOLDER_RE.test(body))) return '';
  if (!body) return msg.hasMedia ? '[mídia]' : '';
  return body;
}

// Texto curto para a lista de conversas (imagem/audio/figurinha viram rotulo)
function conversationPreviewText(msg) {
  if (!msg) return 'Nenhuma mensagem';
  const body = String(msg.body || '').trim();
  const kind = chatMediaKind(msg);
  if (kind) {
    const label = kind === 'audio' ? 'Áudio'
      : kind === 'image' ? 'Imagem'
        : kind === 'sticker' ? 'Figurinha'
          : 'Vídeo';
    if (!body || CHAT_MEDIA_PLACEHOLDER_RE.test(body)) return label;
    return body.substring(0, 46);
  }
  return body.substring(0, 46) || (msg.hasMedia ? '[mídia]' : 'Nenhuma mensagem');
}

// Baixa a midia uma unica vez por mensagem e devolve uma blob: URL local
function fetchChatMediaUrl(msg) {
  const key = chatMessageKey(msg);
  if (!key) return Promise.reject(new Error('Mensagem sem identificador.'));
  const cached = chatMediaCache.get(key);
  if (cached) return cached;

  const chatId = selectedConversation ? selectedConversation.chatId : '';
  const promise = (async () => {
    if (!window.electronAPI || !window.electronAPI.whatsappChatMedia) {
      throw new Error('Versao sem suporte a midia no historico.');
    }
    const res = await window.electronAPI.whatsappChatMedia(
      String(conversationZapId || ''),
      chatId,
      key,
      { type: msg.type || '', mimetype: msg.mimetype || '', fromMe: !!msg.fromMe }
    );
    if (!res || !res.success || !res.data) {
      throw new Error((res && res.error) || 'Não foi possível carregar esta mídia.');
    }
    const bytes = base64ToBytes(res.data);
    const mime = normalizeChatMediaMime(res.mimetype || msg.mimetype, msg.type || res.type, bytes);
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    chatMediaBlobs.push(url);
    trimChatMediaCache();
    return { url, mimetype: mime };
  })();

  chatMediaCache.set(key, promise);
  promise.catch(() => { chatMediaCache.delete(key); });
  return promise;
}

function trimChatMediaCache() {
  if (chatMediaCache.size <= 150) return;
  chatMediaCache.clear();
  chatMediaBlobs.forEach((url) => { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } });
  chatMediaBlobs.length = 0;
}

function stopChatMediaPlayback() {
  chatAudioPlayers.forEach((audio) => { try { audio.pause(); } catch (_) { /* ignore */ } });
  chatAudioPlayers.clear();
}

// Carrega a midia visual so quando o card chega perto da area visivel
function observeChatMedia(el, load) {
  if (typeof IntersectionObserver !== 'function') { load(); return; }
  if (!chatMediaObserver) {
    const root = document.getElementById('chatMessages');
    chatMediaObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const fn = entry.target.__chatMediaLoad;
        try { chatMediaObserver.unobserve(entry.target); } catch (_) { /* ignore */ }
        if (typeof fn === 'function') fn();
      });
    }, { root: root || null, rootMargin: '300px 0px', threshold: 0 });
  }
  el.__chatMediaLoad = load;
  chatMediaObserver.observe(el);
}

const CHAT_ICON_PLAY = '<svg class="chat-audio-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.28-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14z"/></svg>';
const CHAT_ICON_PAUSE = '<svg class="chat-audio-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/></svg>';

// Card de audio: play/pause, linha com ponto que anda com a reproducao
function buildChatAudioCard(msg) {
  const wrap = document.createElement('div');
  wrap.className = 'chat-audio';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chat-audio-play';
  btn.title = 'Reproduzir áudio';
  btn.setAttribute('aria-label', 'Reproduzir áudio');
  btn.innerHTML = `<span class="chat-audio-icon">${CHAT_ICON_PLAY}</span><span class="chat-audio-spinner" aria-hidden="true"></span>`;

  const main = document.createElement('div');
  main.className = 'chat-audio-main';

  const track = document.createElement('div');
  track.className = 'chat-audio-track';
  track.tabIndex = 0;
  track.setAttribute('role', 'slider');
  track.setAttribute('aria-label', 'Progresso do áudio');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', '0');
  track.innerHTML = '<div class="chat-audio-rail"></div><div class="chat-audio-progress"></div><div class="chat-audio-dot"></div>';

  const meta = document.createElement('div');
  meta.className = 'chat-audio-meta';
  const status = document.createElement('span');
  status.className = 'chat-audio-status';
  status.textContent = 'Áudio';
  const time = document.createElement('span');
  time.className = 'chat-audio-time';
  time.textContent = '0:00';
  meta.appendChild(status);
  meta.appendChild(time);

  main.appendChild(track);
  main.appendChild(meta);
  wrap.appendChild(btn);
  wrap.appendChild(main);

  const progress = track.querySelector('.chat-audio-progress');
  const dot = track.querySelector('.chat-audio-dot');
  const icon = btn.querySelector('.chat-audio-icon');

  let audio = null;
  let loading = false;

  const paint = () => {
    const duration = (audio && isFinite(audio.duration) && audio.duration > 0) ? audio.duration : 0;
    const current = audio ? Math.min(audio.currentTime || 0, duration || (audio.currentTime || 0)) : 0;
    const pct = duration > 0 ? Math.max(0, Math.min(100, (current / duration) * 100)) : 0;
    progress.style.width = pct + '%';
    dot.style.left = pct + '%';
    track.setAttribute('aria-valuenow', String(Math.round(pct)));
    time.textContent = duration > 0
      ? `${formatMediaDuration(current)} / ${formatMediaDuration(duration)}`
      : formatMediaDuration(current);
  };

  const setState = (state) => {
    btn.classList.toggle('is-playing', state === 'playing');
    btn.classList.toggle('is-loading', state === 'loading');
    btn.disabled = state === 'loading';
    icon.innerHTML = state === 'playing' ? CHAT_ICON_PAUSE : CHAT_ICON_PLAY;
    btn.title = state === 'playing' ? 'Pausar áudio' : 'Reproduzir áudio';
    btn.setAttribute('aria-label', btn.title);
  };

  const fail = (text) => {
    loading = false;
    if (audio) {
      try { audio.pause(); } catch (_) { /* ignore */ }
      chatAudioPlayers.delete(audio);
      audio = null;
    }
    setState('idle');
    wrap.classList.add('chat-audio-error');
    status.textContent = text || 'Áudio indisponível';
    btn.title = 'Tentar carregar o áudio novamente';
    btn.setAttribute('aria-label', btn.title);
  };

  const ensureAudio = async () => {
    if (audio) return audio;
    loading = true;
    setState('loading');
    status.textContent = 'Carregando áudio...';
    try {
      const { url } = await fetchChatMediaUrl(msg);
      const el = new Audio(url);
      el.preload = 'metadata';
      el.addEventListener('timeupdate', paint);
      el.addEventListener('loadedmetadata', () => {
        status.textContent = 'Áudio';
        paint();
      });
      el.addEventListener('play', () => setState('playing'));
      el.addEventListener('pause', () => setState('idle'));
      el.addEventListener('ended', () => { setState('idle'); paint(); });
      el.addEventListener('error', () => fail('Áudio indisponível'));
      chatAudioPlayers.add(el);
      audio = el;
      loading = false;
      wrap.classList.remove('chat-audio-error');
      setState('idle');
      status.textContent = 'Áudio';
      return audio;
    } catch (e) {
      fail('Áudio indisponível');
      return null;
    }
  };

  btn.addEventListener('click', async () => {
    if (loading) return;
    const el = await ensureAudio();
    if (!el) return;
    try {
      if (el.paused) {
        if (el.ended || (isFinite(el.duration) && el.duration > 0 && el.currentTime >= el.duration - 0.05)) {
          el.currentTime = 0;
        }
        await el.play();
      } else {
        el.pause();
      }
    } catch (_) {
      status.textContent = 'Não foi possível reproduzir';
    }
  });

  const seekTo = (clientX) => {
    if (!audio || !isFinite(audio.duration) || audio.duration <= 0) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    audio.currentTime = ratio * audio.duration;
    paint();
  };

  let dragging = false;
  track.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    if (!audio) { btn.click(); return; }
    dragging = true;
    try { track.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    seekTo(event.clientX);
  });
  track.addEventListener('pointermove', (event) => { if (dragging) seekTo(event.clientX); });
  track.addEventListener('pointerup', (event) => {
    dragging = false;
    try { track.releasePointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  });
  track.addEventListener('pointercancel', () => { dragging = false; });
  track.addEventListener('keydown', (event) => {
    if (!audio) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const delta = event.key === 'ArrowRight' ? 5 : -5;
      const duration = isFinite(audio.duration) ? audio.duration : 0;
      audio.currentTime = Math.max(0, Math.min(duration || 0, (audio.currentTime || 0) + delta));
      paint();
      event.preventDefault();
    } else if (event.key === ' ' || event.key === 'Enter') {
      btn.click();
      event.preventDefault();
    }
  });

  return wrap;
}

// Imagem, figurinha e video aparecem no proprio historico
function buildChatVisualMedia(msg, kind) {
  const wrap = document.createElement('div');
  wrap.className = `chat-media chat-media-${kind} is-loading`;

  const skel = document.createElement('div');
  skel.className = 'chat-media-skel';
  wrap.appendChild(skel);

  let el = null;
  const showError = (text) => {
    loadingDone();
    if (el && el.parentNode) el.remove();
    wrap.classList.add('is-error');
    const err = document.createElement('span');
    err.className = 'chat-media-error';
    err.textContent = text;
    wrap.appendChild(err);
  };
  const loadingDone = () => {
    wrap.classList.remove('is-loading');
    if (skel.parentNode) skel.remove();
  };

  const load = async () => {
    try {
      const { url } = await fetchChatMediaUrl(msg);
      if (kind === 'video') {
        const video = document.createElement('video');
        video.className = 'chat-media-video';
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.addEventListener('loadeddata', loadingDone);
        video.addEventListener('error', () => showError('Vídeo indisponível'));
        video.src = url;
        el = video;
        wrap.appendChild(video);
      } else {
        const img = document.createElement('img');
        img.className = kind === 'sticker' ? 'chat-sticker-img' : 'chat-media-img';
        img.alt = kind === 'sticker' ? 'Figurinha' : 'Imagem';
        img.decoding = 'async';
        img.addEventListener('load', loadingDone);
        img.addEventListener('error', () => showError(kind === 'sticker' ? 'Figurinha indisponível' : 'Imagem indisponível'));
        img.src = url;
        el = img;
        wrap.appendChild(img);
      }
    } catch (e) {
      showError(kind === 'sticker' ? 'Figurinha indisponível' : (kind === 'video' ? 'Vídeo indisponível' : 'Imagem indisponível'));
    }
  };

  observeChatMedia(wrap, load);
  return wrap;
}

function buildChatMediaEl(msg, kind) {
  if (kind === 'audio') return buildChatAudioCard(msg);
  return buildChatVisualMedia(msg, kind);
}

// Monta a bolha inteira (autor, midia, texto e hora)
function buildChatMessageEl(msg) {
  const div = document.createElement('div');
  const kind = chatMediaKind(msg);
  const key = chatMessageKey(msg);
  div.className = `chat-message ${messageClass(msg)}`;
  if (kind === 'sticker') div.classList.add('chat-message-sticker');
  if (key) div.dataset.msgId = key;

  const author = messageAuthor(msg);
  if (author) {
    const authorEl = document.createElement('div');
    authorEl.className = 'chat-message-author';
    authorEl.textContent = author;
    div.appendChild(authorEl);
  }

  if (kind) div.appendChild(buildChatMediaEl(msg, kind));

  const text = chatMessageText(msg, kind);
  if (text) {
    const textEl = document.createElement('div');
    textEl.className = 'chat-message-text';
    textEl.textContent = text;
    div.appendChild(textEl);
  }

  const timeEl = document.createElement('div');
  timeEl.className = 'chat-message-time';
  timeEl.textContent = formatTime(msg.timestamp);
  div.appendChild(timeEl);

  return div;
}

function appendChatMessage(msg, opts) {
  const container = document.getElementById('chatMessages');
  if (!container) return;

  const placeholder = container.querySelector('.chat-empty');
  if (placeholder) container.innerHTML = '';

  const key = chatMessageKey(msg);
  if (key && renderedMessageKeys.has(key)) return;
  if (key) renderedMessageKeys.add(key);

  const el = buildChatMessageEl(msg);

  if (opts && opts.beforeTyping) {
    const typing = container.querySelector('.typing-indicator');
    if (typing) container.insertBefore(el, typing);
    else container.appendChild(el);
  } else {
    container.appendChild(el);
  }

  container.scrollTop = container.scrollHeight;
}

function renderChatMessages(messages) {
  const container = document.getElementById('chatMessages');
  if (!container) return;

  stopChatMediaPlayback();
  if (chatMediaObserver) {
    try { chatMediaObserver.disconnect(); } catch (_) { /* ignore */ }
    chatMediaObserver = null;
  }
  renderedMessageKeys = new Set();

  if (!messages || messages.length === 0) {
    container.innerHTML = `
      <div class="chat-empty">
        <svg viewBox="0 0 24 24" width="52" height="52" fill="none" stroke="currentColor" stroke-width="1.4">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        <p>Nenhuma mensagem ainda</p>
        <span class="chat-empty-hint">Envie uma mensagem abaixo ou aguarde o contato escrever</span>
      </div>
    `;
    return;
  }

  const ordered = messages.slice().sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  container.innerHTML = '';
  const frag = document.createDocumentFragment();
  ordered.forEach(msg => {
    const key = chatMessageKey(msg);
    if (key) renderedMessageKeys.add(key);
    frag.appendChild(buildChatMessageEl(msg));
  });
  container.appendChild(frag);
  container.scrollTop = container.scrollHeight;
}

function clearChat() {
  const container = document.getElementById('chatMessages');
  if (container) {
    container.innerHTML = `
      <div class="chat-empty">
        <svg viewBox="0 0 24 24" width="52" height="52" fill="none" stroke="currentColor" stroke-width="1.4">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        <p>Selecione uma conversa para visualizar</p>
        <span class="chat-empty-hint">O histórico completo aparece aqui, com mensagens recebidas, suas e da IA</span>
      </div>
    `;
  }
  renderedMessageKeys = new Set();
  stopChatMediaPlayback();
  if (chatMediaObserver) {
    try { chatMediaObserver.disconnect(); } catch (_) { /* ignore */ }
    chatMediaObserver = null;
  }
  const inputArea = document.getElementById('chatInputArea');
  if (inputArea) inputArea.style.display = 'none';
  const avatar = document.getElementById('chatAvatar');
  if (avatar) {
    avatar.classList.remove('chat-avatar-initials');
    avatar.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
  }
  setActiveChatOnServer(null);
}

async function sendChatMessage() {
  const input = document.getElementById('chatInput');
  const message = input.value.trim();
  if (!message || !selectedConversation || !conversationZapId) return;

  input.value = '';
  input.style.height = 'auto';

  try {
    // Envio manual: o main.js marca como resposta do dono, então a IA não responde por cima.
    // O manager registra e emite a mensagem, então ela aparece no histórico em tempo real.
    if (selectedConversation && typeof window.electronAPI.whatsappSetActiveChat === 'function') {
      window.electronAPI.whatsappSetActiveChat(conversationZapId.toString(), selectedConversation.chatId);
    }
    await window.electronAPI.whatsappSend(
      conversationZapId.toString(),
      selectedConversation.contact.number,
      message,
      selectedConversation.chatId
    );
  } catch (error) {
    console.error('Erro ao enviar mensagem:', error);
    showAppAlert('Erro ao enviar mensagem: ' + error.message);
  }
}

function playIncomingSound() {
  try {
    if (!incomingSoundCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      incomingSoundCtx = new Ctx();
    }
    const ctx = incomingSoundCtx;
    if (ctx.state === 'suspended') ctx.resume();

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(1174.66, now + 0.09);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.18, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
  } catch (_) { /* som indisponivel */ }
}

function handleIncomingMessage(data) {
  if (!data) return;
  const zapId = data.zapId;
  const chatId = data.chat ? data.chat.id : (data.from || '');

  const zapSelector = document.getElementById('zapSelector');
  const viewingZap = zapSelector && String(zapSelector.value) === String(zapId);
  const chatOpen = selectedConversation && String(selectedConversation.chatId) === String(chatId);

  // Mensagem recebida de contato: som + contador de não lidas
  if (!data.fromMe) {
    playIncomingSound();
    if (!chatOpen) {
      conversationUnread.set(chatId, (conversationUnread.get(chatId) || 0) + 1);
    }
  }

  // Atualiza a lista de conversas do Zap aberto (ordem, prévia, não lidas)
  if (viewingZap) {
    loadConversations(zapId);
  }

  // Atualiza o chat se esta conversa estiver aberta
  if (chatOpen) {
    const isAi = data.isReply || data.origin === 'ai';
    const msg = {
      id: data.id,
      body: isAi ? (data.reply || data.body) : data.body,
      fromMe: !!data.fromMe,
      isReply: isAi,
      origin: data.origin,
      hasMedia: data.hasMedia,
      type: data.type,
      mimetype: data.mimetype,
      timestamp: data.timestamp || (Date.now() / 1000)
    };
    appendChatMessage(msg, { beforeTyping: true });
  }
}

function formatTime(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return TIME_FORMATTER.format(date);
}

// ============================================
// Training System
// ============================================
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateShort(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  return SHORT_DATE_FORMATTER.format(date);
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function createThumb(base64, maxDim = 120) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let w = img.width;
      let h = img.height;
      if (w > h) {
        if (w > maxDim) { h = Math.round(h * maxDim / w); w = maxDim; }
      } else {
        if (h > maxDim) { w = Math.round(w * maxDim / h); h = maxDim; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => resolve(base64);
    img.src = base64;
  });
}

async function persistTrainings(deletedFiles = []) {
  if (!window.electronAPI) return;
  try {
    await window.electronAPI.saveTrainings(trainingsData, deletedFiles);
  } catch (e) {
    console.error('Erro ao salvar treinamentos:', e);
    showAppAlert('Erro ao salvar treinamentos.');
  }
}

function renderTrainingZapsList() {
  const container = document.getElementById('trainingZapsList');
  if (!container) return;

  if (zapsData.length === 0) {
    container.innerHTML = '<p class="empty-hint">Nenhum Zap criado ainda. Crie um Zap primeiro.</p>';
    return;
  }

  const list = globalSearchQuery
    ? zapsData.filter(zap => zapMatchesSearch(zap, globalSearchQuery)
        || (trainingsData[String(zap.id)] || []).some(t => searchMatches(t.title, globalSearchQuery)))
    : zapsData;

  if (list.length === 0) {
    container.innerHTML = '<p class="empty-hint">Nenhum resultado para a busca.</p>';
    return;
  }

  container.innerHTML = '';
  list.forEach(zap => {
    const count = (trainingsData[String(zap.id)] || []).length;
    const item = document.createElement('div');
    item.className = 'training-zap-item';
    item.innerHTML = `
      <div class="training-zap-info">
        <div class="training-zap-name-row">
          <span class="training-zap-name">${escapeHtml(zap.name)}</span>
          <button type="button" class="training-zap-copy" title="Copiar número" aria-label="Copiar número">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
        </div>
        <span class="training-zap-phone">${escapeHtml(zap.phone)}</span>
      </div>
      <div class="training-zap-meta">
        <span class="training-zap-count">${count} treinamento${count === 1 ? '' : 's'}</span>
        <span class="training-zap-arrow">&rsaquo;</span>
      </div>
    `;
    item.addEventListener('click', () => openTrainingEditor(zap.id));

    const copyBtn = item.querySelector('.training-zap-copy');
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(zap.phone).then(() => {
        const orig = copyBtn.innerHTML;
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
        setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.innerHTML = orig;
        }, 1600);
      }).catch(() => {});
    });

    container.appendChild(item);
  });
}

function openTrainingEditor(zapId) {
  currentTrainingZapId = String(zapId);
  const zap = zapsData.find(z => String(z.id) === String(zapId));
  const zapsView = document.getElementById('trainingZapsView');
  const editorView = document.getElementById('trainingEditorView');
  if (zapsView) zapsView.style.display = 'none';
  if (editorView) editorView.style.display = 'block';
  const title = document.getElementById('trainingEditorTitle');
  if (title) title.textContent = zap ? `Treinamentos — ${zap.name}` : 'Treinamentos';
  renderTrainingsList();
}

function closeTrainingEditor() {
  currentTrainingZapId = null;
  const zapsView = document.getElementById('trainingZapsView');
  const editorView = document.getElementById('trainingEditorView');
  if (zapsView) zapsView.style.display = 'block';
  if (editorView) editorView.style.display = 'none';
}

function renderTrainingsList() {
  const container = document.getElementById('trainingsList');
  if (!container || currentTrainingZapId == null) return;

  const list = trainingsData[String(currentTrainingZapId)] || [];
  const library = document.getElementById('imageLibrary');
  if (library) library.style.display = list.length ? '' : 'none';
  renderImageLibrary();

  if (list.length === 0) {
    container.innerHTML = '<p class="empty-hint">Nenhum treinamento ainda. Clique em "Adicionar Treinamento" para começar.</p>';
    return;
  }

  const visible = globalSearchQuery
    ? list.filter(t => searchMatches(t.title, globalSearchQuery))
    : list;

  if (visible.length === 0) {
    container.innerHTML = '<p class="empty-hint">Nenhum treinamento encontrado para a busca.</p>';
    return;
  }

  container.innerHTML = '';
  visible.forEach(t => {
    const imgs = Array.isArray(t.images) ? t.images : [];
    const lnks = Array.isArray(t.links) ? t.links : [];
    const item = document.createElement('div');
    item.className = 'training-item' + (t.enabled === false ? ' disabled' : '');
    item.innerHTML = `
      <div class="training-item-main">
        <div class="training-item-title">${escapeHtml(t.title || 'Sem título')}</div>
        ${imgs.length ? `<div class="training-item-thumbs">${imgs.map(i => `<img src="${i.thumb || i.data || ''}" alt="" class="training-item-thumb">`).join('')}</div>` : ''}
        ${lnks.length ? `<div class="training-item-links">${lnks.length} link${lnks.length === 1 ? '' : 's'}</div>` : ''}
      </div>
      <div class="training-item-actions">
        <button type="button" class="train-act" data-action="toggle" data-id="${t.id}" title="${t.enabled === false ? 'Ativar' : 'Desativar'}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18.36 6.64a9 9 0 1 1-12.73 0"/>
            <line x1="12" y1="2" x2="12" y2="12"/>
          </svg>
        </button>
        <button type="button" class="train-act" data-action="edit" data-id="${t.id}" title="Editar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>
          </svg>
        </button>
        <button type="button" class="train-act danger" data-action="delete" data-id="${t.id}" title="Excluir">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
          </svg>
        </button>
      </div>
    `;
    container.appendChild(item);
  });
}

function renderImageLibrary() {
  const grid = document.getElementById('imageLibraryGrid');
  const count = document.getElementById('imageLibraryCount');
  if (!grid) return;

  const items = [];
  Object.keys(trainingsData || {}).forEach(zapId => {
    const zap = zapsData.find(z => String(z.id) === String(zapId));
    (trainingsData[zapId] || []).forEach(t => {
      (Array.isArray(t.images) ? t.images : []).forEach(img => {
        if (!img) return;
        items.push({
          img,
          zapName: zap ? zap.name : 'Zap',
          trainingTitle: t.title || 'Sem título'
        });
      });
    });
  });

  if (count) count.textContent = items.length ? `${items.length} imagem${items.length === 1 ? '' : 's'}` : '';

  if (items.length === 0) {
    grid.innerHTML = '<p class="empty-hint">Nenhuma imagem adicionada ainda.</p>';
    return;
  }

  grid.innerHTML = items.map((it, i) => `
    <button type="button" class="image-library-item" data-index="${i}" title="${escapeHtml(it.img.filename || 'Imagem')}">
      <img src="${it.img.thumb || it.img.data || ''}" alt="${escapeHtml(it.img.filename || 'Imagem')}">
      <span class="image-library-label">${escapeHtml(it.zapName)}</span>
    </button>
  `).join('');

  grid.querySelectorAll('[data-index]').forEach(btn => {
    btn.addEventListener('click', () => {
      const it = items[parseInt(btn.dataset.index, 10)];
      if (it) openImageViewer(it);
    });
  });
}

function openImageViewer(item) {
  const modal = document.getElementById('imageViewerModal');
  if (!modal) return;
  document.getElementById('imageViewerTitle').textContent = item.img.filename || 'Imagem';
  const img = document.getElementById('imageViewerImg');
  img.src = item.img.data || item.img.thumb || '';
  const parts = [item.zapName, item.trainingTitle];
  if (item.img.description) parts.push(item.img.description);
  document.getElementById('imageViewerCaption').textContent = parts.join(' · ');
  modal.classList.add('active');
}

function closeImageViewer() {
  const modal = document.getElementById('imageViewerModal');
  if (modal) modal.classList.remove('active');
  const img = document.getElementById('imageViewerImg');
  if (img) img.src = '';
}

function updateTrainingCharCount() {
  const el = document.getElementById('trainingCharCount');
  const content = document.getElementById('trainingContent');
  if (el && content) {
    el.textContent = `${content.value.length} caracteres`;
  }
}

function renderModalImages() {
  const container = document.getElementById('trainingImagesList');
  if (!container) return;

  if (modalPendingImages.length === 0) {
    container.innerHTML = '<p class="form-hint" style="margin-top:8px;margin-bottom:0">Nenhuma imagem adicionada.</p>';
    return;
  }

  container.innerHTML = '';
  modalPendingImages.forEach((img, idx) => {
    const div = document.createElement('div');
    div.className = 'modal-image-item';
    const thumb = img.thumb || img.data || '';
    div.innerHTML = `
      <img src="${thumb}" alt="${escapeHtml(img.filename || 'imagem')}" class="modal-image-thumb">
      <div class="modal-image-info">
        <div class="modal-image-name">${escapeHtml(img.filename || 'imagem')}</div>
        <input type="text" class="modal-image-name-field" placeholder="Nome (exemplo: Cardápio de salgados)" value="${escapeHtml(img.name || '')}" data-idx="${idx}">
        <input type="text" class="modal-image-desc" placeholder="Sobre o que é esta imagem" value="${escapeHtml(img.description || '')}" data-idx="${idx}">
      </div>
      <button type="button" class="modal-image-remove" data-idx="${idx}" title="Remover">&times;</button>
    `;
    container.appendChild(div);
  });

  container.querySelectorAll('.modal-image-name-field').forEach(input => {
    input.addEventListener('input', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      if (modalPendingImages[idx]) {
        modalPendingImages[idx].name = e.target.value;
      }
    });
  });

  container.querySelectorAll('.modal-image-desc').forEach(input => {
    input.addEventListener('input', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      if (modalPendingImages[idx]) {
        modalPendingImages[idx].description = e.target.value;
      }
    });
  });

  container.querySelectorAll('.modal-image-remove').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const idx = parseInt(e.currentTarget.dataset.idx, 10);
      const img = modalPendingImages[idx];
      if (img && img.file) {
        modalDeletedFiles.push(img.file);
      }
      modalPendingImages.splice(idx, 1);
      renderModalImages();
    });
  });
}

function renderModalLinks() {
  const container = document.getElementById('trainingLinksList');
  if (!container) return;

  if (modalPendingLinks.length === 0) {
    container.innerHTML = '<p class="form-hint" style="margin-top:8px;margin-bottom:0">Nenhum link adicionado.</p>';
    return;
  }

  container.innerHTML = '';
  modalPendingLinks.forEach((lk, idx) => {
    const div = document.createElement('div');
    div.className = 'modal-link-item';
    div.innerHTML = `
      <div class="modal-image-info">
        <div class="modal-image-name">${escapeHtml(lk.url || '')}</div>
        <input type="text" class="modal-link-url" placeholder="https://..." value="${escapeHtml(lk.url || '')}" data-idx="${idx}">
        <input type="text" class="modal-image-desc" placeholder="Nome ou descrição do link" value="${escapeHtml(lk.description || '')}" data-idx="${idx}">
      </div>
      <button type="button" class="modal-link-remove" data-idx="${idx}" title="Remover">&times;</button>
    `;
    container.appendChild(div);
  });

  container.querySelectorAll('.modal-link-url').forEach(input => {
    input.addEventListener('input', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      if (modalPendingLinks[idx]) modalPendingLinks[idx].url = e.target.value;
    });
  });

  container.querySelectorAll('.modal-image-desc').forEach(input => {
    input.addEventListener('input', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      if (modalPendingLinks[idx]) modalPendingLinks[idx].description = e.target.value;
    });
  });

  container.querySelectorAll('.modal-link-remove').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const idx = parseInt(e.currentTarget.dataset.idx, 10);
      modalPendingLinks.splice(idx, 1);
      renderModalLinks();
    });
  });
}

function addTrainingLinkFromInputs() {
  const urlInput = document.getElementById('trainingLinkUrl');
  const descInput = document.getElementById('trainingLinkDesc');
  const url = (urlInput?.value || '').trim();
  const description = (descInput?.value || '').trim();

  if (!url) { showAppAlert('Digite o endereço do link.'); return; }
  if (!/^https?:\/\//i.test(url) && !/^[\w-]+(\.[\w-]+)+/.test(url)) {
    showAppAlert('Link inválido. Comece com https:// (exemplo: https://exemplo.com/cardapio).');
    return;
  }
  if (modalPendingLinks.length >= 10) { showAppAlert('Máximo de 10 links por treinamento.'); return; }

  const normalized = /^https?:\/\//i.test(url) ? url : 'https://' + url;
  modalPendingLinks.push({
    id: 'lnk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    url: normalized,
    description
  });

  if (urlInput) urlInput.value = '';
  if (descInput) descInput.value = '';
  renderModalLinks();
  if (urlInput) urlInput.focus();
}

async function processTrainingFiles(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (!file.type || !file.type.startsWith('image/')) continue;
    if (file.size > 5 * 1024 * 1024) {
      showAppAlert(`Imagem "${file.name}" maior que 5MB.`);
      continue;
    }
    if (modalPendingImages.length >= 10) {
      showAppAlert('Máximo de 10 imagens por treinamento.');
      break;
    }
    try {
      const data = await fileToBase64(file);
      const thumb = await createThumb(data);
      modalPendingImages.push({
        id: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
        filename: file.name,
        mimeType: file.type,
        name: '',
        description: '',
        thumb,
        data
      });
    } catch (e) {
      console.error('Erro ao ler imagem:', e);
      showAppAlert(`Erro ao ler a imagem "${file.name}".`);
    }
  }
  renderModalImages();
}

function openTrainingModal(trainingId = null) {
  editingTrainingId = trainingId;
  modalPendingImages = [];
  modalDeletedFiles = [];
  modalPendingLinks = [];

  const modal = document.getElementById('trainingModal');
  const titleInput = document.getElementById('trainingTitle');
  const contentInput = document.getElementById('trainingContent');
  const modalTitle = document.getElementById('trainingModalTitle');
  if (!modal || !titleInput || !contentInput) return;

  if (trainingId) {
    const list = trainingsData[String(currentTrainingZapId)] || [];
    const t = list.find(x => x.id === trainingId);
    if (!t) return;
    if (modalTitle) modalTitle.textContent = 'Editar Treinamento';
    titleInput.value = t.title || '';
    contentInput.value = t.content || '';
    modalPendingImages = JSON.parse(JSON.stringify(t.images || []));
    modalPendingLinks = JSON.parse(JSON.stringify(t.links || []));
  } else {
    if (modalTitle) modalTitle.textContent = 'Adicionar Treinamento';
    titleInput.value = '';
    contentInput.value = '';
  }

  updateTrainingCharCount();
  renderModalImages();
  renderModalLinks();
  modal.classList.add('active');
}

function closeTrainingModal() {
  const modal = document.getElementById('trainingModal');
  if (modal) modal.classList.remove('active');
  editingTrainingId = null;
  modalPendingImages = [];
  modalDeletedFiles = [];
  modalPendingLinks = [];
}

async function saveTrainingFromModal() {
  if (currentTrainingZapId == null) return;

  const title = (document.getElementById('trainingTitle')?.value || '').trim();
  const content = (document.getElementById('trainingContent')?.value || '').trim();

  if (!content && modalPendingImages.length === 0 && modalPendingLinks.length === 0) {
    showAppAlert('Adicione um conteúdo, uma imagem ou um link.');
    return;
  }

  const images = modalPendingImages.map(img => {
    const out = {
      id: img.id,
      filename: img.filename,
      mimeType: img.mimeType,
      name: img.name || '',
      description: img.description || '',
      thumb: img.thumb || null
    };
    if (img.file) out.file = img.file;
    if (img.data) out.data = img.data;
    return out;
  });

  const links = modalPendingLinks
    .filter(lk => lk && lk.url)
    .map(lk => ({
      id: lk.id,
      url: lk.url,
      description: lk.description || ''
    }));

  const key = String(currentTrainingZapId);
  if (!trainingsData[key]) trainingsData[key] = [];
  const list = trainingsData[key];
  const now = Date.now();

  if (editingTrainingId) {
    const t = list.find(x => x.id === editingTrainingId);
    if (t) {
      t.title = title;
      t.content = content;
      t.images = images;
      t.links = links;
      t.updatedAt = now;
    }
  } else {
    list.push({
      id: 'tr_' + now + '_' + Math.random().toString(36).slice(2, 8),
      title,
      content,
      images,
      links,
      enabled: true,
      createdAt: now,
      updatedAt: now
    });
  }

  const deleted = modalDeletedFiles.slice();
  await persistTrainings(deleted);
  closeTrainingModal();
  renderTrainingsList();
}

async function handleTrainingListAction(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn || currentTrainingZapId == null) return;
  const id = btn.dataset.id;
  const action = btn.dataset.action;
  const key = String(currentTrainingZapId);
  const list = trainingsData[key] || [];
  const t = list.find(x => x.id === id);
  if (!t) return;

  if (action === 'edit') {
    openTrainingModal(id);
    return;
  }

  if (action === 'toggle') {
    t.enabled = t.enabled === false ? true : false;
    t.updatedAt = Date.now();
    await persistTrainings();
    renderTrainingsList();
    return;
  }

  if (action === 'delete') {
    if (!(await confirmAppAction('Excluir este treinamento?', { danger: true }))) return;
    const deleted = [];
    if (Array.isArray(t.images)) {
      t.images.forEach(img => {
        if (img && img.file) deleted.push(img.file);
      });
    }
    trainingsData[key] = list.filter(x => x.id !== id);
    await persistTrainings(deleted);
    renderTrainingsList();
  }
}

function setupTrainingListeners() {
  document.getElementById('backToTrainingZaps')?.addEventListener('click', closeTrainingEditor);
  document.getElementById('addTrainingBtn')?.addEventListener('click', () => openTrainingModal());
  document.getElementById('closeTrainingModal')?.addEventListener('click', closeTrainingModal);
  document.getElementById('cancelTraining')?.addEventListener('click', closeTrainingModal);
  document.getElementById('saveTraining')?.addEventListener('click', saveTrainingFromModal);

  document.getElementById('trainingModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'trainingModal') closeTrainingModal();
  });

  document.getElementById('closeImageViewer')?.addEventListener('click', closeImageViewer);
  document.getElementById('imageViewerModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'imageViewerModal') closeImageViewer();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const viewer = document.getElementById('imageViewerModal');
      if (viewer && viewer.classList.contains('active')) closeImageViewer();
    }
  });

  document.getElementById('trainingImageInput')?.addEventListener('change', (e) => {
    processTrainingFiles(e.target.files);
    e.target.value = '';
  });

  document.getElementById('addTrainingLink')?.addEventListener('click', addTrainingLinkFromInputs);
  document.getElementById('trainingLinkUrl')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addTrainingLinkFromInputs(); }
  });
  document.getElementById('trainingLinkDesc')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addTrainingLinkFromInputs(); }
  });

  document.getElementById('trainingContent')?.addEventListener('input', updateTrainingCharCount);
  document.getElementById('trainingsList')?.addEventListener('click', handleTrainingListAction);
}

// ============================================
// Mensagem Automática (somente ChatBox)
// ============================================
let autoMsgState = null;
let autoMsgViewZap = '';
let autoMsgAttachments = [];
let autoMsgBusy = false;
let autoMsgRecorder = null;
let autoMsgRecChunks = [];
let autoMsgInitialized = false;

function getAutoMsgStateSafe() {
  return autoMsgState || { zapId: null, status: 'idle', chats: {}, log: [], queue: [], recipients: [], counts: {} };
}

function autoMsgTime(t) {
  try {
    return new Date(t || Date.now()).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  } catch (_) { return ''; }
}

function getAutoMsgSelectedZap() {
  if (!autoMsgViewZap) return null;
  return zapsData.find(z => String(z.id) === String(autoMsgViewZap)) || null;
}

function initAutoMsgPage() {
  if (autoMsgInitialized) return;
  autoMsgInitialized = true;

  const input = document.getElementById('autoMsgInput');
  const sendBtn = document.getElementById('autoMsgSendBtn');
  const stopBtn = document.getElementById('autoMsgStopBtn');
  const connectBtn = document.getElementById('autoMsgConnectBtn');
  const accountsBtn = document.getElementById('autoMsgAccountsBtn');
  const addZapBtn = document.getElementById('autoMsgAddZapBtn');
  const micBtn = document.getElementById('autoMsgMicBtn');
  const fileBtn = document.getElementById('autoMsgFileBtn');
  const fileInput = document.getElementById('autoMsgFileInput');

  if (sendBtn) sendBtn.addEventListener('click', autoMsgSend);
  if (stopBtn) stopBtn.addEventListener('click', autoMsgStop);
  if (connectBtn) connectBtn.addEventListener('click', autoMsgConnect);
  if (addZapBtn) addZapBtn.addEventListener('click', () => openModal());
  if (micBtn) micBtn.addEventListener('click', autoMsgToggleMic);
  if (fileBtn && fileInput) {
    fileBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
      autoMsgOnFiles(e.target.files);
      e.target.value = '';
    });
  }
  if (accountsBtn) {
    accountsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      autoMsgToggleAccounts();
    });
  }

  // Fecha a lista de contas ao clicar fora
  document.addEventListener('click', (e) => {
    const panel = document.getElementById('autoMsgAccountsPanel');
    const btn = document.getElementById('autoMsgAccountsBtn');
    if (!panel || panel.style.display === 'none') return;
    if (panel.contains(e.target) || (btn && btn.contains(e.target))) return;
    autoMsgCloseAccounts();
  });

  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        autoMsgSend();
      }
    });
  }

  if (window.electronAPI) {
    if (window.electronAPI.onAutoMsgUpdate) {
      window.electronAPI.onAutoMsgUpdate((s) => renderAutoMsgState(s));
    }
    if (window.electronAPI.onWhatsAppStatus) {
      window.electronAPI.onWhatsAppStatus(() => {
        updateAutoMsgConnectBtn();
        renderAutoMsgAccounts();
      });
    }
    if (window.electronAPI.onWhatsAppMessage) {
      window.electronAPI.onWhatsAppMessage((data) => autoMsgOnIncoming(data));
    }
    if (window.electronAPI.autoMsgState) {
      window.electronAPI.autoMsgState()
        .then(s => { if (s) renderAutoMsgState(s); })
        .catch(() => {});
    }
  }

  // Contagem regressiva do proximo envio (5 min)
  setInterval(() => {
    if (getActivePageId() === 'mensagem-automatica') updateAutoMsgCampaign();
  }, 1000);
}

function onAutoMsgPageOpen() {
  if (!autoMsgViewZap) {
    try { autoMsgViewZap = localStorage.getItem('linknozap_autoMsgViewZap') || ''; } catch (_) {}
  }
  const st = getAutoMsgStateSafe();
  const valid = (id) => id && zapsData.some(z => String(z.id) === String(id));
  if (!valid(autoMsgViewZap)) {
    autoMsgViewZap = valid(st.zapId) ? String(st.zapId) : (zapsData[0] ? String(zapsData[0].id) : '');
  }
  renderAutoMsgAccounts();
  updateAutoMsgConnectBtn();
  renderAutoMsgChat();
  updateAutoMsgCampaign();
  if (window.electronAPI && window.electronAPI.autoMsgState) {
    window.electronAPI.autoMsgState()
      .then(s => { if (s) renderAutoMsgState(s); })
      .catch(() => {});
  }
  const input = document.getElementById('autoMsgInput');
  if (input) input.focus();
}

// --- Lista de contas (botao >) ---
function autoMsgToggleAccounts() {
  const panel = document.getElementById('autoMsgAccountsPanel');
  const btn = document.getElementById('autoMsgAccountsBtn');
  if (!panel) return;
  if (panel.style.display === 'none') {
    renderAutoMsgAccounts();
    panel.style.display = 'block';
    if (btn) btn.classList.add('open');
  } else {
    autoMsgCloseAccounts();
  }
}

function autoMsgCloseAccounts() {
  const panel = document.getElementById('autoMsgAccountsPanel');
  const btn = document.getElementById('autoMsgAccountsBtn');
  if (panel) panel.style.display = 'none';
  if (btn) btn.classList.remove('open');
}

function renderAutoMsgAccounts() {
  const list = document.getElementById('autoMsgAccountsList');
  if (!list) return;
  list.innerHTML = '';
  if (!zapsData.length) {
    const div = document.createElement('div');
    div.className = 'am-account-row';
    div.style.cursor = 'default';
    div.textContent = 'Nenhuma conta cadastrada';
    list.appendChild(div);
    return;
  }
  zapsData.forEach(z => {
    const info = getZapStatusInfo(z);
    const row = document.createElement('div');
    row.className = 'am-account-row'
      + (info.online ? ' online' : '')
      + (String(z.id) === String(autoMsgViewZap) ? ' active' : '');
    const dot = document.createElement('span');
    dot.className = 'dot';
    const name = document.createElement('span');
    name.className = 'am-account-name';
    name.textContent = z.name;
    const phone = document.createElement('span');
    phone.className = 'am-account-phone';
    phone.textContent = z.phone || '';
    const infoBox = document.createElement('span');
    infoBox.className = 'am-account-info';
    infoBox.appendChild(name);
    infoBox.appendChild(phone);
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'am-account-edit';
    edit.title = 'Editar nome do Zap';
    edit.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>';
    edit.addEventListener('click', (e) => {
      e.stopPropagation();
      startRenameZap(z, name);
    });
    row.appendChild(dot);
    row.appendChild(infoBox);
    row.appendChild(edit);
    row.addEventListener('click', () => autoMsgSelectAccount(z.id));
    list.appendChild(row);
  });
}

function autoMsgSelectAccount(id) {
  autoMsgViewZap = String(id);
  try { localStorage.setItem('linknozap_autoMsgViewZap', autoMsgViewZap); } catch (_) {}
  renderAutoMsgAccounts();
  updateAutoMsgConnectBtn();
  renderAutoMsgChat();
  autoMsgCloseAccounts();
}

function updateAutoMsgConnectBtn() {
  const btn = document.getElementById('autoMsgConnectBtn');
  if (!btn) return;
  const zap = getAutoMsgSelectedZap();
  if (zap && getZapStatusInfo(zap).online) {
    btn.textContent = 'Conectado';
    btn.classList.add('connected');
  } else {
    btn.textContent = 'Conectar';
    btn.classList.remove('connected');
  }
}

function autoMsgConnect() {
  const zap = getAutoMsgSelectedZap();
  if (!zap) { showAppAlert('Escolha uma conta no botão > (canto inferior esquerdo).'); return; }
  if (getZapStatusInfo(zap).online) { showAppAlert('Esta conta já está conectada.'); return; }
  openConnectModal(zap.id, zap.name, zap.phone);
}

// --- Historico da conversa ---
function autoMsgAppendMsg(role, content, t, pending) {
  const box = document.getElementById('autoMsgMessages');
  const empty = document.getElementById('autoMsgEmpty');
  if (!box) return;
  if (empty) empty.style.display = 'none';

  const div = document.createElement('div');
  const cls = role === 'agent' ? 'agent' : (role === 'system' ? 'system' : 'user');
  div.className = 'am-msg ' + cls + (pending ? ' pending' : '');
  div.textContent = String(content || '');
  const time = document.createElement('span');
  time.className = 'am-msg-time';
  time.textContent = autoMsgTime(t);
  div.appendChild(time);
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function renderAutoMsgChat() {
  const box = document.getElementById('autoMsgMessages');
  const empty = document.getElementById('autoMsgEmpty');
  if (!box) return;
  [...box.querySelectorAll('.am-msg')].forEach(el => el.remove());

  const st = getAutoMsgStateSafe();
  const all = (st.chats && st.chats[autoMsgViewZap]) || [];
  const q = (getActivePageId() === 'mensagem-automatica' ? globalSearchQuery : '') || '';
  const entries = q ? all.filter(c => searchMatches(c.content, q)) : all;

  if (!entries.length) {
    if (empty) empty.style.display = '';
    return;
  }
  if (empty) empty.style.display = 'none';
  entries.forEach(c => autoMsgAppendMsg(c.role, c.content, c.t, false));
  box.scrollTop = box.scrollHeight;
}

function renderAutoMsgState(s) {
  if (!s) return;
  autoMsgState = s;
  renderAutoMsgChat();
  renderAutoMsgAccounts();
  updateAutoMsgConnectBtn();
  updateAutoMsgCampaign();
}

// --- Status da campanha (dentro do painel de contas) ---
function updateAutoMsgCampaign() {
  const wrap = document.getElementById('autoMsgCampaign');
  const text = document.getElementById('autoMsgCampaignText');
  const stopBtn = document.getElementById('autoMsgStopBtn');
  if (!wrap || !text) return;

  const s = getAutoMsgStateSafe();
  const c = s.counts || null;
  if (!c || (!c.total && s.status === 'idle')) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = 'flex';

  let label = '';
  if (s.status === 'running') {
    let countdown = '';
    if (s.nextAt && s.nextAt > Date.now()) {
      const d = Math.max(0, Math.round((s.nextAt - Date.now()) / 1000));
      countdown = ` — próxima em ${Math.floor(d / 60)}:${String(d % 60).padStart(2, '0')}`;
    }
    label = `Enviando... ${c.sent}/${c.total}${countdown}`;
  } else if (s.status === 'done') {
    label = `Concluída: ${c.sent}/${c.total}`;
  } else if (s.status === 'stopped') {
    label = `Parada: ${c.sent}/${c.total}`;
  } else {
    label = `${c.sent}/${c.total} ${c.sent === 1 ? 'enviada' : 'enviadas'}`;
  }
  if (c.failed) label += `, ${formatCount(c.failed, 'falha', 'falhas')}`;
  text.textContent = label;
  if (stopBtn) stopBtn.style.display = s.status === 'running' ? '' : 'none';
}

// --- Anexos ---
function autoMsgRenderChips() {
  const row = document.getElementById('autoMsgFiles');
  if (!row) return;
  row.innerHTML = '';
  row.style.display = autoMsgAttachments.length ? 'flex' : 'none';
  autoMsgAttachments.forEach((f, i) => {
    const chip = document.createElement('span');
    chip.className = 'am-chip';
    const name = document.createElement('span');
    name.className = 'am-chip-name';
    name.textContent = f.name;
    name.title = f.name;
    const btn = document.createElement('button');
    btn.className = 'am-chip-remove';
    btn.textContent = '×';
    btn.title = 'Remover anexo';
    btn.addEventListener('click', () => {
      autoMsgAttachments.splice(i, 1);
      autoMsgRenderChips();
    });
    chip.appendChild(name);
    chip.appendChild(btn);
    row.appendChild(chip);
  });
}

function autoMsgOnFiles(fileList) {
  const MAX = 15 * 1024 * 1024;
  const files = Array.from(fileList || []);
  for (const f of files) {
    if (f.size > MAX) {
      showAppAlert(`Arquivo grande demais (máximo de 15 MB): ${f.name}`);
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || '');
      const data = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
      autoMsgAttachments.push({
        name: f.name,
        mimeType: f.type || 'application/octet-stream',
        data
      });
      autoMsgRenderChips();
    };
    reader.onerror = () => showAppAlert(`Não foi possível ler o arquivo: ${f.name}`);
    reader.readAsDataURL(f);
  }
}

// --- Ditado por voz ---
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || '').split(',').pop());
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

async function autoMsgToggleMic() {
  const btn = document.getElementById('autoMsgMicBtn');
  if (!btn) return;
  if (autoMsgRecorder) {
    try { autoMsgRecorder.stop(); } catch (_) {}
    return;
  }
  if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
    showAppAlert('Ditado indisponível nesta versão do sistema.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(stream);
    autoMsgRecChunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) autoMsgRecChunks.push(e.data); };
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      btn.classList.remove('recording');
      btn.textContent = 'Ditar';
      btn.title = 'Ditar mensagem (voz)';
      autoMsgRecorder = null;
      const blob = new Blob(autoMsgRecChunks, { type: (autoMsgRecChunks[0] && autoMsgRecChunks[0].type) || 'audio/webm' });
      if (blob.size < 400) return;
      btn.textContent = 'Transcrevendo...';
      btn.title = 'Transcrevendo...';
      try {
        const b64 = await blobToBase64(blob);
        const text = await window.electronAPI.autoMsgTranscribe({
          data: b64, mimetype: blob.type, size: blob.size
        }, autoMsgViewZap);
        const input = document.getElementById('autoMsgInput');
        if (text && String(text).trim() && input) {
          input.value = (input.value ? input.value.replace(/\s+$/, '') + ' ' : '') + String(text).trim();
          input.focus();
        } else {
          showAppAlert('Não consegui transcrever o áudio. Tente falar mais perto do microfone.');
        }
      } catch (e) {
        showAppAlert('Erro ao transcrever: ' + (e && e.message ? e.message : e));
      } finally {
        btn.textContent = 'Ditar';
        btn.title = 'Ditar mensagem (voz)';
      }
    };
    rec.start();
    autoMsgRecorder = rec;
    btn.classList.add('recording');
    btn.textContent = 'Gravando...';
    btn.title = 'Clique para parar a gravação';
  } catch (e) {
    showAppAlert('Microfone indisponível: ' + (e && e.message ? e.message : e));
  }
}

// --- Envio do pedido para a IA ---
async function autoMsgSend() {
  if (autoMsgBusy) return;
  const input = document.getElementById('autoMsgInput');
  const sendBtn = document.getElementById('autoMsgSendBtn');
  const zap = getAutoMsgSelectedZap();

  const text = input ? input.value.trim() : '';
  const attachments = autoMsgAttachments.slice();

  if (!zap) {
    showAppAlert('Escolha a conta no botão > (canto inferior esquerdo) antes de enviar.');
    return;
  }
  if (!text && !attachments.length) return;

  autoMsgBusy = true;
  if (sendBtn) sendBtn.disabled = true;

  const names = attachments.map(a => a.name).join(', ');
  autoMsgAppendMsg('user', text || `(anexos: ${names})`, Date.now());
  if (input) input.value = '';
  autoMsgAttachments = [];
  autoMsgRenderChips();

  try {
    const res = await window.electronAPI.autoMsgChat({
      zapId: String(zap.id),
      text,
      attachments
    });
    const s = await window.electronAPI.autoMsgState();
    if (s) renderAutoMsgState(s);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    autoMsgAppendMsg('agent', 'Erro: ' + msg, Date.now());
  } finally {
    autoMsgBusy = false;
    if (sendBtn) sendBtn.disabled = false;
    if (input) input.focus();
  }
}

async function autoMsgStop() {
  const s = autoMsgState;
  if (!s || s.status !== 'running') {
    showAppAlert('Nenhuma campanha em andamento.');
    return;
  }
  if (!(await confirmAppAction('Parar a campanha? A fila será mantida e pode continuar depois.', { danger: true }))) return;
  try {
    const next = await window.electronAPI.autoMsgStop();
    if (next) renderAutoMsgState(next);
  } catch (e) {
    showAppAlert('Erro ao parar: ' + (e && e.message ? e.message : e));
  }
}

// Respostas recebidas entram no historico da conta selecionada
function autoMsgOnIncoming(data) {
  if (!data || !autoMsgViewZap) return;
  if (String(data.zapId) !== String(autoMsgViewZap)) return;
  if (data.fromMe) return;

  const raw = String(data.from || (data.chat && data.chat.id) || '').split('@')[0].replace(/\D/g, '');
  if (!raw) return;
  const phone = (raw.startsWith('55') && (raw.length === 12 || raw.length === 13))
    ? raw
    : (raw.length >= 10 && raw.length <= 11 ? '55' + raw : raw);

  const st = getAutoMsgStateSafe();
  const known = (st.recipients || []).some(r => String(r.phone) === phone);
  if (!known) return;

  const body = String(data.body || '').trim() || '[mídia/áudio]';
  const previewMsg = body.length > 120 ? body.substring(0, 120) + '...' : body;
  if (window.electronAPI && window.electronAPI.autoMsgNote) {
    window.electronAPI.autoMsgNote(String(autoMsgViewZap), `Resposta de +${phone}: "${previewMsg}"`)
      .then(s => { if (s) renderAutoMsgState(s); })
      .catch(() => {});
  }
}
// ============================================
// Dashboard - Agente IA (ChatBox funcional)
// ============================================
let agentHistory = [];
let agentBusy = false;
let agentContactsCache = null;
let agentMentions = {};
let agentDictating = false;
let agentDictationStarting = false;
let agentDictationSession = null;
let agentRecorder = null;
let agentImages = [];
let agentImageSeq = 0;
let agentInChatMode = false;
let agentTranscript = [];
let agentSelectedProvider = 'all';
let agentProgressNode = null;
let agentProgressMessage = 'Analisando o pedido.';
let agentProgressTimer = null;
let agentStartedAt = 0;
let agentActiveRunId = '';
let agentPendingConfirmation = null;
const AGENT_CACHE_KEY = 'linknozap_agent_chat_v1';
const AGENT_PROVIDER_KEY = 'linknozap_agent_provider';
const AGENT_MUTATING_TOOLS = new Set([
  'add_zap', 'update_zap', 'delete_zap', 'block_contact', 'unblock_contact', 'block_all_existing',
  'add_training', 'delete_training', 'send_message', 'pairing_code', 'reconnect_zap',
  'reconnect_all_zaps', 'retry_failed_audio', 'sync_server_config', 'restart_transcription_service',
  'resume_server', 'pause_server', 'restart_backend_service', 'restart_server', 'restart_vps'
]);

function initDashboardChat() {
  const input = document.getElementById('dashChatInput');
  if (!input) return;
  const sendBtn = document.getElementById('dashChatSend');
  const micBtn = document.getElementById('dashChatMic');
  const filesBtn = document.getElementById('dashChatFiles');
  const providerToggle = document.getElementById('dashProviderToggle');
  const providerMenu = document.getElementById('dashProviderMenu');

  loadAgentCache();
  renderAgentTranscript();
  updateAgentProviderLabel();

  if (sendBtn) sendBtn.addEventListener('click', () => sendAgentMessage());
  if (providerToggle) providerToggle.addEventListener('click', () => {
    if (providerMenu && providerMenu.hidden) openAgentProviderMenu();
    else closeAgentProviderMenu();
  });
  if (providerMenu) providerMenu.addEventListener('click', (event) => {
    const option = event.target.closest('[data-agent-provider]');
    if (!option) return;
    agentSelectedProvider = option.dataset.agentProvider || 'all';
    try { localStorage.setItem(AGENT_PROVIDER_KEY, agentSelectedProvider); } catch (_) {}
    updateAgentProviderLabel();
    closeAgentProviderMenu();
    saveAgentCache();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('#dashAgentProvider')) closeAgentProviderMenu();
  });
  if (window.electronAPI && typeof window.electronAPI.onAgentProgress === 'function') {
    window.electronAPI.onAgentProgress(updateAgentProgress);
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendAgentMessage();
    }
  });

  input.addEventListener('input', () => {
    updateDashHint();
    handleDashMention(input);
  });

  input.addEventListener('blur', () => {
    setTimeout(hideDashMentionDropdown, 150);
  });

  if (micBtn) micBtn.addEventListener('click', toggleDashDictation);
  if (filesBtn) filesBtn.addEventListener('click', attachDashFile);
}

function normalizeAgentProviderSelection() {
  const valid = agentSelectedProvider === 'all' || providersData.some(provider => String(provider.id) === String(agentSelectedProvider));
  if (!valid) {
    agentSelectedProvider = 'all';
    try { localStorage.setItem(AGENT_PROVIDER_KEY, 'all'); } catch (_) {}
  }
  updateAgentProviderLabel();
  return valid;
}

function loadAgentCache() {
  try {
    const selected = localStorage.getItem(AGENT_PROVIDER_KEY);
    if (selected) agentSelectedProvider = selected;
  } catch (_) {}
  try {
    const cacheApi = window.electronAPI && window.electronAPI.agentCache;
    const raw = cacheApi && typeof cacheApi.load === 'function' ? cacheApi.load() : null;
    const cached = raw ? JSON.parse(raw) : null;
    if (!cached || typeof cached !== 'object') return;
    agentHistory = Array.isArray(cached.history)
      ? cached.history.filter(item => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string').slice(-40)
      : [];
    agentTranscript = Array.isArray(cached.transcript)
      ? cached.transcript.filter(item => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string').slice(-40)
      : [];
    if (!agentTranscript.length && agentHistory.length) {
      agentTranscript = agentHistory.map(item => ({ role: item.role, content: item.content, images: [], tools: [] }));
    }
  } catch (_) {
    agentHistory = [];
    agentTranscript = [];
  }
}

function saveAgentCache() {
  const history = agentHistory.slice(-40).map(item => ({ role: item.role, content: String(item.content || '').slice(-12000) }));
  const transcript = agentTranscript.slice(-40).map((item, index, list) => {
    const recentImages = index >= list.length - 4;
    const images = recentImages && Array.isArray(item.images)
      ? item.images.filter(im => im && /^data:image\/(?:png|jpeg|webp);base64,/i.test(im.dataUrl) && im.dataUrl.length <= 1500000).slice(0, 2)
      : [];
    return { role: item.role, content: String(item.content || '').slice(-12000), images, tools: Array.isArray(item.tools) ? item.tools.slice(-20) : [] };
  });
  const payload = { version: 1, provider: agentSelectedProvider, history, transcript };
  const cacheApi = window.electronAPI && window.electronAPI.agentCache;
  if (!cacheApi || typeof cacheApi.save !== 'function') return;
  if (!cacheApi.save(payload)) {
    try {
      payload.transcript = payload.transcript.map(item => ({ ...item, images: [] }));
      cacheApi.save(payload);
    } catch (_) {}
  }
}

function renderAgentTranscript() {
  const box = document.getElementById('dashChatMessages');
  if (!box) return;
  box.replaceChildren();
  for (const item of agentTranscript) {
    const images = Array.isArray(item.images) ? item.images.filter(im => im && /^data:image\/(?:png|jpeg|webp);base64,/i.test(im.dataUrl)).slice(0, 4) : [];
    appendDashBubble(item.role, item.content, images);
    for (const step of Array.isArray(item.tools) ? item.tools.slice(-20) : []) appendDashToolLine(step);
  }
  if (agentTranscript.length) enterDashChatMode();
}

function updateAgentProviderLabel() {
  const label = document.getElementById('dashProviderLabel');
  if (!label) return;
  const provider = providersData.find(item => String(item.id) === String(agentSelectedProvider));
  label.textContent = agentSelectedProvider === 'all'
    ? 'Modelo automático'
    : (provider ? `Automático · ${provider.name}` : 'Modelo automático');
  label.title = label.textContent;
}

function renderAgentProviderOptions() {
  const menu = document.getElementById('dashProviderMenu');
  if (!menu) return;
  menu.replaceChildren();
  const makeOption = (id, name, detail) => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'dash-provider-option';
    option.dataset.agentProvider = id;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(id === agentSelectedProvider));
    const label = document.createElement('span');
    label.textContent = name;
    const meta = document.createElement('small');
    meta.textContent = detail;
    option.append(label, meta);
    return option;
  };
  menu.appendChild(makeOption('all', 'Todos os provedores', `${providersData.length} disponíveis`));
  for (const provider of providersData) {
    menu.appendChild(makeOption(String(provider.id), provider.name || provider.id, `${(provider.models || []).length} modelos`));
  }
  if (!providersData.length) {
    const empty = document.createElement('div');
    empty.className = 'dash-progress-text';
    empty.textContent = 'Nenhum provedor carregado ainda.';
    menu.appendChild(empty);
  }
}

function openAgentProviderMenu() {
  const menu = document.getElementById('dashProviderMenu');
  const toggle = document.getElementById('dashProviderToggle');
  if (!menu || !toggle) return;
  normalizeAgentProviderSelection();
  renderAgentProviderOptions();
  menu.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
  if (window.electronAPI && window.electronAPI.loadProviders) {
    Promise.resolve(window.electronAPI.loadProviders()).then(list => {
      if (Array.isArray(list) && list.length) {
        providersData = list;
        if (!menu.hidden) renderAgentProviderOptions();
        updateAgentProviderLabel();
      }
    }).catch(() => {});
  }
}

function closeAgentProviderMenu() {
  const menu = document.getElementById('dashProviderMenu');
  const toggle = document.getElementById('dashProviderToggle');
  if (!menu || !toggle) return;
  menu.hidden = true;
  toggle.setAttribute('aria-expanded', 'false');
}

function updateDashHint() {
  const hint = document.getElementById('dashCardHint');
  const input = document.getElementById('dashChatInput');
  if (!hint) return;
  const hasText = !!(input && input.value.trim());
  const hasImg = agentImages.length > 0;
  hint.classList.toggle('hidden', hasText || hasImg);
}

// Cardbox desce do centro para o rodape com animacao FLIP (mesmo cardbox)
function enterDashChatMode() {
  if (agentInChatMode) return;
  const page = document.getElementById('page-dashboard');
  const box = document.getElementById('dashCardbox');
  if (!page || !box) return;
  const first = box.getBoundingClientRect();
  page.classList.add('dash-mode-chat', 'dash-enter-instant');
  box.classList.add('dash-cardbox-anim');
  const last = box.getBoundingClientRect();
  const dx = first.left - last.left;
  const dy = first.top - last.top;
  if (dx || dy) {
    box.style.transform = `translate(${dx}px, ${dy}px)`;
    void box.offsetWidth;
    box.style.transform = 'translate(0, 0)';
  }
  agentInChatMode = true;
  setTimeout(() => {
    box.classList.remove('dash-cardbox-anim');
    box.style.transform = '';
    page.classList.remove('dash-enter-instant');
  }, 420);
}

function setDashBusy(busy) {
  agentBusy = busy;
  const sendBtn = document.getElementById('dashChatSend');
  const input = document.getElementById('dashChatInput');
  const micBtn = document.getElementById('dashChatMic');
  const filesBtn = document.getElementById('dashChatFiles');
  const providerToggle = document.getElementById('dashProviderToggle');
  if (sendBtn) sendBtn.disabled = busy;
  if (input) input.disabled = busy;
  if (micBtn) micBtn.disabled = busy;
  if (filesBtn) filesBtn.disabled = busy;
  if (providerToggle) providerToggle.disabled = busy;
  if (busy) {
    agentStartedAt = Date.now();
    agentProgressMessage = 'Analisando o pedido e as evidências.';
    if (agentProgressTimer) clearInterval(agentProgressTimer);
    agentProgressTimer = setInterval(updateAgentProgressText, 1000);
  } else {
    if (agentProgressTimer) clearInterval(agentProgressTimer);
    agentProgressTimer = null;
    agentProgressNode = null;
    closeAgentProviderMenu();
  }
}

function appendDashBubble(role, text, images) {
  const box = document.getElementById('dashChatMessages');
  if (!box) return null;
  const div = document.createElement('div');
  div.className = 'dash-msg ' + (role === 'user' ? 'dash-msg-user' : 'dash-msg-agent');
  div.textContent = String(text || '');
  if (Array.isArray(images) && images.length) {
    const wrap = document.createElement('div');
    wrap.className = 'dash-msg-attach';
    images.forEach(im => {
      if (!im || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(String(im.dataUrl || ''))) return;
      const img = document.createElement('img');
      img.src = im.dataUrl;
      wrap.appendChild(img);
    });
    div.appendChild(wrap);
  }
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}

function appendDashToolLine(step) {
  const box = document.getElementById('dashChatMessages');
  if (!box || !step) return;
  const div = document.createElement('div');
  div.className = 'dash-msg-tool';
  const mark = step.ok ? '✓' : '✕';
  div.textContent = `${mark} ${step.tool}${step.info ? ' — ' + step.info : ''}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function appendAgentConfirmation(confirmation) {
  const box = document.getElementById('dashChatMessages');
  if (!box || !confirmation || !confirmation.token) return;
  agentPendingConfirmation = confirmation;
  const panel = document.createElement('div');
  panel.className = 'dash-agent-confirm';
  const title = document.createElement('strong');
  title.textContent = 'Confirmação necessária';
  const description = document.createElement('span');
  description.textContent = confirmation.summary || confirmation.tool || 'Executar a ação solicitada';
  const actions = document.createElement('div');
  actions.className = 'dash-agent-confirm-actions';
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'dash-agent-confirm-btn confirm';
  confirm.textContent = 'Confirmar';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'dash-agent-confirm-btn';
  cancel.textContent = 'Cancelar';
  const choose = async (shouldCancel) => {
    confirm.disabled = true;
    cancel.disabled = true;
    await sendAgentMessage({ confirmationToken: confirmation.token, cancel: shouldCancel });
  };
  confirm.addEventListener('click', () => choose(false));
  cancel.addEventListener('click', () => choose(true));
  actions.append(confirm, cancel);
  panel.append(title, description, actions);
  box.appendChild(panel);
  box.scrollTop = box.scrollHeight;
}

function showDashTyping() {
  const box = document.getElementById('dashChatMessages');
  if (!box) return null;
  const div = document.createElement('div');
  div.className = 'dash-msg dash-msg-agent dash-typing';
  for (let i = 0; i < 3; i++) {
    const dot = document.createElement('span');
    dot.className = 'dash-dot';
    div.appendChild(dot);
  }
  const label = document.createElement('span');
  label.className = 'dash-progress-text';
  label.textContent = agentProgressMessage;
  div.appendChild(label);
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  agentProgressNode = div;
  updateAgentProgressText();
  return div;
}

function agentElapsedText() {
  if (!agentStartedAt) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - agentStartedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function updateAgentProgressText() {
  if (!agentProgressNode || !agentProgressNode.parentNode) return;
  const label = agentProgressNode.querySelector('.dash-progress-text');
  if (!label) return;
  const elapsed = agentElapsedText();
  label.textContent = `${elapsed ? elapsed + ' · ' : ''}${agentProgressMessage}`;
  const box = document.getElementById('dashChatMessages');
  if (box) box.scrollTop = box.scrollHeight;
}

function updateAgentProgress(event) {
  if (!agentBusy || !event) return;
  if (event.runId && agentActiveRunId && event.runId !== agentActiveRunId) return;
  if (event.runId) agentActiveRunId = event.runId;
  const phase = String(event.phase || 'thinking');
  if (phase === 'model') {
    agentProgressMessage = event.modelId ? `Testando ${event.providerName || 'provedor'} · ${event.modelId}` : 'Testando o próximo modelo disponível.';
  } else if (phase === 'plan') {
    agentProgressMessage = event.message || 'Planejando uma ação segura.';
  } else if (phase === 'tool') {
    agentProgressMessage = event.message || (event.ok ? 'Ferramenta concluída.' : 'A ferramenta falhou; avaliando o próximo passo.');
  } else {
    agentProgressMessage = event.message || 'Analisando o pedido e as evidências.';
  }
  updateAgentProgressText();
}

async function sendAgentMessage(options = {}) {
  const input = document.getElementById('dashChatInput');
  if (!input || agentBusy) return;
  const confirmationToken = typeof options === 'string' ? options : String(options.confirmationToken || '');
  const cancelConfirmation = !!(options && options.cancel);
  const text = confirmationToken ? (cancelConfirmation ? 'cancelar' : 'confirmar') : input.value.trim();
  const images = confirmationToken ? [] : agentImages.slice();
  if (!text && !images.length) return;

  const mentions = confirmationToken ? {} : collectDashMentions(text);
  if (!confirmationToken) {
    input.value = '';
    updateDashHint();
    hideDashMentionDropdown();
    agentMentions = {};
    agentImages = [];
    const attachRow = document.getElementById('dashCardAttach');
    if (attachRow) attachRow.innerHTML = '';
    syncDashAttachUI();
  }
  normalizeAgentProviderSelection();
  agentPendingConfirmation = null;

  enterDashChatMode();
  const userContent = text || (images.length ? `[${formatCount(images.length, 'imagem enviada', 'imagens enviadas')}]` : '');
  appendDashBubble('user', text, images);
  agentHistory.push({ role: 'user', content: userContent });
  agentTranscript.push({ role: 'user', content: userContent, images, tools: [] });
  saveAgentCache();
  setDashBusy(true);
  agentActiveRunId = '';
  const typing = showDashTyping();

  try {
    const res = await window.electronAPI.agentChat({
      message: text,
      history: agentHistory.slice(-40),
      mentions,
      providerId: agentSelectedProvider,
      confirmationToken: confirmationToken || undefined,
      images: images.map(im => ({ dataUrl: im.dataUrl, mime: im.mime, name: im.name }))
    });
    if (res && res.runId) agentActiveRunId = res.runId;
    if (typing && typing.parentNode) typing.parentNode.removeChild(typing);
    const steps = (res && res.steps) || [];
    steps.forEach(appendDashToolLine);
    const reply = (res && res.reply) || 'Sem resposta.';
    appendDashBubble('agent', reply);
    agentHistory.push({ role: 'assistant', content: reply });
    agentTranscript.push({
      role: 'assistant',
      content: reply,
      images: [],
      tools: steps.map(step => ({ tool: step.tool, ok: !!step.ok, info: String(step.info || '').slice(0, 500) }))
    });
    if (res && res.awaitingConfirmation && res.confirmation) appendAgentConfirmation(res.confirmation);
    if (steps.some(step => step.ok && AGENT_MUTATING_TOOLS.has(step.tool))) await syncDataAfterAgent();
  } catch (e) {
    if (typing && typing.parentNode) typing.parentNode.removeChild(typing);
    const reply = 'Erro ao conversar com o agente: ' + (e && e.message ? e.message : e);
    appendDashBubble('agent', reply);
    agentHistory.push({ role: 'assistant', content: reply });
    agentTranscript.push({ role: 'assistant', content: reply, images: [], tools: [] });
  } finally {
    setDashBusy(false);
    agentActiveRunId = '';
    saveAgentCache();
    input.focus();
  }
}

// Recarrega dados locais apos o agente mexer no app (zaps/treinamentos)
async function syncDataAfterAgent() {
  try {
    const zaps = await window.electronAPI.loadZaps();
    if (Array.isArray(zaps)) {
      zapsData = zaps;
      localStorage.setItem('linknozap_zaps', JSON.stringify(zapsData));
      zapsData.forEach(z => {
        if (z.enabled === undefined) z.enabled = true;
        try { applyRuntimeStatus(z, z.runtimeStatus || 'disconnected'); } catch (_) {}
      });
      renderZaps(zapsData);
      updateZapSelector();
      if (currentPanelZapId != null) {
        const open = zapsData.find(x => String(x.id) === String(currentPanelZapId));
        if (open) {
          const nameEl = document.getElementById('zapPanelName');
          if (nameEl) nameEl.textContent = open.name;
          try { refreshPanelStatusUI(currentPanelZapId); } catch (_) {}
        } else {
          const panel = document.getElementById('zapPanelView');
          const list = document.getElementById('zapsListView');
          if (panel && list) { panel.style.display = 'none'; list.style.display = 'block'; currentPanelZapId = null; }
        }
      }
      try { renderAutoMsgAccounts(); } catch (_) {}
      try { updateAutoMsgConnectBtn(); } catch (_) {}
    }
    const tr = await window.electronAPI.loadTrainings();
    trainingsData = tr || {};
    renderTrainingZapsList();
    if (currentTrainingZapId != null) renderTrainingsList();
    agentContactsCache = null;
  } catch (e) {
    console.error('syncDataAfterAgent:', e);
  }
}

// --------------------------- Contatos @ ---------------------------
async function loadDashContacts() {
  if (agentContactsCache) return agentContactsCache;
  const list = [];
  try {
    for (const z of zapsData) {
      const convs = await fetchZapConversations(z.id);
      (convs || []).forEach(c => {
        const contact = c.contact || {};
        const number = String(contact.number || contact.id || '').replace(/@.*/, '').replace(/\D/g, '');
        const name = String(contact.name || contact.pushname || contact.shortName || number || 'Sem nome');
        if (number && !list.some(x => x.number === number)) {
          list.push({ name, number, zapId: z.id, zapName: z.name });
        }
      });
    }
  } catch (e) {}
  agentContactsCache = list;
  return list;
}

function ensureDashMentionDropdown() {
  let dd = document.getElementById('dashMentionDd');
  if (dd) return dd;
  const host = document.getElementById('dashCardbox');
  if (!host) return null;
  dd = document.createElement('div');
  dd.id = 'dashMentionDd';
  dd.className = 'dash-mention-dd';
  host.appendChild(dd);
  return dd;
}

function hideDashMentionDropdown() {
  const dd = document.getElementById('dashMentionDd');
  if (dd) dd.style.display = 'none';
}

function handleDashMention(input) {
  const pos = input.selectionStart != null ? input.selectionStart : input.value.length;
  const upto = input.value.slice(0, pos);
  const m = upto.match(/@([^\s@]{0,25})$/);
  if (!m || !m[1]) {
    hideDashMentionDropdown();
    return;
  }
  const query = m[1].toLowerCase();
  const dd = ensureDashMentionDropdown();
  if (!dd) return;

  loadDashContacts().then(list => {
    const hits = list.filter(c =>
      c.name.toLowerCase().includes(query) || c.number.includes(query)
    ).slice(0, 8);
    if (!hits.length) {
      dd.style.display = 'none';
      return;
    }
    dd.innerHTML = '';
    hits.forEach(c => {
      const item = document.createElement('div');
      item.className = 'dash-mention-item';
      const nm = document.createElement('span');
      nm.className = 'dash-mention-name';
      nm.textContent = c.name;
      const nu = document.createElement('span');
      nu.className = 'dash-mention-num';
      nu.textContent = '+' + c.number;
      item.appendChild(nm);
      item.appendChild(nu);
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pickDashMention(input, c);
      });
      dd.appendChild(item);
    });
    dd.style.display = 'block';
  });
}

function pickDashMention(input, contact) {
  const pos = input.selectionStart != null ? input.selectionStart : input.value.length;
  const before = input.value.slice(0, pos);
  const after = input.value.slice(pos);
  const firstName = String(contact.name || contact.number).split(/\s+/)[0].replace(/[^\wÀ-ÿ]/g, '') || contact.number;
  const token = '@' + firstName;
  agentMentions[token.toLowerCase()] = contact.number;
  agentMentions[token.toLowerCase() + '_name'] = contact.name;
  const replaced = before.replace(/@[^\s@]{0,25}$/, token + ' ');
  input.value = replaced + after;
  input.focus();
  input.selectionStart = input.selectionEnd = replaced.length;
  hideDashMentionDropdown();
}

function collectDashMentions(text) {
  const out = [];
  const seen = {};
  const tokens = String(text).match(/@[^\s@,.;:!?()]{1,30}/g) || [];
  for (const tok of tokens) {
    const key = tok.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    let number = agentMentions[key] || null;
    let name = agentMentions[key + '_name'] || tok.slice(1);
    if (!number && agentContactsCache) {
      const q = tok.slice(1).toLowerCase();
      const hit = agentContactsCache.find(c =>
        c.name.toLowerCase().startsWith(q) || c.number.includes(q.replace(/\D/g, ''))
      );
      if (hit) { number = hit.number; name = hit.name; }
    }
    out.push({ token: tok, name, number });
  }
  return out;
}

// --------------------------- Ditado (voz) ---------------------------
const AGENT_DICTATION_SEGMENT_MS = 5000;

function appendDashTranscript(text) {
  const input = document.getElementById('dashChatInput');
  const transcript = String(text || '').trim();
  if (!input || !transcript) return;
  input.value = (input.value ? input.value.replace(/\s+$/, '') + ' ' : '') + transcript;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

async function transcribeDashDictationSegment(blob, session) {
  if (!blob || blob.size < 400) return;
  const b64 = await blobToBase64(blob);
  const voiceZap = zapsData.find(z => String(z.id) === String(autoMsgViewZap)) || zapsData[0] || {};
  const text = await window.electronAPI.autoMsgTranscribe(
    { data: b64, mimetype: blob.type, size: blob.size },
    voiceZap.id
  );
  if (agentDictationSession === session || session.stopping) appendDashTranscript(text);
}

function finishAgentDictation(session) {
  if (!session || session.finished) return;
  session.finished = true;
  clearTimeout(session.segmentTimer);
  session.transcription.then(() => {
    session.stream.getTracks().forEach(track => track.stop());
    if (agentDictationSession !== session) return;
    agentDictationSession = null;
    agentRecorder = null;
    agentDictating = false;
    const btn = document.getElementById('dashChatMic');
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('recording');
      btn.title = 'Ditar mensagem (voz)';
    }
  });
}

function startAgentDictationSegment(session) {
  if (session.stopping || session.finished || agentDictationSession !== session) return;
  let recorder;
  try {
    recorder = new MediaRecorder(session.stream);
  } catch (error) {
    session.stopping = true;
    finishAgentDictation(session);
    showAppAlert('Não consegui iniciar o ditado: ' + (error.message || error));
    return;
  }

  const chunks = [];
  session.recorder = recorder;
  agentRecorder = recorder;
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };
  recorder.onerror = () => {
    session.stopping = true;
    finishAgentDictation(session);
  };
  recorder.onstop = () => {
    clearTimeout(session.segmentTimer);
    const blob = new Blob(chunks, { type: (chunks[0] && chunks[0].type) || 'audio/webm' });
    session.transcription = session.transcription
      .then(() => transcribeDashDictationSegment(blob, session))
      .catch((error) => {
        if (!session.errorShown) {
          session.errorShown = true;
          showAppAlert('Não consegui transcrever um trecho do ditado: ' + (error.message || error));
        }
      });
    if (session.stopping || session.finished) finishAgentDictation(session);
    else startAgentDictationSegment(session);
  };

  try {
    recorder.start();
  } catch (error) {
    session.stopping = true;
    finishAgentDictation(session);
    showAppAlert('Não consegui iniciar o ditado: ' + (error.message || error));
    return;
  }
  session.segmentTimer = setTimeout(() => {
    if (recorder.state !== 'inactive') recorder.stop();
  }, AGENT_DICTATION_SEGMENT_MS);
}

async function toggleDashDictation() {
  const btn = document.getElementById('dashChatMic');
  if (!btn || agentDictationStarting) return;

  if (agentDictating && agentDictationSession) {
    const session = agentDictationSession;
    if (session.stopping) return;
    session.stopping = true;
    btn.classList.remove('recording');
    btn.disabled = true;
    btn.title = 'Finalizando ditado...';
    clearTimeout(session.segmentTimer);
    if (session.recorder && session.recorder.state !== 'inactive') {
      try { session.recorder.stop(); } catch (_) { finishAgentDictation(session); }
    }
    return;
  }

  if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
    showAppAlert('Ditado indisponível nesta versão do sistema.');
    return;
  }

  let stream = null;
  agentDictationStarting = true;
  btn.disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const session = {
      stream,
      recorder: null,
      segmentTimer: null,
      transcription: Promise.resolve(),
      stopping: false,
      finished: false,
      errorShown: false
    };
    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.onended = () => {
        if (agentDictationSession === session && !session.stopping) {
          session.stopping = true;
          finishAgentDictation(session);
        }
      };
    }
    agentDictationSession = session;
    agentDictating = true;
    startAgentDictationSegment(session);
    if (!session.finished) {
      btn.classList.add('recording');
      btn.title = 'Parar ditado';
    }
  } catch (_) {
    if (stream) stream.getTracks().forEach(track => track.stop());
    showAppAlert('Não consegui acessar o microfone.');
  } finally {
    agentDictationStarting = false;
    if (!agentDictating) btn.disabled = false;
  }
}

// --------------------------- Imagens ---------------------------
function attachDashFile() {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.multiple = true;
  picker.onchange = async () => {
    const files = Array.from(picker.files || []);
    if (!files.length) return;
    for (const f of files) {
      if (!f.type || !f.type.startsWith('image/')) {
        showAppAlert('"' + f.name + '" não é uma imagem.');
        continue;
      }
      try {
        const dataUrl = await downscaleDashImage(f);
        const id = ++agentImageSeq;
        agentImages.push({ id, dataUrl, mime: f.type, name: f.name });
        addDashAttachChip(id, dataUrl, f.name);
      } catch (_) {
        showAppAlert('Não consegui ler a imagem: ' + f.name);
      }
    }
    syncDashAttachUI();
    const input = document.getElementById('dashChatInput');
    if (input) input.focus();
  };
  picker.click();
}

function downscaleDashImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const MAX = 1280;
      let w = img.width;
      let h = img.height;
      const scale = Math.min(1, MAX / Math.max(w, h));
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      try { resolve(canvas.toDataURL('image/jpeg', 0.85)); }
      catch (e) { reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
}

function addDashAttachChip(id, dataUrl, name) {
  const row = document.getElementById('dashCardAttach');
  if (!row) return;
  const chip = document.createElement('div');
  chip.className = 'dash-attach-chip';
  chip.dataset.id = String(id);
  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = name;
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'dash-attach-remove';
  rm.title = 'Remover imagem';
  rm.textContent = '×';
  rm.addEventListener('click', () => {
    const i = agentImages.findIndex(x => String(x.id) === String(id));
    if (i !== -1) agentImages.splice(i, 1);
    chip.remove();
    syncDashAttachUI();
  });
  chip.appendChild(img);
  chip.appendChild(rm);
  row.appendChild(chip);
}

function syncDashAttachUI() {
  const row = document.getElementById('dashCardAttach');
  const box = document.getElementById('dashCardbox');
  if (!row || !box) return;
  const has = agentImages.length > 0;
  row.style.display = has ? 'flex' : 'none';
  box.classList.toggle('has-attach', has);
  updateDashHint();
}

// ============================================
// Gerenciar Servidor (painel + terminal)
// ============================================
let serverTerminalHistory = [];
let serverTerminalIds = new Set();
let serverTerminalAtBottom = true;
let currentServerOverview = null;
let serverCommandHistory = [];
let serverCommandHistoryIndex = -1;
let serverUptimeBase = 0;
let serverUptimeAt = 0;
let serverUptimeRunning = false;
let serverUptimeTimer = null;
const SERVER_TERM_RENDER_MAX = 1500;
let serverErrorBadgeSeen = 0;
let serverErrorWindowStart = 0; // boot da VPS: erros antes disso nao contam no badge
let serverUptimeIsSystem = false; // uptime mostrado e o da maquina (VPS), nao do processo
let serverUnreachable = false;

function serverClock(ts) {
  try {
    return new Date(ts || Date.now()).toLocaleTimeString('pt-BR', { hour12: false });
  } catch (_) {
    return '';
  }
}

function serverFormatChrono(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

function renderServerUptime() {
  const label = document.getElementById('serverUptimeLabel');
  const value = document.getElementById('serverInfoUptime');
  if (!value) return;
  if (!serverUptimeRunning) {
    if (label) label.textContent = 'Servidor';
    value.textContent = serverUnreachable ? 'sem contato' : 'parado';
    return;
  }
  if (label) label.textContent = serverUptimeIsSystem ? 'VPS ligada há' : 'Ativo há';
  const elapsed = serverUptimeBase + Math.max(0, (Date.now() - serverUptimeAt) / 1000);
  value.textContent = serverFormatChrono(elapsed);
}

function buildServerTermLine(entry) {
  const line = document.createElement('div');
  const level = String(entry.level || 'info').replace(/[^a-z]/g, '');
  line.className = `server-term-line level-${level}`;

  const time = document.createElement('span');
  time.className = 'server-term-time';
  // Logs de dias anteriores precisam da data; senao parece que tudo aconteceu
  // "hoje" e o usuario nao consegue ver o historico desde a criacao do zap.
  let stamp = entry.time || serverClock(entry.ts);
  try {
    const d = new Date(entry.ts);
    if (!Number.isNaN(d.getTime())) {
      const now = new Date();
      const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      if (!sameDay) stamp = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${stamp}`;
    }
  } catch (_) {}
  time.textContent = stamp;

  const tag = document.createElement('span');
  tag.className = `server-term-tag tag-${level}`;
  tag.textContent = entry.source || 'SERVIDOR';

  const msg = document.createElement('span');
  msg.className = 'server-term-msg';
  msg.textContent = entry.msg == null ? '' : String(entry.msg);

  line.appendChild(time);
  line.appendChild(tag);
  line.appendChild(msg);
  return line;
}

function clearServerTerminalDom() {
  const term = document.getElementById('serverTerminal');
  if (!term) return;
  term.innerHTML = '<div class="server-terminal-empty" id="serverTerminalEmpty">Nenhum evento ainda. Os eventos do servidor aparecerão aqui.</div>';
}

function serverTerminalMatches(entry, query) {
  const q = String(query || '').toLowerCase();
  if (!q) return true;
  return `${entry.source || ''} ${entry.msg || ''}`.toLowerCase().includes(q);
}

function serverTerminalActiveQuery() {
  if (getActivePageId() !== 'gerenciar-servidor') return '';
  return String(typeof globalSearchQuery === 'string' ? globalSearchQuery : '').trim();
}

function renderServerTerminal() {
  const term = document.getElementById('serverTerminal');
  if (!term) return;
  const query = serverTerminalActiveQuery();
  const list = query
    ? serverTerminalHistory.filter((e) => serverTerminalMatches(e, query))
    : serverTerminalHistory;

  term.innerHTML = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'server-terminal-empty';
    empty.id = 'serverTerminalEmpty';
    empty.textContent = query
      ? `Nenhum evento encontrado para "${query}".`
      : 'Nenhum evento ainda. Os eventos do servidor aparecerão aqui.';
    term.appendChild(empty);
    return;
  }
  // O historico completo fica em memoria (20k); o DOM recebe so o final para
  // a tela nao travar. A busca continua percorrendo todo o historico.
  const visible = list.length > SERVER_TERM_RENDER_MAX ? list.slice(-SERVER_TERM_RENDER_MAX) : list;
  const frag = document.createDocumentFragment();
  for (const entry of visible) frag.appendChild(buildServerTermLine(entry));
  term.appendChild(frag);
  term.scrollTop = term.scrollHeight;
  serverTerminalAtBottom = true;
}

function addServerTerminalEntry(entry) {
  if (!entry || !entry.msg) return;
  const id = entry.id || `${entry.ts || ''}|${entry.source || ''}|${entry.msg}`;
  if (serverTerminalIds.has(id)) return;
  serverTerminalIds.add(id);
  if (serverTerminalIds.size > 4000) {
    const first = serverTerminalIds.values().next().value;
    if (first) serverTerminalIds.delete(first);
  }

  serverTerminalHistory.push(entry);
  if (serverTerminalHistory.length > 20000) serverTerminalHistory.shift();
  if (entry.level === 'error') updateServerErrorBadge();

  const term = document.getElementById('serverTerminal');
  if (!term) return;
  const query = serverTerminalActiveQuery();
  if (query && !serverTerminalMatches(entry, query)) return;
  const empty = document.getElementById('serverTerminalEmpty');
  if (empty) empty.remove();
  term.appendChild(buildServerTermLine(entry));
  while (term.children.length > SERVER_TERM_RENDER_MAX) term.removeChild(term.firstElementChild);
  if (serverTerminalAtBottom) term.scrollTop = term.scrollHeight;
}

function formatServerTerminalText() {
  return serverTerminalHistory.map((e) => {
    let stamp = e.time || serverClock(e.ts);
    try {
      const d = new Date(e.ts);
      if (!Number.isNaN(d.getTime())) {
        stamp = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${stamp}`;
      }
    } catch (_) {}
    return `${stamp} [${e.source || 'SERVIDOR'}] ${e.msg || ''}`;
  }).join('\n');
}

// Botoes do terminal agora sao so icone: o retorno visual fica no titulo
// (tooltip) e numa borda verde curta, sem trocar o desenho do botao.
function flashTermAction(btn, title, ms = 1500) {
  if (!btn) return;
  if (!btn.dataset.originalTitle) btn.dataset.originalTitle = btn.title || '';
  btn.classList.add('is-done');
  btn.title = title;
  clearTimeout(btn._flashTimer);
  btn._flashTimer = setTimeout(() => {
    btn.classList.remove('is-done');
    btn.title = btn.dataset.originalTitle || '';
  }, ms);
}

async function copyServerTerminal() {
  const text = formatServerTerminalText();
  const btn = document.getElementById('serverTerminalCopy');
  if (!text.trim()) {
    flashTermAction(btn, 'Nada para copiar');
    return;
  }
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch (_) { ok = false; }
  }
  flashTermAction(btn, ok ? 'Copiado!' : 'Falhou');
}

async function clearServerTerminal() {
  serverTerminalHistory = [];
  serverTerminalIds = new Set();
  clearServerTerminalDom();
  updateServerErrorBadge();
  if (window.electronAPI && window.electronAPI.serverTerminalClear) {
    try { await window.electronAPI.serverTerminalClear(); } catch (_) {}
  }
}

// ============================================
// Analises do servidor: disco e RAM em tempo real
// ============================================
const RAM_WINDOW_MS = 5 * 60 * 1000; // janela do grafico: 5 minutos
const RAM_SAMPLES_MAX = 120;
let ramSamples = [];

function analyticsNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function formatGbFromMb(mb, digits = 1) {
  const gb = analyticsNum(mb) / 1024;
  const d = gb >= 100 ? 0 : digits;
  return `${gb.toFixed(d).replace('.', ',')} GB`;
}

function renderStorageAnalytics(disk) {
  const card = document.getElementById('storageCard');
  const fill = document.getElementById('storageFill');
  const track = document.getElementById('storageTrack');
  const pctEl = document.getElementById('storageUsedPct');
  const sub = document.getElementById('storageSubtitle');
  const usedEl = document.getElementById('storageUsedLabel');
  const freeEl = document.getElementById('storageFreeLabel');
  const totalEl = document.getElementById('storageTotalLabel');
  if (!card || !fill) return;

  if (!disk) {
    if (sub) sub.textContent = 'Disco indisponível neste servidor.';
    if (pctEl) pctEl.textContent = '--';
    if (usedEl) usedEl.textContent = '--';
    if (freeEl) freeEl.textContent = '--';
    if (totalEl) totalEl.textContent = '--';
    card.classList.remove('is-warn', 'is-critical');
    fill.style.width = '0%';
    return;
  }

  const pct = Math.max(0, Math.min(100, Math.round(analyticsNum(disk.usedPct))));
  fill.style.width = `${pct}%`;
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (track) track.setAttribute('aria-valuenow', String(pct));
  if (usedEl) usedEl.textContent = formatGbFromMb(disk.usedMB);
  if (freeEl) freeEl.textContent = formatGbFromMb(disk.freeMB);
  if (totalEl) totalEl.textContent = formatGbFromMb(disk.totalMB);
  if (sub) {
    sub.textContent = `Disco ${disk.path || '/'} · ${formatGbFromMb(disk.freeMB)} livres para sessões, áudios e backups`;
  }
  card.classList.toggle('is-warn', pct >= 75 && pct < 90);
  card.classList.toggle('is-critical', pct >= 90);
}

function pushRamSample(ram) {
  const totalMB = analyticsNum(ram && ram.totalMB);
  if (!totalMB) return;
  const usedMB = Math.max(0, analyticsNum(ram.usedMB));
  const t = Date.now();
  const last = ramSamples[ramSamples.length - 1];
  if (last && t - last.t < 1500) {
    last.usedMB = usedMB;
    last.totalMB = totalMB;
  } else {
    ramSamples.push({ t, usedMB, totalMB });
  }
  while (ramSamples.length > RAM_SAMPLES_MAX) ramSamples.shift();
  while (ramSamples.length > 2 && t - ramSamples[0].t > RAM_WINDOW_MS + 20000) ramSamples.shift();
}

function smoothSvgPath(points) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] || points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] || p2;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function renderRamLabels(ram, resources) {
  const usedEl = document.getElementById('ramUsedGb');
  const totalEl = document.getElementById('ramTotalGb');
  const sub = document.getElementById('ramSubtitle');
  const procEl = document.getElementById('ramProcessLabel');
  const peakEl = document.getElementById('ramPeakLabel');
  const avgEl = document.getElementById('ramAvgLabel');
  const swapEl = document.getElementById('ramSwapLabel');
  const swapItem = document.getElementById('ramSwapItem');
  const card = document.getElementById('ramCard');

  const totalMB = analyticsNum(ram.totalMB);
  const usedMB = analyticsNum(ram.usedMB);
  const pct = totalMB ? Math.round((usedMB / totalMB) * 100) : 0;

  if (usedEl) usedEl.textContent = formatGbFromMb(usedMB);
  if (totalEl) totalEl.textContent = `de ${formatGbFromMb(totalMB)}`;

  let peak = 0;
  let sum = 0;
  for (const s of ramSamples) {
    peak = Math.max(peak, s.usedMB);
    sum += s.usedMB;
  }
  const avg = ramSamples.length ? sum / ramSamples.length : usedMB;

  if (peakEl) peakEl.textContent = formatGbFromMb(peak || usedMB);
  if (avgEl) avgEl.textContent = formatGbFromMb(avg);
  if (procEl) procEl.textContent = formatGbFromMb(resources && resources.processMB);

  if (swapEl && swapItem) {
    const swapTotal = analyticsNum(resources && resources.swap && resources.swap.totalMB);
    const swapUsed = analyticsNum(resources && resources.swap && resources.swap.usedMB);
    if (swapTotal > 0) {
      swapItem.style.display = '';
      swapEl.textContent = `${formatGbFromMb(swapUsed)} / ${formatGbFromMb(swapTotal)}`;
    } else {
      swapItem.style.display = 'none';
    }
  }

  if (sub) {
    const cores = analyticsNum(resources && resources.cpus) || 0;
    const load = resources && Array.isArray(resources.loadavg) ? analyticsNum(resources.loadavg[0]) : 0;
    const parts = [`${pct}% em uso`];
    if (cores) parts.push(`${cores} núcleo${cores === 1 ? '' : 's'}`);
    if (load) parts.push(`carga ${load.toFixed(2).replace('.', ',')}`);
    sub.textContent = parts.join(' · ');
  }

  if (card) {
    card.classList.toggle('is-high', pct >= 75 && pct < 85);
    card.classList.toggle('is-critical', pct >= 85);
  }
}

function renderRamChart() {
  const wrap = document.getElementById('ramChartWrap');
  const svg = document.getElementById('ramChart');
  const grid = document.getElementById('ramGrid');
  if (!wrap || !svg || !grid || !ramSamples.length) return;

  const w = Math.max(280, Math.round(wrap.clientWidth || 600));
  const h = Math.max(120, Math.round(wrap.clientHeight || 168));
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

  const padL = 38;
  const padR = 10;
  const padT = 8;
  const padB = 16;
  const innerW = Math.max(40, w - padL - padR);
  const innerH = Math.max(40, h - padT - padB);

  const last = ramSamples[ramSamples.length - 1];
  const totalMB = Math.max(256, analyticsNum(last.totalMB) || 1024);
  const yFor = (mb) => padT + innerH - (Math.max(0, Math.min(totalMB, mb)) / totalMB) * innerH;

  grid.innerHTML = '';
  const ns = 'http://www.w3.org/2000/svg';
  const gbStep = totalMB / 1024;

  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const yy = padT + innerH * (1 - frac);
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', String(padL));
    line.setAttribute('x2', String(w - padR));
    line.setAttribute('y1', yy.toFixed(1));
    line.setAttribute('y2', yy.toFixed(1));
    if (i === 0) line.setAttribute('class', 'ram-grid-base');
    grid.appendChild(line);

    const label = document.createElementNS(ns, 'text');
    label.setAttribute('x', String(padL - 8));
    label.setAttribute('y', String(yy + 3.2));
    label.setAttribute('text-anchor', 'end');
    const gb = (gbStep * frac);
    label.textContent = frac === 0 ? '0' : gb.toFixed(gb >= 10 ? 0 : 1).replace('.', ',');
    grid.appendChild(label);
  }

  // Linha de atencao em 85% da RAM.
  const limitY = yFor(totalMB * 0.85);
  const limit = document.createElementNS(ns, 'line');
  limit.setAttribute('x1', String(padL));
  limit.setAttribute('x2', String(w - padR));
  limit.setAttribute('y1', limitY.toFixed(1));
  limit.setAttribute('y2', limitY.toFixed(1));
  limit.setAttribute('class', 'ram-grid-limit');
  grid.appendChild(limit);

  const now = Date.now();
  const points = ramSamples.map((s) => ({
    x: padL + Math.max(0, Math.min(1, 1 - (now - s.t) / RAM_WINDOW_MS)) * innerW,
    y: yFor(s.usedMB)
  }));

  const linePath = smoothSvgPath(points);
  const lineEl = document.getElementById('ramLine');
  const areaEl = document.getElementById('ramArea');
  if (lineEl) lineEl.setAttribute('d', linePath);
  if (areaEl) {
    const baseY = padT + innerH;
    const first = points[0];
    const lastPt = points[points.length - 1];
    areaEl.setAttribute('d', `${linePath} L ${lastPt.x.toFixed(2)} ${baseY.toFixed(2)} L ${first.x.toFixed(2)} ${baseY.toFixed(2)} Z`);
  }

  const pointer = document.getElementById('ramPointer');
  if (pointer) {
    const px = points[points.length - 1].x;
    const py = points[points.length - 1].y;
    pointer.style.opacity = '1';
    for (const id of ['ramPointerDot', 'ramPointerHalo']) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.setAttribute('cx', px.toFixed(2));
      el.setAttribute('cy', py.toFixed(2));
    }
  }

  const empty = document.getElementById('ramChartEmpty');
  if (empty) empty.classList.toggle('is-hidden', ramSamples.length >= 2);
}

function renderServerAnalytics(resources) {
  if (!resources || typeof resources !== 'object') return;
  renderStorageAnalytics(resources.disk || null);
  if (resources.ram && analyticsNum(resources.ram.totalMB)) {
    pushRamSample(resources.ram);
    renderRamLabels(resources.ram, resources);
    renderRamChart();
  }
}

function serverZapStatusLabel(status) {
  const map = {
    ready: 'Funcionando',
    connecting: 'Conectando',
    waiting_qr: 'Aguardando QR',
    waiting_pairing: 'Aguardando pareamento',
    pairing_accepted: 'Sincronizando',
    authenticated: 'Autenticado',
    auth_failure: 'Erro de autenticação',
    pairing_error: 'Erro de pareamento',
    disconnected: 'Desconectado'
  };
  return map[status] || String(status || 'Desconhecido');
}

function renderServerErrors(errors) {
  const box = document.getElementById('serverRecentErrors');
  const countEl = document.getElementById('serverErrorsCount');
  if (!box) return;
  const list = Array.isArray(errors) ? errors : [];
  if (countEl) countEl.textContent = String(list.length);
  if (!list.length) {
    box.innerHTML = '<p class="health-empty">Nenhum erro registrado. Tudo certo por aqui.</p>';
    return;
  }
  box.innerHTML = '';
  for (const e of list) {
    const row = document.createElement('div');
    row.className = 'health-error-row';
    const time = document.createElement('span');
    time.className = 'health-error-time';
    time.textContent = serverClock(e.ts);
    const src = document.createElement('span');
    src.className = 'health-error-source';
    src.textContent = e.source || 'SERVIDOR';
    const msg = document.createElement('span');
    msg.className = 'health-error-msg';
    msg.textContent = String(e.msg || '');
    row.appendChild(time);
    row.appendChild(src);
    row.appendChild(msg);
    box.appendChild(row);
  }
}

function renderServerZapsList(o) {
  const listEl = document.getElementById('serverZapsList');
  const countEl = document.getElementById('serverZapsConnected');
  if (!listEl) return;
  const zaps = Array.isArray(o.zaps) ? o.zaps : [];
  const total = zaps.length;
  const connected = zaps.filter((z) => z.status === 'ready').length;
  if (countEl) countEl.textContent = `${connected}/${total}`;
  if (!total) {
    listEl.innerHTML = '<p class="health-empty">Nenhum Zap configurado.</p>';
    return;
  }
  listEl.innerHTML = '';
  for (const z of zaps) {
    const row = document.createElement('div');
    row.className = 'health-zap-row';
    const dot = document.createElement('span');
    dot.className = `zap-status-dot ${z.status === 'ready' ? 'ok' : (['auth_failure', 'pairing_error'].includes(z.status) ? 'bad' : 'warn')}`;
    const name = document.createElement('span');
    name.className = 'health-zap-name';
    name.textContent = z.name || String(z.id);
    const st = document.createElement('span');
    st.className = 'health-zap-status';
    st.textContent = serverZapStatusLabel(z.status);
    row.appendChild(dot);
    row.appendChild(name);
    row.appendChild(st);
    listEl.appendChild(row);
  }
}

// Erros que aconteceram DEPOIS do ultimo boot da VPS. O log inteiro persiste
// no disco, mas a contagem do badge comeca do zero a cada reinicio do servidor.
function serverErrorsSinceBoot() {
  const since = serverErrorWindowStart > 0 ? serverErrorWindowStart : 0;
  return serverTerminalHistory.filter((e) => {
    if (e.level !== 'error') return false;
    if (!since) return true;
    try {
      const t = new Date(e.ts).getTime();
      return Number.isNaN(t) || t >= since;
    } catch (_) { return true; }
  });
}

function countServerTerminalErrors() {
  return serverErrorsSinceBoot().length;
}

// Sinbolo de erro no canto superior direito: numero REAL de erros desde o
// ultimo reinicio do servidor. Zero erros = indicador invisivel.
function updateServerErrorBadge() {
  const btn = document.getElementById('serverErrorBadge');
  const countEl = document.getElementById('serverErrorCount');
  if (!btn || !countEl) return;
  const total = countServerTerminalErrors();
  if (total <= 0) {
    btn.style.display = 'none';
    serverErrorBadgeSeen = 0;
    return;
  }
  btn.style.display = '';
  countEl.textContent = String(total);
  btn.classList.toggle('has-new', total > serverErrorBadgeSeen);
  // O balao do status mostra a mesma contagem: mantem os dois sincronizados.
  if (currentServerOverview) updateServerStatusTooltip(currentServerOverview);
  if (document.getElementById('serverErrorsOverlay') && document.getElementById('serverErrorsOverlay').classList.contains('is-open')) {
    renderServerErrorsModal();
  }
}

function scrollToLastServerError() {
  const term = document.getElementById('serverTerminal');
  if (!term) return;
  const lines = term.querySelectorAll('.server-term-line.level-error');
  const last = lines[lines.length - 1];
  if (last) {
    last.scrollIntoView({ block: 'center', behavior: 'smooth' });
    last.classList.remove('is-flash');
    void last.offsetWidth;
    last.classList.add('is-flash');
    setTimeout(() => last.classList.remove('is-flash'), 2400);
  }
}

function serverErrorStamp(entry) {
  let stamp = entry.time || serverClock(entry.ts);
  try {
    const d = new Date(entry.ts);
    if (!Number.isNaN(d.getTime())) {
      stamp = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()} ${stamp}`;
    }
  } catch (_) {}
  return stamp;
}

function ensureServerErrorsModal() {
  if (document.getElementById('serverErrorsOverlay')) return;
  const overlay = document.createElement('div');
  overlay.id = 'serverErrorsOverlay';
  overlay.className = 'server-errors-overlay';
  overlay.innerHTML = `
    <div class="server-errors-box">
      <div class="server-errors-head">
        <div class="server-errors-title">
          <h3>Erros do servidor</h3>
          <p id="serverErrorsSub">desde o último reinício</p>
        </div>
        <span class="server-errors-total" id="serverErrorsTotal">0</span>
      </div>
      <div class="server-errors-list" id="serverErrorsList"></div>
      <div class="server-errors-foot">
        <button type="button" class="server-errors-btn primary" id="serverErrorsCopy">Copiar tudo</button>
        <button type="button" class="server-errors-btn" id="serverErrorsGoLog">Ver no log</button>
        <button type="button" class="server-errors-btn" id="serverErrorsClose">Fechar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeServerErrorsModal();
  });
  document.getElementById('serverErrorsClose').addEventListener('click', closeServerErrorsModal);
  document.getElementById('serverErrorsCopy').addEventListener('click', copyServerErrors);
  document.getElementById('serverErrorsGoLog').addEventListener('click', () => {
    closeServerErrorsModal();
    if (getActivePageId() !== 'gerenciar-servidor') navigateTo('gerenciar-servidor');
    setTimeout(scrollToLastServerError, 350);
  });
}

function renderServerErrorsModal() {
  const overlay = document.getElementById('serverErrorsOverlay');
  if (!overlay) return;
  const list = document.getElementById('serverErrorsList');
  const total = document.getElementById('serverErrorsTotal');
  const sub = document.getElementById('serverErrorsSub');
  const errors = serverErrorsSinceBoot();
  if (total) total.textContent = String(errors.length);
  if (sub) {
    sub.textContent = serverErrorWindowStart > 0
      ? `desde o último reinício (${serverClock(serverErrorWindowStart)} ${String(new Date(serverErrorWindowStart).getDate()).padStart(2, '0')}/${String(new Date(serverErrorWindowStart).getMonth() + 1).padStart(2, '0')})`
      : 'erros do log do servidor';
  }
  if (!list) return;
  list.innerHTML = '';
  if (!errors.length) {
    const empty = document.createElement('p');
    empty.className = 'server-errors-empty';
    empty.textContent = 'Nenhum erro desde o último reinício.';
    list.appendChild(empty);
    return;
  }
  // Mais recente primeiro: o que acabou de acontecer aparece no topo.
  const frag = document.createDocumentFragment();
  for (const e of errors.slice().reverse()) {
    const row = document.createElement('div');
    row.className = 'server-error-row';

    const time = document.createElement('span');
    time.className = 'server-error-time';
    time.textContent = serverErrorStamp(e);

    const tag = document.createElement('span');
    tag.className = `server-error-tag tag-${String(e.level || 'error').replace(/[^a-z]/g, '')}`;
    tag.textContent = e.source || 'SERVIDOR';

    const msg = document.createElement('span');
    msg.className = 'server-error-msg';
    msg.textContent = e.msg == null ? '' : String(e.msg);

    row.appendChild(time);
    row.appendChild(tag);
    row.appendChild(msg);
    frag.appendChild(row);
  }
  list.appendChild(frag);
}

function openServerErrorsModal() {
  ensureServerErrorsModal();
  serverErrorBadgeSeen = countServerTerminalErrors();
  updateServerErrorBadge();
  renderServerErrorsModal();
  document.getElementById('serverErrorsOverlay').classList.add('is-open');
}

function closeServerErrorsModal() {
  const overlay = document.getElementById('serverErrorsOverlay');
  if (overlay) overlay.classList.remove('is-open');
}

async function copyServerErrors() {
  const errors = serverErrorsSinceBoot();
  const btn = document.getElementById('serverErrorsCopy');
  const text = errors.map((e) => `[${serverErrorStamp(e)}] [${e.source || 'SERVIDOR'}] ${e.msg || ''}`).join('\n');
  if (!text) {
    flashTermAction(btn, 'Nada para copiar');
    return;
  }
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch (_) { ok = false; }
  }
  flashTermAction(btn, ok ? 'Copiado!' : 'Falhou');
}

function onServerErrorBadgeClick() {
  openServerErrorsModal();
}

// Balao do indicador de status: dados REAIS do overview (nada simulado).
// A cor da bolinha segue o level do servidor (verde/amarelo/vermelho) e o
// balao explica o motivo exato.
function serverTooltipStateLine(o) {
  const errCount = countServerTerminalErrors();
  const zaps = Array.isArray(o.zaps) ? o.zaps : [];
  const broken = zaps.filter((z) => z.status === 'auth_failure' || z.status === 'pairing_error').length;
  const connected = zaps.filter((z) => z.status === 'ready').length;
  if (!o.running) {
    return { text: o.paused ? 'Servidor desligado' : 'Servidor sem conexão', cls: 'bad' };
  }
  if (o.level === 'bad') {
    if (broken > 0) return { text: `${broken} ${broken === 1 ? 'Zap comprometido' : 'Zaps comprometidos'} (sessão invalidada — faça o pareamento novamente)`, cls: 'bad' };
    if (zaps.length > 0 && connected === 0) return { text: 'Nenhum Zap conectado — o servidor não envia mensagens', cls: 'bad' };
    return { text: o.label || 'Servidor com problema crítico', cls: 'bad' };
  }
  if (o.level === 'warn') {
    if (errCount > 0) return { text: `Funcionando com ${errCount} ${errCount === 1 ? 'erro' : 'erros'}`, cls: 'warn' };
    if (connected < zaps.length) {
      const off = zaps.length - connected;
      return { text: `Funcionando com ${off} ${off === 1 ? 'Zap fora do ar' : 'Zaps fora do ar'}`, cls: 'warn' };
    }
    return { text: o.label || 'Funcionando com avisos', cls: 'warn' };
  }
  return { text: 'Funcionando sem erros', cls: 'ok' };
}

function serverTooltipRow(label, value, cls) {
  const row = document.createElement('div');
  row.className = 'server-tooltip-row';
  const k = document.createElement('span');
  k.className = 'server-tooltip-key';
  k.textContent = label;
  const v = document.createElement('span');
  v.className = `server-tooltip-val ${cls || ''}`;
  v.textContent = value;
  row.appendChild(k);
  row.appendChild(v);
  return row;
}

function buildServerStatusTooltip(o) {
  if (!o) {
    const box = document.createElement('div');
    box.className = 'server-tooltip-box';
    box.appendChild(serverTooltipRow('Estado', 'Sem resposta do servidor', 'bad'));
    const since = serverUnreachable ? new Date().toLocaleTimeString('pt-BR', { hour12: false }) : '';
    if (since) box.appendChild(serverTooltipRow('Sem contato desde', since, ''));
    return box;
  }
  const box = document.createElement('div');
  box.className = 'server-tooltip-box';

  const state = serverTooltipStateLine(o);
  box.appendChild(serverTooltipRow('Estado', state.text, state.cls));
  if (o.hint && o.hint !== state.text) box.appendChild(serverTooltipRow('Detalhe', o.hint, ''));

  const zaps = Array.isArray(o.zaps) ? o.zaps : [];
  const connected = zaps.filter((z) => z.status === 'ready').length;
  box.appendChild(serverTooltipRow('Zaps', `${connected} de ${zaps.length} conectados`, connected === zaps.length && zaps.length > 0 ? 'ok' : (connected < zaps.length ? 'warn' : '')));

  const offline = zaps.filter((z) => z.status !== 'ready');
  if (offline.length) {
    const names = offline.slice(0, 4).map((z) => `${z.name || z.id} (${serverZapStatusLabel(z.status)})`).join(', ');
    const extra = offline.length > 4 ? ` +${offline.length - 4} outros` : '';
    box.appendChild(serverTooltipRow('Fora do ar', names + extra, 'warn'));
  }

  const ram = (o.resources && o.resources.ram) || null;
  if (ram) {
    box.appendChild(serverTooltipRow('RAM', `${ram.usedPct}% em uso de ${ram.totalGB} GB`, ram.usedPct >= 85 ? 'bad' : (ram.usedPct >= 70 ? 'warn' : '')));
  }
  const disk = (o.resources && o.resources.disk) || null;
  if (disk) {
    box.appendChild(serverTooltipRow('Disco', `${disk.usedPct}% em uso de ${disk.totalGB} GB`, disk.usedPct >= 85 ? 'bad' : (disk.usedPct >= 70 ? 'warn' : '')));
  }

  const stt = o.transcription || null;
  if (stt && stt.enabled !== false) {
    const totals = stt.totals || {};
    const queue = stt.queue || {};
    const pending = Number(queue.waiting) || 0;
    const running = Number(queue.active) || 0;
    const done = Number(totals.completed) || 0;
    const failed = Number(totals.failed) || 0;
    const p50 = stt.timing && stt.timing.stt ? Number(stt.timing.stt.p50) || 0 : 0;
    const health = stt.engine ? stt.engine.healthy : null;
    const parts = [formatCount(done, 'transcrito', 'transcritos')];
    parts.push(pending || running ? `fila ${pending + running}` : 'fila vazia');
    if (p50 > 0) parts.push(`p50 ${p50 >= 1000 ? (p50 / 1000).toFixed(1) + ' s' : p50 + ' ms'}`);
    if (failed > 0) parts.push(formatCount(failed, 'falha', 'falhas'));
    const cls = health === false ? 'bad' : (failed > 0 ? 'warn' : (pending + running > 0 ? 'warn' : 'ok'));
    const label = health === false ? 'Áudio (motor parado)' : 'Áudio';
    box.appendChild(serverTooltipRow(label, parts.join(' · '), cls));
  }

  const sysUp = Number(o.systemUptime) || 0;
  if (sysUp > 0) box.appendChild(serverTooltipRow('VPS ligada há', serverFormatChrono(sysUp), ''));

  const sinceBoot = serverErrorsSinceBoot();
  const lastErr = sinceBoot.length ? sinceBoot[sinceBoot.length - 1] : null;
  if (lastErr && lastErr.msg) {
    const short = String(lastErr.msg).length > 90 ? String(lastErr.msg).slice(0, 90) + '...' : String(lastErr.msg);
    box.appendChild(serverTooltipRow('Último erro', `${serverErrorStamp(lastErr)} - ${short}`, 'warn'));
  }

  if (Number.isFinite(Number(o.remoteAgeSec)) && o.remoteAgeSec != null) {
    const sec = Number(o.remoteAgeSec);
    box.appendChild(serverTooltipRow('Atualizado', sec < 60
      ? `há ${formatCount(Math.max(0, Math.floor(sec)), 'segundo', 'segundos')}`
      : `há ${formatCount(Math.floor(sec / 60), 'minuto', 'minutos')}`, sec > 300 ? 'warn' : ''));
  }
  return box;
}

function ensureServerStatusTooltip() {
  if (document.getElementById('serverStatusTooltip')) return;
  const tip = document.createElement('div');
  tip.id = 'serverStatusTooltip';
  tip.className = 'server-status-tooltip';
  tip.style.display = 'none';
  document.body.appendChild(tip);
}

function updateServerStatusTooltip(o) {
  ensureServerStatusTooltip();
  const tip = document.getElementById('serverStatusTooltip');
  tip.innerHTML = '';
  tip.appendChild(buildServerStatusTooltip(o));
}

function updateServerOverviewDom(o) {
  if (!o) return;
  const running = !!o.running;
  const cls = !running || o.level === 'bad' ? 'bad' : (o.level === 'warn' ? 'warn' : 'ok');

  const statusText = !running
    ? 'Não funcionando'
    : (o.level === 'ok' ? 'Funcionando' : 'Funcionando com erros');

  const dot = document.getElementById('serverStatusDot');
  if (dot) {
    dot.className = `panel-status-dot server-status-dot ${cls}`;
  }

  const label = document.getElementById('serverStatusLabel');
  if (label) {
    label.textContent = o.label || statusText;
    label.dataset.level = cls;
  }

  const pill = document.getElementById('serverStatusPill');
  if (pill) {
    pill.dataset.status = statusText;
  }

  renderServerErrors(o.errors);
  renderServerZapsList(o);

  const btn = document.getElementById('serverRestartBtn');
  if (btn && !btn.classList.contains('is-busy')) {
    btn.disabled = false;
    btn.title = 'Reinicia a VPS inteira. O aplicativo volta sozinho em cerca de 1 minuto.';
  }

  const total = Math.max(0, Number(o.total) || 0);
  const zaps = document.getElementById('serverInfoZaps');
  if (zaps) zaps.textContent = String(total);
  const zapsLabel = document.getElementById('serverInfoZapsLabel');
  if (zapsLabel) zapsLabel.textContent = total === 1 ? 'Zap' : 'Zaps';

  // O boot da maquina e a referencia da contagem de erros do badge:
  // reiniciou a VPS, a contagem comeca do zero (o log continua no disco).
  if (o.systemBootAt) {
    try {
      const t = new Date(o.systemBootAt).getTime();
      if (!Number.isNaN(t)) serverErrorWindowStart = t;
    } catch (_) {}
  }

  // O balao usa a mesma janela de erros do badge: precisa vir DEPOIS.
  updateServerStatusTooltip(o);

  // Tempo mostrado: preferencia pelo tempo REAL da VPS ligada (os.uptime),
  // que so zera quando a maquina reinicia. Fallback: uptime do processo.
  const sysUp = Number(o.systemUptime) || 0;
  if (sysUp > 0) {
    serverUptimeBase = sysUp;
    serverUptimeAt = Date.now();
    serverUptimeRunning = true;
    serverUptimeIsSystem = true;
  } else {
    serverUptimeBase = Math.max(0, Number(o.uptime) || 0);
    serverUptimeAt = Date.now();
    serverUptimeRunning = running;
    serverUptimeIsSystem = false;
  }
  renderServerUptime();
  updateServerErrorBadge();

  renderServerAnalytics(o.resources);
}

async function refreshServerOverview() {
  if (!window.electronAPI || !window.electronAPI.serverOverview) return;
  try {
    const o = await window.electronAPI.serverOverview();
    if (!o) return;
    if (serverUnreachable) {
      serverUnreachable = false;
      addServerTerminalEntry({
        ts: new Date().toISOString(),
        time: serverClock(),
        level: 'success',
        source: 'CONEXAO',
        msg: 'Servidor respondendo novamente.'
      });
    }
    currentServerOverview = o;
    updateServerOverviewDom(o);
  } catch (_) {
    // O servidor caiu (ou a internet). Congela o cronometro para nao contar
    // tempo falso e registra UMA entrada de erro local enquanto durar a queda.
    serverUptimeAt = Date.now();
    if (!serverUnreachable) {
      serverUnreachable = true;
      addServerTerminalEntry({
        ts: new Date().toISOString(),
        time: serverClock(),
        level: 'error',
        source: 'CONEXAO',
        msg: 'Sem resposta do servidor - verifique a internet e se a VPS esta ligada.'
      });
      updateServerStatusTooltip(null);
      updateServerErrorBadge();
    }
  }
}

async function restartServer() {
  if (!window.electronAPI || !window.electronAPI.serverRestart) return;
  const question = 'Reiniciar o servidor agora?\n\nA VPS inteira será reiniciada e o aplicativo volta sozinho em cerca de 1 minuto. As conversas continuam salvas.';
  const ok = await confirmAppAction(question, { danger: true });
  if (!ok) return;
  const btn = document.getElementById('serverRestartBtn');
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-busy');
    const label = btn.querySelector('span');
    if (label) label.textContent = 'Reiniciando...';
  }
  let started = false;
  try {
    const r = await window.electronAPI.serverRestart();
    if (r && r.ok === false) {
      showAppAlert(`Não foi possível reiniciar o servidor: ${r.error || 'erro desconhecido'}`);
      return;
    }
    started = true;
  } catch (e) {
    // A conexao pode cair no meio do reinicio: isso e esperado.
    started = true;
  } finally {
    if (!started && btn) {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      const label = btn.querySelector('span');
      if (label) label.textContent = 'Reiniciar servidor';
    }
  }
  if (started) showRestartOverlay();
}

function showRestartOverlay() {
  let overlay = document.getElementById('serverRestartOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'serverRestartOverlay';
    overlay.className = 'server-restart-overlay';
    overlay.innerHTML = `
      <div class="server-restart-box">
        <div class="server-restart-spinner" aria-hidden="true"></div>
        <h3>Reiniciando o servidor</h3>
        <p id="serverRestartText">A VPS está reiniciando. O painel volta sozinho assim que o servidor responder.</p>
        <div class="server-restart-progress"><span id="serverRestartBar"></span></div>
        <div class="server-restart-meta" id="serverRestartMeta">aguardando o servidor...</div>
      </div>`;
    document.body.appendChild(overlay);
  }
  overlay.classList.add('is-open');
  const startedAt = Date.now();

  async function poll() {
    const meta = document.getElementById('serverRestartMeta');
    const bar = document.getElementById('serverRestartBar');
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    if (meta) meta.textContent = `aguardando o servidor... ${formatCount(elapsed, 'segundo', 'segundos')}`;
    if (bar) bar.style.width = `${Math.min(96, 8 + elapsed * 2.2)}%`;
    let alive = false;
    try {
      if (window.electronAPI && window.electronAPI.serverOverview) {
        const o = await window.electronAPI.serverOverview();
        alive = !!(o && typeof o === 'object');
      }
    } catch (_) { alive = false; }
    if (alive) {
      if (bar) bar.style.width = '100%';
      const text = document.getElementById('serverRestartText');
      if (text) text.textContent = 'Servidor no ar. Recarregando o painel...';
      setTimeout(() => window.location.reload(), 900);
      return;
    }
    setTimeout(poll, 4000);
  }
  setTimeout(poll, 6000);
}

async function sendServerCommand() {
  const input = document.getElementById('serverTerminalInput');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  serverCommandHistory.push(text);
  if (serverCommandHistory.length > 50) serverCommandHistory.shift();
  serverCommandHistoryIndex = -1;
  if (!window.electronAPI || !window.electronAPI.serverCommand) return;
  try {
    await window.electronAPI.serverCommand(text);
  } catch (e) {
    addServerTerminalEntry({
      level: 'error',
      source: 'PAINEL',
      msg: `Falha ao enviar comando: ${e.message}`,
      ts: new Date().toISOString(),
      time: serverClock()
    });
  }
  input.focus();
}


function initServerPage() {
  if (!window.electronAPI || !window.electronAPI.serverOverview) return;

  const term = document.getElementById('serverTerminal');
  if (term) {
    term.addEventListener('scroll', () => {
      serverTerminalAtBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 45;
    });
  }

  if (window.electronAPI.onServerTerminalLog) {
    window.electronAPI.onServerTerminalLog((entry) => addServerTerminalEntry(entry));
  }
  if (window.electronAPI.onServerTerminalCleared) {
    window.electronAPI.onServerTerminalCleared(() => {
      serverTerminalHistory = [];
      serverTerminalIds = new Set();
      clearServerTerminalDom();
    });
  }

  if (window.electronAPI.serverTerminalLogs) {
    window.electronAPI.serverTerminalLogs().then((list) => {
      if (!Array.isArray(list)) return;
      const known = new Set(serverTerminalHistory.map((e) => e.id));
      for (const entry of list) {
        if (!entry || !entry.msg) continue;
        const id = entry.id || `${entry.ts || ''}|${entry.source || ''}|${entry.msg}`;
        if (known.has(id) || serverTerminalIds.has(id)) continue;
        serverTerminalIds.add(id);
        serverTerminalHistory.push(entry);
      }
      if (serverTerminalHistory.length > 20000) serverTerminalHistory = serverTerminalHistory.slice(-20000);
      updateServerErrorBadge();
      renderServerTerminal();
    }).catch(() => {});
  }

  const powerBtn = document.getElementById('serverRestartBtn');
  if (powerBtn) powerBtn.addEventListener('click', restartServer);

  const clearBtn = document.getElementById('serverTerminalClear');
  if (clearBtn) clearBtn.addEventListener('click', clearServerTerminal);

  const copyBtn = document.getElementById('serverTerminalCopy');
  if (copyBtn) copyBtn.addEventListener('click', copyServerTerminal);

  const downloadBtn = document.getElementById('serverTerminalDownload');
  if (downloadBtn) {
    downloadBtn.addEventListener('click', async () => {
      if (!window.electronAPI || !window.electronAPI.serverTerminalExport) return;
      try {
        const r = await window.electronAPI.serverTerminalExport();
        // No modo local r e {ok, path}, no modo remoto r e a lista de linhas
        if (Array.isArray(r)) {
          const blob = new Blob([r.map(e => `[${e.time || ''}][${e.source || ''}] ${e.msg || ''}`).join('\n')], { type: 'text/plain' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `terminal-log-${new Date().toISOString().slice(0, 10)}.txt`;
          a.click();
          URL.revokeObjectURL(url);
          flashTermAction(downloadBtn, 'Log baixado!');
        } else if (r && r.ok) {
          flashTermAction(downloadBtn, 'Log salvo!');
        } else if (r && !r.canceled) {
          showAppAlert(r.error || 'Não foi possível salvar o log.');
        }
      } catch (e) {
        showAppAlert('Erro ao salvar o log: ' + e.message);
      }
    });
  }

  const form = document.getElementById('serverTerminalForm');
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      sendServerCommand();
    });
  }

  const input = document.getElementById('serverTerminalInput');
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp') {
        if (!serverCommandHistory.length) return;
        e.preventDefault();
        if (serverCommandHistoryIndex === -1) serverCommandHistoryIndex = serverCommandHistory.length - 1;
        else if (serverCommandHistoryIndex > 0) serverCommandHistoryIndex--;
        input.value = serverCommandHistory[serverCommandHistoryIndex] || '';
        input.setSelectionRange(input.value.length, input.value.length);
      } else if (e.key === 'ArrowDown') {
        if (serverCommandHistoryIndex === -1) return;
        e.preventDefault();
        if (serverCommandHistoryIndex < serverCommandHistory.length - 1) {
          serverCommandHistoryIndex++;
          input.value = serverCommandHistory[serverCommandHistoryIndex] || '';
        } else {
          serverCommandHistoryIndex = -1;
          input.value = '';
        }
      }
    });
  }

  const badgeBtn = document.getElementById('serverErrorBadge');
  if (badgeBtn) badgeBtn.addEventListener('click', onServerErrorBadgeClick);
  updateServerErrorBadge();

  // Balao com os stats reais ao passar o mouse no indicador de status.
  const statusPill = document.getElementById('serverStatusPill');
  if (statusPill) {
    ensureServerStatusTooltip();
    const tip = document.getElementById('serverStatusTooltip');
    const showTip = () => {
      const r = statusPill.getBoundingClientRect();
      tip.style.display = 'block';
      const tw = tip.offsetWidth;
      let left = Math.round(r.left + r.width / 2 - tw / 2);
      left = Math.max(8, Math.min(left, window.innerWidth - tw - 8));
      tip.style.left = `${left}px`;
      tip.style.top = `${Math.round(r.bottom + 8)}px`;
    };
    statusPill.addEventListener('mouseenter', showTip);
    statusPill.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    window.addEventListener('resize', () => { tip.style.display = 'none'; });
  }

  renderServerUptime();
  if (!serverUptimeTimer) {
    serverUptimeTimer = setInterval(() => {
      if (!document.hidden) renderServerUptime();
    }, 1000);
  }

  refreshServerOverview();
  // 3s: o grafico de RAM precisa de amostras frequentes para parecer "ao vivo".
  setInterval(() => {
    if (getActivePageId() === 'gerenciar-servidor' && !document.hidden) refreshServerOverview();
  }, 3000);

  // O grafico e desenhado em pixels (viewBox = tamanho real). Ao redimensionar
  // a janela, redesenha com as amostras que ja existem.
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (getActivePageId() === 'gerenciar-servidor') renderRamChart();
    }, 120);
  });
}

// ============================================
// Start App
// ============================================
// O app.js pode ser carregado dinamicamente (modo remoto, apos o login).
// Por isso o boot considera o DOMContentLoaded ja ter passado.
function startApp() {
  try { init(); } catch (e) { console.error('Erro no init:', e); }
  try { initWhatsApp(); } catch (e) { console.error('Erro no initWhatsApp:', e); }
  try { initServerPage(); } catch (e) { console.error('Erro em initServerPage:', e); }
  try { setupTrainingListeners(); } catch (e) { console.error('Erro em setupTrainingListeners:', e); }
  if (window.electronAPI && window.electronAPI.onServerPowerUpdated) {
    window.electronAPI.onServerPowerUpdated((data) => {
      console.log('Server power updated:', data);
      refreshServerOverview();
    });
  }
  // Qualquer erro do proprio painel tambem entra no log (e sobe o badge):
  // nada quebra em silencio sem deixar rastro visivel para corrigir.
  window.addEventListener('error', (ev) => {
    try {
      const file = ev.filename ? String(ev.filename).split(/[\\/]/).pop() : 'painel';
      addServerTerminalEntry({
        ts: new Date().toISOString(),
        time: serverClock(),
        level: 'error',
        source: 'PAINEL',
        msg: `Erro no painel (${file}:${ev.lineno || '?'}): ${ev.message || 'desconhecido'}`
      });
    } catch (_) {}
  });
  window.addEventListener('unhandledrejection', (ev) => {
    try {
      const msg = ev.reason && ev.reason.message ? ev.reason.message : String(ev.reason || 'desconhecido');
      addServerTerminalEntry({
        ts: new Date().toISOString(),
        time: serverClock(),
        level: 'error',
        source: 'PAINEL',
        msg: `Promessa não tratada no painel: ${msg}`
      });
    } catch (_) {}
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startApp);
} else {
  startApp();
}
