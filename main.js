const { app, BrowserWindow, ipcMain, dialog, nativeImage, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const WhatsAppManager = require('./src/js/whatsapp-manager');
const AIResponder = require('./src/js/ai-responder');
const { resolveReplyMedia } = require('./src/js/media-resolver');
const { verifyMessage } = require('./src/js/message-guard');
const { isWithinWorkHours } = require('./src/js/work-hours');

// Nucleo compartilhado com o backend (sem dependencia de Electron)
const { createPaths } = require('./src/core/paths');
const { createJsonStore } = require('./src/core/json-store');
const billingCore = require('./src/core/billing');
const { BillingStore } = require('./src/core/billing-store');
const { createEventBus } = require('./src/core/events');
const { createTypingService } = require('./src/core/messaging/typing');
const { createMessagePipeline } = require('./src/core/messaging/pipeline');
const { AudioTaskStore } = require('./src/core/audio/task-store');
const { AudioScheduler } = require('./src/core/audio/scheduler');
const { AudioPipeline } = require('./src/core/audio/pipeline');
const { createAudioPreparer } = require('./src/core/audio/ffmpeg');
const { createSttSystem } = require('./src/core/stt');
const { resourcesSnapshot } = require('./src/core/resources');
const { normalizeProvider, discoverProviderModels } = require('./src/core/providers');
const { ZapLogStore } = require('./src/core/zap-log-store');
const { readBackupHealthAsync } = require('./src/core/backup-health');
const { diffZap, hashText } = require('./src/js/zap-log');
const { redactText } = require('./src/js/agent-security');
const { spawn } = require('child_process');

// Superficie unica de comandos: o IPC do Setup e a API do backend chamam os
// mesmos handlers, garantindo comportamento identico nos dois transportes.
const commandHandlers = new Map();
function handle(channel, fn) {
  commandHandlers.set(channel, fn);
  if (ipcMain && typeof ipcMain.handle === 'function') ipcMain.handle(channel, fn);
}
async function invokeCommand(channel, ...args) {
  const fn = commandHandlers.get(channel);
  if (!fn) throw new Error(`Comando desconhecido: ${channel}`);
  return await fn({}, ...args);
}
function hasCommand(channel) {
  return commandHandlers.has(channel);
}
function listCommands() {
  return [...commandHandlers.keys()];
}

const secureMemoryStore = new Map();
function secureStorePath() {
  return path.join(app.getPath('userData'), 'secure-store.json');
}
function readSecureStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(secureStorePath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) { return {}; }
}
function secureStoreGet(key) {
  const name = String(key || '');
  if (!/^(?:link\.api\.token:.+|linknozap_agent_chat_v1)$/.test(name)) return '';
  const store = readSecureStore();
  const encrypted = store[name] || secureMemoryStore.get(name) || '';
  if (!encrypted) return '';
  try {
    if (!safeStorage.isEncryptionAvailable()) return secureMemoryStore.get(name) || '';
    return safeStorage.decryptString(Buffer.from(String(encrypted), 'base64'));
  } catch (_) { return ''; }
}
function secureStoreSet(key, value) {
  const name = String(key || '');
  if (!/^(?:link\.api\.token:.+|linknozap_agent_chat_v1)$/.test(name)) return false;
  const text = String(value || '');
  const store = readSecureStore();
  if (!text) {
    delete store[name];
    secureMemoryStore.delete(name);
  } else {
    secureMemoryStore.set(name, text);
    if (!safeStorage.isEncryptionAvailable()) return false;
    store[name] = safeStorage.encryptString(text).toString('base64');
  }
  try {
    const file = secureStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(temporary, file);
    return !text || !!store[name];
  } catch (_) { return false; }
}
function registerSecureStoreIpc() {
  if (!ipcMain || typeof ipcMain.on !== 'function') return;
  ipcMain.on('secure-store-get', (event, key) => { event.returnValue = secureStoreGet(key); });
  ipcMain.on('secure-store-set', (event, key, value) => { event.returnValue = secureStoreSet(key, value); });
}

// Garante que binarios extras (ffmpeg, etc.) no mesmo diretorio do .exe sejam encontrados pelo PATH
if (process.env.PATH) {
  const execDir = path.dirname(process.execPath || __dirname);
  process.env.PATH = execDir + path.delimiter + process.env.PATH;
} else {
  process.env.PATH = path.dirname(process.execPath || __dirname);
}

if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('com.linknowhatsapp.app');
}

// Memoria de conversas: historico dos dias anteriores vai junto no prompt da
// IA e tambem e gravado em .txt (<dados>/memorias/<zapId>/<contato>.txt).
const MEMORY_DAYS = 3;
const MEMORY_MAX_CHARS = 6000;

// Citacao eventual: chance de, numa resposta com varias mensagens, UMA delas
// sair como "responder citando" a mensagem do cliente (mostra qual mensagem
// esta sendo respondida, sem dizer nada no texto).
const QUOTE_CHANCE = 0.35;
const ConversationStore = require('./src/js/conversation-store');
const AutoMessageManager = require('./src/js/auto-message');
const AppAgent = require('./src/js/app-agent');
const ServerSync = require('./src/js/server-sync');

let mainWindow;
let whatsappManager;
let aiResponder;
let conversationStore = null;
let autoMessage = null;
let appAgent = null;
let rendererDragging = false;
let serverSync = null;
let serverMode = false;
let serverModeRequested = false;
let serverKnownZaps = null;
const zapErrors = new Map();

// Um evaluate do wwebjs numa pagina morta (teardown de LOGOUT) rejeita sem
// catcher e no Node derrubaria o processo inteiro. Aqui registra no terminal
// do painel (persistente) e segue rodando: rejeicao nao derruba o servico.
process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.stack ? String(reason.stack) : String(reason);
  try {
    pushLogLine(`${new Date().toISOString()} [UNHANDLED] Promessa rejeitada sem tratamento: ${msg}`);
    appendServerTerminalEntry({
      level: 'error',
      source: 'SISTEMA',
      msg: `Promessa rejeitada sem tratamento: ${msg}`
    });
  } catch (_) {}
  _err('[UNHANDLED] Promessa rejeitada sem tratamento:', msg);
});

// Excecao nao tratada deixa o processo em estado indefinido: registra no
// terminal (o arquivo persiste no disco) e sai; o systemd (Restart=always)
// sobe o servico de novo em segundos. O erro continua visivel no painel.
process.on('uncaughtException', (err) => {
  const msg = err && err.stack ? String(err.stack) : String(err);
  try {
    pushLogLine(`${new Date().toISOString()} [FATAL] Excecao nao tratada: ${msg}`);
    appendServerTerminalEntry({
      level: 'error',
      source: 'SISTEMA',
      msg: `Excecao nao tratada (o servico reinicia sozinho): ${msg}`
    });
  } catch (_) {}
  _err('[FATAL] Excecao nao tratada:', msg);
  setTimeout(() => process.exit(1), 200);
});

const MAX_LOG_LINES = 500;
const logRing = [];
function pushLogLine(line) {
  logRing.push(line);
  if (logRing.length > MAX_LOG_LINES) logRing.splice(0, logRing.length - MAX_LOG_LINES);
}
function formatLogArgs(args) {
  return args.map((a) => {
    if (typeof a === 'string') return a;
    if (a && a.stack) return String(a.stack);
    try { return JSON.stringify(a); } catch (_) { return String(a); }
  }).join(' ');
}
const _log = console.log.bind(console);
const _err = console.error.bind(console);
const _warn = console.warn.bind(console);

// ------------------------------------------------------------
// Terminal do servidor (historico persistente + eventos ao vivo)
// ------------------------------------------------------------
const TERMINAL_MAX_LINES = 20000;
const TERMINAL_TRIM_TO = 18000;
let terminalLog = [];
let terminalFileLoaded = false;
let terminalSeq = 0;
let lastServerError = null;
const terminalKnownKeys = new Set();

function terminalEntryKey(entry) {
  return `${entry.ts || ''}|${entry.level || ''}|${entry.source || ''}|${entry.msg || ''}`;
}

// Eventos internos que nao interessam no painel (sorteio de tempo, typing,
// cache, bateria etc.). Erros nunca sao filtrados.
const TERMINAL_NOISE = [
  /sorteio de tempo/i,
  /resposta instantanea ativada/i,
  /digitacao realista/i,
  /faltam\s+[\d.,]+s\s+com\s+"digitando/i,
  /indicador\s+"?digitando"?/i,
  /\[WHATSAPP\].*carregando:/i,
  /carregando:\s*\d+%/i,
  /^Zap\s+.*state:/i,
  /estado do socket:/i,
  /QR Code gerado/i,
  /Codigo de pareamento gerado/i,
  /Codigo do zap .*gravado em/i,
  /Codigo pronto em/i,
  /\[WHATSAPP\].*bateria:/i,
  /\[WHATSAPP\].*state:/i,
  /contatos persistidos carregados/i,
  /novos contatos \(total/i,
  /mensagem de grupo descartada/i,
  /^save-zaps:/i,
  /^save-providers:/i,
  /^save-trainings:/i,
  /\[CACHE\]/i,
  /commit sem mudancas/i,
  /^Pulando .*\(falhou recentemente\)$/i,
  /\bheartbeat\b/i
];

function terminalFilePath() {
  return getFilePath('server-terminal.jsonl');
}

function terminalTime(ts) {
  try {
    return new Date(ts || Date.now()).toLocaleTimeString('pt-BR', { hour12: false });
  } catch (_) {
    return '';
  }
}

function normalizeTerminalEntry(input) {
  const src = input && typeof input === 'object' ? input : { msg: String(input || '') };
  const ts = src.ts || new Date().toISOString();
  let source = String(src.source || 'SERVIDOR').trim();
  if (source.length > 18) source = source.slice(0, 18);
  const level = String(src.level || 'info').toLowerCase();
  return {
    id: src.id || `${ts}-${++terminalSeq}`,
    ts,
    time: src.time || terminalTime(ts),
    level,
    source,
    msg: String(src.msg == null ? '' : src.msg),
    remote: !!src.remote
  };
}

function writeTerminalFile() {
  try {
    ensureDataDir();
    const p = terminalFilePath();
    const tmp = p + '.tmp';
    const body = terminalLog.map((e) => JSON.stringify(e)).join('\n');
    fs.writeFileSync(tmp, body ? body + '\n' : '');
    fs.renameSync(tmp, p);
  } catch (_) { /* disco indisponivel: mantem so em memoria */ }
}

function loadTerminalFromDisk() {
  if (terminalFileLoaded) return;
  terminalFileLoaded = true;
  try {
    ensureDataDir();
    const p = terminalFilePath();
    if (!fs.existsSync(p)) return;
    const raw = fs.readFileSync(p, 'utf8');
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.msg) entries.push(normalizeTerminalEntry(parsed));
      } catch (_) { /* linha corrompida */ }
    }
    terminalLog = entries.slice(-TERMINAL_MAX_LINES);
    for (const entry of terminalLog) terminalKnownKeys.add(terminalEntryKey(entry));
    if (entries.length > TERMINAL_MAX_LINES) writeTerminalFile();
  } catch (_) { /* sem historico acessivel */ }
}

function sendTerminalEntry(entry) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('server-terminal-log', entry);
  }
}

function appendServerTerminalEntry(input, opts) {
  const options = opts || {};
  const entry = normalizeTerminalEntry(input);
  if (!entry.msg) return null;

  loadTerminalFromDisk();
  const key = terminalEntryKey(entry);
  if (terminalKnownKeys.has(key)) return null;
  terminalKnownKeys.add(key);
  if (terminalKnownKeys.size > 6000) {
    const first = terminalKnownKeys.values().next().value;
    if (first) terminalKnownKeys.delete(first);
  }
  if (options.remote) entry.remote = true;

  if (entry.level === 'error') {
    lastServerError = { msg: entry.msg, at: Date.now(), source: entry.source };
  }

  terminalLog.push(entry);
  if (terminalLog.length > TERMINAL_MAX_LINES) {
    terminalLog = terminalLog.slice(-TERMINAL_TRIM_TO);
    writeTerminalFile();
  } else {
    try {
      ensureDataDir();
      fs.appendFileSync(terminalFilePath(), JSON.stringify(entry) + '\n');
    } catch (_) { /* mantem so em memoria */ }
  }
  sendTerminalEntry(entry);
  coreEvents.emit('server-terminal-log', entry);
  return entry;
}

function clearServerTerminal() {
  terminalLog = [];
  terminalKnownKeys.clear();
  writeTerminalFile();
  // Marca o momento da limpeza para nao reimportar logs antigos do servidor
  // 24h no proximo sync/restart.
  try {
    ensureDataDir();
    fs.writeFileSync(getFilePath('server-terminal-clear.at'), new Date().toISOString());
  } catch (_) {}
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('server-terminal-cleared');
  }
  coreEvents.emit('server-terminal-cleared', { at: new Date().toISOString() });
  appendServerTerminalEntry({ level: 'info', source: 'PAINEL', msg: 'Terminal limpo.' });
}

function classifyTerminalLevel(msg) {
  const text = String(msg || '');
  if (/^Pulando .*\(falhou recentemente\)$/i.test(text)) return 'info';
  if (/high demand|rate limit|temporarily unavailable|model is currently overloaded|status(?: code)?\s*429|status(?: code)?\s*503/i.test(text)) return 'warn';
  if (/\b(error|erro|erros|falha|falhou|failed|failure|exception|rejeitad[oa]|negad[oa]|timeout|travad[oa]|indisponivel|desconectad[oa]|auth_failure|pairing_error|corrompid[oa]|corrupt[oa]|invalido|invalida|excecao|nao responde|sem resposta)\b/i.test(text)) return 'error';
  if (/\b(aviso|warning|warn|ignorad[oa]|descartad[oa]|lent[oa]|aguardando|pausad[oa]|pendente)\b/i.test(text)) return 'warn';
  if (/\b(conectado|autenticado|pronto|sucesso|funcionando|ok)\b/i.test(text)) return 'success';
  return 'info';
}

function parseConsoleLine(line) {
  const raw = String(line || '');
  if (!raw) return null;

  // Formato dos logs do app: [ISO] [LOG][tipo] Zap 123: mensagem
  // Formato do whatsapp-manager: [ISO] [HH:MM:SS][LOG][tipo] Zap 123: mensagem
  const m = raw.match(/^(\d{4}-\d{2}-\d{2}T\S+)\s+(?:\[\d{2}:\d{2}:\d{2}\]\s*)?\[LOG\]\[([^\]]+)\]\s*(?:Zap\s+([^:]+):\s*)?([\s\S]*)$/i);
  if (m) {
    const type = String(m[2] || '').toLowerCase();
    const level = ['error', 'warning', 'warn', 'success', 'incoming', 'outgoing', 'ai', 'debug'].includes(type)
      ? (type === 'warning' ? 'warn' : type)
      : 'info';
    const source = m[3] ? `ZAP ${String(m[3]).trim()}` : 'SERVIDOR';
    return { ts: m[1], level, source, msg: String(m[4] || '').trim() };
  }

  const rest = raw.replace(/^\d{4}-\d{2}-\d{2}T\S+\s+/, '');
  if (!rest) return null;
  const withoutTime = rest.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '');
  if (withoutTime.startsWith('[LOG]')) return null;
  const tagMatch = withoutTime.match(/^\[([^\]]+)\]\s*/);
  const source = tagMatch ? tagMatch[1] : 'SERVIDOR';
  const msg = tagMatch ? withoutTime.slice(tagMatch[0].length) : withoutTime;
  if (!msg.trim()) return null;
  return {
    ts: (raw.match(/^(\d{4}-\d{2}-\d{2}T\S+)/) || [])[1] || new Date().toISOString(),
    level: source.toUpperCase() === 'CRITICAL' ? 'error' : classifyTerminalLevel(msg),
    source,
    msg: msg.trim()
  };
}

function captureConsoleToTerminal(line) {
  try {
    const parsed = parseConsoleLine(line);
    if (!parsed) return;
    if (parsed.level !== 'error' && TERMINAL_NOISE.some((re) => re.test(parsed.msg))) return;
    appendServerTerminalEntry(parsed);
  } catch (_) { /* nunca deixa o log derrubar o app */ }
}

console.log = (...a) => {
  const line = `${new Date().toISOString()} ${formatLogArgs(a)}`;
  pushLogLine(line);
  captureConsoleToTerminal(line);
  _log(...a);
};
console.error = (...a) => {
  const line = `${new Date().toISOString()} ${formatLogArgs(a)}`;
  pushLogLine(line);
  captureConsoleToTerminal(line);
  _err(...a);
};
console.warn = (...a) => {
  const line = `${new Date().toISOString()} ${formatLogArgs(a)}`;
  pushLogLine(line);
  captureConsoleToTerminal(line);
  _warn(...a);
};

function isHeadless() {
  const v = String(process.env.HEADLESS || '').toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

// Quando LINK_API_URL esta definido, o Setup vira cliente do backend:
// nao inicializa WhatsApp/IA nem jobs locais. A URL pode vir do ambiente ou
// de data/remote-server.json (salvo pela tela "Conectar ao servidor").
//
// Build instalado no PC do cliente: ja vem apontando para o servidor do
// produto. O usuario so digita a senha administrativa no primeiro uso.
// Em desenvolvimento (npm start) continua modo local, para nao misturar com
// os testes de WhatsApp no proprio PC.
const DEFAULT_REMOTE_SERVER = {
  url: 'https://linknozap.duckdns.org',
  apiPrefix: '/api/v1'
};

function loadRemoteConfig() {
  let cfg = null;
  try {
    cfg = loadJsonFile('remote-server.json', null);
  } catch (_) { cfg = null; }
  if (cfg && typeof cfg === 'object') {
    // Desligado de proposito pelo usuario: respeita o modo local.
    if (cfg.enabled === false) return null;
    if (cfg.url) {
      return {
        url: String(cfg.url).replace(/\/+$/, ''),
        apiPrefix: String(cfg.apiPrefix || '/api/v1'),
        savedAt: cfg.savedAt || null
      };
    }
  }
  if (app && app.isPackaged) {
    return {
      url: DEFAULT_REMOTE_SERVER.url,
      apiPrefix: DEFAULT_REMOTE_SERVER.apiPrefix,
      savedAt: null,
      builtin: true
    };
  }
  return null;
}

// O processo do backend (VPS) NUNCA pode virar cliente de si mesmo: se um
// remote-server.json for copiado junto com os dados, ele seria ignorado.
function isServerRole() {
  if (String(process.env.LINK_ROLE || '').toLowerCase() === 'server') return true;
  if (isHeadless()) return true;
  return false;
}

function isRemoteClientMode() {
  if (isServerRole()) return false;
  if (String(process.env.LINK_API_URL || '').trim()) return true;
  return !!loadRemoteConfig();
}

function getLogRing() {
  return logRing;
}

// ------------------------------------------------------------
// Helpers - paths (nucleo compartilhado)
// ------------------------------------------------------------
const corePaths = createPaths({ getApp: () => app });
const coreStore = createJsonStore({ paths: corePaths });
const coreEvents = createEventBus();
const zapLogStore = new ZapLogStore(getFilePath('zap-logs.jsonl'));

function getDataDir() {
  return corePaths.getDataDir();
}
function getFilePath(filename) {
  return corePaths.getFilePath(filename);
}
function ensureDataDir() {
  return corePaths.ensureDataDir();
}

// ------------------------------------------------------------
// Persistencia segura de configuracao
// ------------------------------------------------------------
// Um JSON de configuracao corrompido NAO pode virar "lista vazia" silenciosa:
// no servidor, uma lista vazia faz o reconciliador tratar todos os Zaps como
// removidos e apagar sessoes/treinamentos. Aqui a falha fica registrada e quem
// consome decide entre abortar a operacao ou usar o backup.
function configBackupPath(p) {
  return coreStore.configBackupPath(p);
}

// true apenas quando o arquivo esta corrompido E nao foi possivel recuperar.
function isConfigUnsafe(filename) {
  return coreStore.isConfigUnsafe(filename);
}

function configIssueSummary() {
  return coreStore.configIssueSummary();
}

// Escrita atomica com backup da versao anterior. Nunca grava algo que nao
// consiga ler de volta (JSON.parse no proprio conteudo serializado).
function saveJsonAtomic(p, data) {
  return coreStore.saveJsonAtomic(p, data);
}

// Move para a lixeira em vez de apagar. Nada e destruido por engano.
function moveToTrash(targetPath, reason) {
  return coreStore.moveToTrash(targetPath, reason);
}

// Limpa a lixeira depois de N dias (recuperacao continua possivel na janela).
function pruneTrash(maxAgeDays = 14) {
  return coreStore.pruneTrash(maxAgeDays);
}

function validateZapsPayload(data) {
  return coreStore.validateZapsPayload(data);
}

// ------------------------------------------------------------
// Configuracao do servidor 24h (painel remoto)
// ------------------------------------------------------------
// O Setup instalado nao fica ao lado da pasta `data` do projeto. Este arquivo
// guarda onde esta o clone do repositorio de dados do servidor, para que o app
// entre em modo painel e NUNCA conecte o WhatsApp neste PC.
const SERVER_REPO_CONFIG = 'server-repo.json';

function serverRepoConfigPath() {
  return getFilePath(SERVER_REPO_CONFIG);
}

function loadServerRepoConfig() {
  const cfg = loadJsonFile(SERVER_REPO_CONFIG, null);
  return cfg && typeof cfg === 'object' ? cfg : null;
}

function saveServerRepoConfig(cfg) {
  ensureDataDir();
  const p = serverRepoConfigPath();
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, p);
  return cfg;
}

function encryptServerToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return '';
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(raw).toString('base64');
    }
  } catch (_) {}
  return 'plain:' + Buffer.from(raw, 'utf8').toString('base64');
}

function decryptServerToken(value) {
  const s = String(value || '');
  try {
    if (s.startsWith('enc:')) {
      return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
    }
    if (s.startsWith('plain:')) {
      return Buffer.from(s.slice(6), 'base64').toString('utf8');
    }
  } catch (_) {}
  return '';
}

// ------------------------------------------------------------
// Criptografar / descriptografar chaves de API de provedor
// Usa safeStorage (Electron): 'enc:' -> safeStorage.encryptString
// Fallback para 'plain:' + base64 se safeStorage indisponivel.
// ------------------------------------------------------------
function encryptProviderKey(raw) {
  const v = String(raw || '');
  if (!v) return '';
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(v).toString('base64');
    }
  } catch (_) {}
  return 'plain:' + Buffer.from(v, 'utf8').toString('base64');
}
function decryptProviderKey(value) {
  const s = String(value || '');
  try {
    if (s.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
    if (s.startsWith('plain:')) return Buffer.from(s.slice(6), 'base64').toString('utf8');
    // Sem prefixo reconhecido: ja estava em texto puro (arquivo legado / teste),
    // retorna inalterado.
    return s;
  } catch (_) {}
  return '';
}
// Descriptografa todas as chaves de um providers.json (puro/encriptado no disco).
function decryptAllProvidersKeys(list) {
  for (const p of list || []) {
    if (typeof p !== 'object' || !p) continue;
    if (typeof p.apiKey === 'string' && p.apiKey) {
      const d = decryptProviderKey(p.apiKey);
      if (d) p.apiKey = d;
    }
    if (Array.isArray(p.apiKeys) && p.apiKeys.length) {
      p.apiKeys = p.apiKeys.map(k => { try { return decryptProviderKey(String(k)); } catch (_) { return k; } });
    }
  }
  return list;
}
//criptografar todas as chaves de um providers.json antes de salvar.
function encryptAllProvidersKeys(list) {
  for (const p of list || []) {
    if (typeof p !== 'object' || !p) continue;
    if (typeof p.apiKey === 'string' && p.apiKey && !p.apiKey.startsWith('enc:') && !p.apiKey.startsWith('plain:')) {
      p.apiKey = encryptProviderKey(p.apiKey);
    }
    if (Array.isArray(p.apiKeys) && p.apiKeys.length) {
      p.apiKeys = p.apiKeys.map(k => {
        try { return encryptProviderKey(String(k)); } catch (_) { return k; }
      });
    }
  }
  return list;
}

function looksLikeGitRepo(dir) {
  try {
    return !!dir && fs.existsSync(path.join(dir, '.git'));
  } catch (_) {
    return false;
  }
}

// Procura o clone do repositorio de dados. Ordem: env (testes/dev), pasta
// escolhida no painel, clone padrao dentro dos dados do app, pasta data/ do
// projeto (quando roda pelo codigo-fonte).
function resolveServerRepoDir() {
  const localDir = path.resolve(getDataDir());
  const candidates = [];
  try {
    if (process.env.LINK_DATA_REPO_DIR) candidates.push(process.env.LINK_DATA_REPO_DIR);
  } catch (_) {}
  const cfg = loadServerRepoConfig();
  if (cfg && cfg.enabled !== false) {
    if (cfg.dir) candidates.push(cfg.dir);
    candidates.push(path.join(localDir, 'server-repo'));
  }
  for (const candidate of candidates) {
    try {
      const abs = path.resolve(String(candidate));
      if (abs === localDir) continue;
      if (looksLikeGitRepo(abs)) return abs;
    } catch (_) {}
  }
  return null;
}

function serverModeRequestedByConfig() {
  try {
    const cfg = loadServerRepoConfig();
    if (!cfg) return false;
    return cfg.enabled !== false;
  } catch (_) {
    return false;
  }
}

function serverRepoUrlWithToken(url, token) {
  const raw = String(url || '').trim();
  const tok = String(token || '').trim();
  if (!raw || !tok) return raw;
  try {
    const u = new URL(raw);
    u.username = 'x-access-token';
    u.password = tok;
    return u.toString();
  } catch (_) {
    return raw;
  }
}

function loadJsonFile(filename, fallback) {
  return coreStore.loadJsonFile(filename, fallback);
}
function loadZapsData() { return loadJsonFile('zaps.json', []); }

function preserveBillingPlans(data) {
  if (!Array.isArray(data)) return data;
  const before = loadZapsData();
  const beforeById = new Map((Array.isArray(before) ? before : []).map((zap) => [String(zap.id), zap]));
  return data.map((zap) => {
    const previous = beforeById.get(String(zap.id));
    if (previous && previous.billingPlan) return { ...zap, billingPlan: previous.billingPlan };
    const { billingPlan, ...safeZap } = zap;
    const now = new Date();
    return {
      ...safeZap,
      billingPlan: billingCore.normalizeBillingConfig({
        enabled: true,
        ...billingCore.billingDefaultsForZap(safeZap, now)
      }, {}, now)
    };
  });
}
// ------------------------------------------------------------
// Plano de pagamento por Zap, com carencia e prorrogacao por fatura.
// ------------------------------------------------------------
function getBillingForZap(id) {
  const list = loadZapsData();
  const zap = list.find((z) => String(z.id) === String(id));
  return billingCore.getBillingForZap(zap);
}

function describeBillingForZap(id) {
  const list = loadZapsData();
  const zap = list.find((z) => String(z.id) === String(id));
  if (!zap) return null;
  return billingCore.describeBilling(zap, new Date(), getBillingStore().snapshot());
}

// Checa se o zap pode operar agora, incluindo o livro de pagamentos real.
function checkBillingActive(zapId) {
  const id = String(zapId || '');
  const cached = billingAccessCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const list = loadZapsData();
  const zap = list.find((z) => String(z.id) === id);
  let value;
  if (!zap || zap.enabled === false) {
    value = { active: false, reason: zap ? 'zap_disabled' : 'zap_not_found', status: 'disabled', todayKey: billingCore.monthKeyOf(new Date()), currentDue: null, dueDate: null, graceEndsAt: null, oldestUnpaidPeriod: null, arrearsCount: 0 };
  } else {
    const plan = billingCore.getBillingForZap(zap);
    const ledger = plan && plan.enabled ? getBillingStore().accessSnapshot() : {};
    value = billingCore.checkBillingActive(zap, new Date(), ledger);
  }
  billingAccessCache.set(id, { value, expiresAt: Date.now() + 1000 });
  return value;
}

function loadProvidersData() {
  let list = loadJsonFile('providers.json', []);
  list = decryptAllProvidersKeys(list); // descriptografa chaves do disco
  // Chaves podem vir do ambiente (secrets do GitHub Actions / env local):
  // se o secret estiver configurado, ele SEMPRE prevalece sobre chaves antigas ou invalidas do arquivo
  try {
    const envSpecs = [
      { id: 'openrouter-preconfig', name: 'OpenRouter', env: process.env.OPENROUTER_API_KEY },
      { id: 'googleai-preconfig', name: 'Google AI Studio', env: process.env.GOOGLE_AI_KEY }
    ];
    for (const spec of envSpecs) {
      const key = spec.env && String(spec.env).trim();
      if (!key) continue;
      for (const p of list) {
        if (!p || (p.id !== spec.id && String(p.name || '') !== spec.name)) continue;
        // Secret do ambiente e a fonte da verdade: substitui apiKey legado
        // E apiKeys[] (prioridade do resolveKey) para valer em todos os caminhos
        p.apiKey = key;
        p.apiKeys = [key];
        p.apiKeyNames = ['Chave do ambiente'];
      }
    }
    // Garante que o provedor Google AI Studio possua os modelos oficiais válidos da API
    for (const p of list) {
      if (p && (p.id === 'googleai-preconfig' || String(p.name || '').includes('Google'))) {
        // Oficiais validos para contas NOVAS do AI Studio (2.5/2.0/1.5
        // retornam 404 "no longer available to new users")
        const officialModels = [
          { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', free: true },
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', free: true },
          { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', free: true },
          { id: 'gemini-2.0-flash-lite', name: 'Gemini 2.0 Flash Lite', free: true },
          { id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', free: true },
          { id: 'gemini-1.5-flash', name: 'Gemini 1.5 Flash', free: true }
        ];
        if (!Array.isArray(p.models) || p.models.length === 0) {
          p.models = officialModels;
        } else {
          // Adiciona os oficiais se faltarem
          for (const off of officialModels) {
            if (!p.models.some(m => m && m.id === off.id)) {
              p.models.push(off);
            }
          }
        }
      }
    }
  } catch (_) {}
  return list;
}
function loadTrainingsData() {
  return loadJsonFile('trainings.json', {});
}
function resolveDataPath(rel) {
  return corePaths.resolveDataPath(rel);
}

// ------------------------------------------------------------
// Memoria: conversas finalizadas toda 00:00
// ------------------------------------------------------------
function initConversationStore() {
  if (!conversationStore) {
    conversationStore = new ConversationStore(getFilePath('conversations.json'));
  }
  if (aiResponder && typeof aiResponder.setHistoryStore === 'function') {
    aiResponder.setHistoryStore(conversationStore);
  }
  try { conversationStore.rollOver(Date.now()); } catch (e) {
    console.error('[CONV] rollOver inicial falhou:', e.message);
  }
  scheduleMidnightRollover();
  return conversationStore;
}

let rolloverTimer = null;

function scheduleMidnightRollover() {
  if (rolloverTimer) return;
  rolloverTimer = setInterval(() => {
    try {
      const changed = conversationStore ? conversationStore.rollOver(Date.now()) : false;
      if (changed) console.log('[CONV] virada de dia as 00:00 - conversas finalizadas');
    } catch (e) {
      console.error('[CONV] rollOver das 00:00 falhou:', e.message);
    }
  }, 60 * 1000);
  if (rolloverTimer && typeof rolloverTimer.unref === 'function') rolloverTimer.unref();
}

function memoryFileText(contactName, zapId, chatId, body) {
  const head = [
    'MEMORIA DE CONVERSAS',
    `Cliente: ${contactName || chatId}`,
    `Zap: ${zapId}    Contato: ${chatId}`,
    `Gerado em: ${new Date().toISOString()}`,
    `Periodo: ultimos ${MEMORY_DAYS} dias`,
    '------------------------------------------------------------'
  ].join('\n');
  return `${head}\n${body}\n`;
}

// ------------------------------------------------------------
// Logging -> renderer log modal
// ------------------------------------------------------------
function recordZapLog(input) {
  try {
    const event = zapLogStore.append(input);
    if (!event) return null;
    coreEvents.emit('zap-log', event);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('zap-log', event);
    }
    return event;
  } catch (_) {
    return null;
  }
}

function sendLog(zapId, type, msg, details) {
  const meta = details && typeof details === 'object' ? details : {};
  console.log(`[LOG][${type}] Zap ${zapId}: ${msg}`);
  if (type === 'error' && zapId != null) {
    zapErrors.set(String(zapId), Date.now());
  }
  recordZapLog({ ...meta, zapId, type, msg, ts: Number(meta.ts) || Date.now() });
}

// ------------------------------------------------------------
// Servicos do nucleo (compartilhados com o backend)
// ------------------------------------------------------------
const typingService = createTypingService({
  getWhatsapp: () => whatsappManager,
  emit: (event, payload) => {
    coreEvents.emit(event, payload);
    if (event === 'typing' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('whatsapp-typing', payload);
    }
  },
  log: (zapId, type, msg) => sendLog(zapId, type, msg)
});

let messagePipeline = null;

function getMessagePipeline() {
  if (!messagePipeline) {
    messagePipeline = createMessagePipeline({
      paths: corePaths,
      getWhatsapp: () => whatsappManager,
      getAiResponder: () => aiResponder,
      getConversationStore: () => conversationStore,
      loadZaps: loadZapsData,
      loadProviders: loadProvidersData,
      loadTrainings: loadTrainingsData,
      checkBillingActive: (zap) => checkBillingActive(zap.id),
      isServerPaused,
      isServerMode: () => serverMode,
      log: sendLog,
      typing: typingService,
      resolveProviderKey,
      runAudioTask: runAudioTaskForMessage
    });
  }
  return messagePipeline;
}

// ------------------------------------------------------------
// Audio: fila persistente + retry + DLQ
// ------------------------------------------------------------
// O download do audio NAO acontece mais no meio do evento do WhatsApp: ele
// vira uma tarefa persistida (audio-tasks.json) processada por um pipeline
// com retry/backoff, validacao real dos bytes e transcricao. A resposta ao
// cliente continua sendo a mesma IA das mensagens de texto.
let audioSystem = null;
let billingStore = null;
const billingAccessCache = new Map();

function invalidateBillingAccess(zapId) {
  if (zapId != null) billingAccessCache.delete(String(zapId));
}

function getBillingStore() {
  if (!billingStore) {
    billingStore = new BillingStore({ filePath: getFilePath('billing-ledger.json'), logger: console });
  }
  return billingStore;
}

// Servico de transcricao local (whisper.cpp). Criado uma vez por processo e
// compartilhado por todos os zaps: um modelo, uma fila, isolamento por zapId.
let sttSystem = null;

function sttLog(level, msg, meta) {
  const m = meta || {};
  const type = level === 'error' ? 'error' : level === 'warning' ? 'warning' : level === 'success' ? 'success' : 'info';
  const parts = [];
  if (m.engine) parts.push(m.engine);
  if (m.model) parts.push(`modelo=${m.model}`);
  if (m.cached) parts.push('cache');
  if (m.durationSec) parts.push(`${Number(m.durationSec).toFixed(1)}s`);
  if (m.queueWaitMs) parts.push(`fila=${m.queueWaitMs}ms`);
  if (m.sttMs) parts.push(`stt=${m.sttMs}ms`);
  if (m.chars) parts.push(`${m.chars} caracteres`);
  if (m.error) parts.push(`erro=${sanitizeAudioLogText(m.error).slice(0, 200)}`);
  try { sendLog(m.zapId || '', type, `[STT] ${msg}${parts.length ? ' - ' + parts.join(' | ') : ''}`.slice(0, 600)); } catch (_) {}
}

function getSttSystem() {
  if (sttSystem) return sttSystem;
  try {
    sttSystem = createSttSystem({
      dataDir: corePaths.getDataDir(),
      logger: sttLog,
      fallback: async ({ buffer, mimetype, zapId }) => {
        // Fallback OPCIONAL (LINK_STT_FALLBACK_API=1). Sem essa flag o manager
        // nem chama este trecho; a API externa fica totalmente desligada.
        const zaps = loadZapsData() || [];
        const zap = zaps.find((z) => String(z.id) === String(zapId)) || { id: zapId };
        return await transcribeAudio(
          { data: buffer.toString('base64'), mimetype, size: buffer.length },
          loadProvidersData() || [],
          zapId,
          zap.apiKeySelections
        );
      }
    });
    // Verificacao inicial fora do caminho critico: se o servico ainda nao
    // subiu, a fila espera (defer) em vez de derrubar a conversa.
    if (sttSystem.config.enabled && sttSystem.config.engine !== 'api') {
      const timer = setTimeout(() => {
        sttSystem.manager.selfCheck().catch(() => {});
      }, 5000);
      if (typeof timer.unref === 'function') timer.unref();
    }
  } catch (e) {
    console.error('[STT] falha ao iniciar o motor local:', e && e.message ? e.message : e);
    sttSystem = null;
  }
  return sttSystem;
}

function localSttRequested() {
  const engine = String(process.env.LINK_STT_ENGINE || 'local').trim().toLowerCase();
  const enabledRaw = String(process.env.LINK_STT_ENABLED == null ? '1' : process.env.LINK_STT_ENABLED).trim().toLowerCase();
  const enabled = !['0', 'false', 'no', 'nao', 'off'].includes(enabledRaw);
  return enabled && engine !== 'api';
}

function getLocalSttForZap(zapId) {
  if (!localSttRequested()) return null;
  const stt = getSttSystem();
  if (!stt) {
    const err = new Error('motor local de transcricao nao inicializado');
    err.kind = 'infra';
    err.defer = true;
    err.code = 'STT_INIT';
    throw err;
  }
  return stt.manager.enabledFor(zapId) ? stt : null;
}

// Remove URLs assinadas/credenciais de textos de log antes de exibir.
function sanitizeAudioLogText(value) {
  return String(value == null ? '' : value).replace(/https?:\/\/[^\s|]+/gi, (url) => {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname.slice(0, 24)}...`;
    } catch (_) {
      return '[url]';
    }
  });
}

function audioLogLine(msg, meta) {
  const m = meta || {};
  const parts = [];
  if (m.method) parts.push(`metodo=${m.method}`);
  if (m.attempt) parts.push(`tentativa=${m.attempt}${m.maxAttempts ? '/' + m.maxAttempts : ''}`);
  if (m.bytes) parts.push(`${m.bytes} bytes`);
  if (m.mime) parts.push(`mime=${m.mime}`);
  if (m.durationSec) parts.push(`duracao=${Number(m.durationSec).toFixed(1)}s`);
  if (m.durationMs != null) parts.push(`tempo=${m.durationMs}ms`);
  if (m.chars || m.textChars) parts.push(`${m.chars || m.textChars} caracteres`);
  if (m.kind && !/^(info|success)$/.test(String(m.level || ''))) parts.push(`tipo=${m.kind}`);
  if (m.stage) parts.push(`etapa=${m.stage}`);
  if (m.error) parts.push(`erro=${sanitizeAudioLogText(m.error).slice(0, 240)}`);
  return `[AUDIO] ${msg}${parts.length ? ' - ' + parts.join(' | ') : ''}`.slice(0, 600);
}

function getAudioSystem() {
  if (audioSystem) return audioSystem;

  const store = new AudioTaskStore({
    filePath: path.join(corePaths.getDataDir(), 'audio-tasks.json'),
    logger: console
  });
  const scheduler = new AudioScheduler({
    maxConcurrent: Number(process.env.LINK_AUDIO_CONCURRENCY) || 3,
    maxPerKey: Number(process.env.LINK_AUDIO_PER_ZAP) || 1,
    maxPending: Number(process.env.LINK_AUDIO_MAX_PENDING) || 200
  });
  const preparer = createAudioPreparer({
    logger: (type, msg) => {
      try { sendLog('', type, `[AUDIO] ${msg}`); } catch (_) {}
    }
  });
  const pipeline = new AudioPipeline({
    store,
    scheduler,
    logger: (type, msg, meta) => {
      const m = meta || {};
      try { sendLog(m.zapId || '', type, audioLogLine(msg, m)); } catch (_) {}
    },
    config: {
      // O motor local pode levar mais que os 120 s antigos em audio longo. O
      // timeout real da transcricao local e aplicado pelo proprio manager
      // (base + fator x duracao, teto de 300 s); aqui fica apenas a rede de
      // seguranca do pipeline, sempre acima dele.
      transcribeTimeoutMs: Number(process.env.LINK_AUDIO_TRANSCRIBE_TIMEOUT_MS) ||
        (String(process.env.LINK_STT_ENGINE || 'local').toLowerCase() === 'api' ? 180000 : 330000),
      maxTranscribeDefers: Number(process.env.LINK_STT_MAX_DEFERS) || 10
    }
  });

  // Tarefas em execucao neste processo. A recuperacao periodica ignora estas
  // chaves para nunca baixar/transcrever o mesmo audio duas vezes.
  const inflight = new Set();
  // Momento em que esta execucao carregou a fila. Tarefa QUEUED criada depois
  // disso pertence ao fluxo ao vivo (pode estar na fila do chat) e nao deve ser
  // retomada pela recuperacao.
  const bootAt = Date.now();

  async function runTask(messageData) {
    const taskKey = messageData && messageData.audioTaskKey;
    if (!taskKey) return { ok: false, deadLetter: true, kind: 'permanent', error: 'tarefa de audio ausente' };
    const task = store.get(taskKey);
    if (!task) return { ok: false, deadLetter: true, kind: 'permanent', error: 'tarefa de audio nao encontrada' };
    // Ja esta rodando neste processo (ex.: recuperacao e fluxo ao vivo se
    // cruzaram): nao duplica download nem resposta.
    if (inflight.has(taskKey)) {
      return { ok: false, retryLater: true, kind: 'duplicate', error: 'tarefa ja em execucao' };
    }
    // Concluida, na IA ou na DLQ: nada a fazer. Responder de novo seria pior.
    if (task.state === 'COMPLETED' || task.state === 'AI_PROCESSING' || task.state === 'DEAD_LETTER') {
      return { ok: false, retryLater: true, kind: 'duplicate', error: `tarefa em estado ${task.state}` };
    }
    // Audio ja transcrito antes de um reinicio: reaproveita o texto e segue
    // direto para a IA, sem baixar/transcrever outra vez.
    if (task.state === 'TRANSCRIBED' && String(task.text || '').trim().length >= 2) {
      inflight.add(taskKey);
      messageData.audioRunOwned = true;
      pipeline.mark(taskKey, 'AI_PROCESSING');
      return {
        ok: true,
        text: task.text,
        method: 'resume',
        size: task.bytes,
        mimetype: task.mime
      };
    }
    const zapId = String(task.zapId);
    inflight.add(taskKey);
    try {
      const result = await pipeline.run(taskKey, {
        download: async (t) => {
          const manager = whatsappManager;
          if (!manager || typeof manager.resolveAudioMessage !== 'function') {
            throw new Error('gerenciador do WhatsApp indisponivel');
          }
          const msg = await manager.resolveAudioMessage(t);
          const info = await manager._downloadAudio(zapId, msg, t.mimetype, {
            silent: true,
            throwOnError: true
          });
          if (!info || !info.data) throw new Error('download de audio retornou vazio');
          return {
            buffer: Buffer.from(info.data, 'base64'),
            mimetype: info.mimetype || t.mimetype,
            method: info.method || 'cdn+decrypt'
          };
        },
        prepare: (audio, t) => preparer.prepare(audio, t),
        transcribe: async (audio, t) => {
          const stt = getLocalSttForZap(zapId);
          if (stt) {
            const res = await stt.manager.transcribe({
              buffer: audio.buffer || Buffer.from(String(audio.data || ''), 'base64'),
              mimetype: audio.mimetype,
              size: audio.size,
              zapId,
              msgId: t.msgId,
              msgKey: t.msgKey,
              durationSec: audio.durationSec || 0
            });
            return {
              text: res.text,
              engine: res.engine,
              model: res.model,
              cached: res.cached,
              sttMs: res.sttMs,
              queueWaitMs: res.queueWaitMs,
              sha256: res.sha256
            };
          }
          // Caminho antigo (API externa): usado quando o motor local esta
          // desligado, em modo api, ou fora do canary de zaps.
          const zaps = loadZapsData() || [];
          const zap = zaps.find((z) => String(z.id) === zapId) || { id: zapId };
          return await transcribeAudio(
            { data: audio.data, mimetype: audio.mimetype, size: audio.size },
            loadProvidersData() || [],
            zapId,
            zap.apiKeySelections
          );
        }
      });
      if (result && result.ok) {
        // A partir daqui a IA assume. A chave continua em `inflight` ate o
        // finalizeAudioTask; se o processo cair nesta etapa, a tarefa NAO e
        // retomada (evita resposta duplicada) e vai para a DLQ.
        messageData.audioRunOwned = true;
        pipeline.mark(taskKey, 'AI_PROCESSING');
        return result;
      }
      inflight.delete(taskKey);
      return result;
    } catch (e) {
      inflight.delete(taskKey);
      throw e;
    }
  }

  audioSystem = { store, scheduler, pipeline, preparer, inflight, bootAt, runTask };
  // Inicializa o motor local uma vez (se ainda nao foi). Falha aqui nao
  // impede o download/IA: apenas mantem o caminho antigo disponivel.
  try { getSttSystem(); } catch (_) {}
  return audioSystem;
}

async function runAudioTaskForMessage(messageData) {
  try {
    return await getAudioSystem().runTask(messageData);
  } catch (e) {
    console.error('[AUDIO] falha inesperada na tarefa:', e && e.message ? e.message : e);
    return { ok: false, retryLater: true, kind: 'infra', error: e && e.message ? e.message : String(e) };
  }
}

// Retoma audios que ficaram pendentes antes de um reinicio. `force` roda no
// boot; o ciclo periodico so mexe em tarefas paradas ha mais de 2 minutos.
async function recoverAudioTasks(force) {
  const sys = getAudioSystem();
  const manager = whatsappManager;
  let stale = [];
  try {
    stale = sys.store.markStale(2 * 60 * 1000, sys.inflight);
    if (stale.length) {
      sendLog('', 'info', `[AUDIO] ${stale.length} tarefa(s) travada(s) reclassificada(s) apos reinicio.`);
    }
    sys.store.prune();
  } catch (e) {
    console.error('[AUDIO] falha ao reclassificar tarefas:', e.message);
  }

  let pending = [];
  try {
    pending = sys.pipeline.recoverable(24 * 60 * 60 * 1000);
  } catch (e) {
    console.error('[AUDIO] falha ao listar tarefas recuperaveis:', e.message);
    return;
  }
  const staleKeys = new Set(stale.map((task) => task.key));
  const now = Date.now();
  let started = 0;
  for (const task of pending) {
    if (sys.inflight.has(task.key)) continue;
    // Criada nesta execucao e ainda na fila do chat: o fluxo ao vivo responde.
    if (task.createdAt >= sys.bootAt && (task.state === 'QUEUED' || task.state === 'RECEIVED')) continue;
    // markStale acabou de atualizar updatedAt; nao adiar de novo a mesma tarefa.
    if (!force && !staleKeys.has(task.key) && now - (task.updatedAt || 0) < 90 * 1000) continue;
    const clientData = manager && manager.clients ? manager.clients.get(String(task.zapId)) : null;
    if (!clientData || clientData.status !== 'ready') continue; // proximo ciclo tenta
    if (!task.chatId) continue;
    const messageData = {
      zapId: task.zapId,
      id: task.msgId,
      body: '[AUDIO]',
      from: task.chatId,
      to: task.chatId,
      timestamp: task.ts,
      fromMe: false,
      selfChat: false,
      hasMedia: true,
      type: task.type || 'ptt',
      mimetype: task.mimetype || '',
      contact: {
        id: task.contactId,
        name: task.contactName || task.chatId,
        number: task.contactNumber
      },
      chat: { id: task.chatId, name: task.chatName, isGroup: false },
      audio: null,
      audioFailed: false,
      audioPending: true,
      audioTaskKey: task.key,
      audioTask: task,
      audioWasAudio: true,
      recovered: true
    };
    try {
      await handleIncomingMessage(messageData);
      started++;
    } catch (e) {
      console.error('[AUDIO] falha ao retomar tarefa:', e.message);
    }
  }
  if (started) sendLog('', 'info', `[AUDIO] ${started} audio(s) retomado(s) apos reinicio.`);
}

// ------------------------------------------------------------
// Provider helpers
// ------------------------------------------------------------
function resolveProviderKey(provider) {
  if (!provider) return null;
  // providers.json may have apiKey (single) or apiKeys (array) — pick first valid
  if (provider.apiKey) return { ...provider, apiKey: provider.apiKey };
  if (Array.isArray(provider.apiKeys) && provider.apiKeys.length) {
    const k = provider.apiKeys.find(k => k && k.trim());
    if (k) return { ...provider, apiKey: k };
  }
  if (Array.isArray(provider.keys) && provider.keys.length) {
    const k = provider.keys.find(k => k && k.trim());
    if (k) return { ...provider, apiKey: k };
  }
  return provider;
}

async function sendErrorToWhatsApp(zapId, chatId, msg) {
  try {
    const clientData = whatsappManager && whatsappManager.clients.get(String(zapId));
    const chat = clientData && clientData.chats ? clientData.chats.get(chatId) : null;
    if (chat && chat.sendStateTyping) {
      try { await chat.clearState(); } catch (_) {}
    }
  } catch (_) {}
  try {
    await whatsappManager.sendMessage(String(zapId), chatId, msg, { source: 'ai' });
  } catch (e) {
    sendLog(zapId, 'error', `Não foi possível enviar mensagem de erro: ${e.message}`);
  }
}

async function sendTypingIndicator(zapId, chatId, silent = false) {
  return typingService.send(zapId, chatId, silent);
}

async function clearTypingIndicator(zapId, chatId) {
  return typingService.clear(zapId, chatId);
}

// Espera o tempo que uma pessoa levaria digitando essa mensagem
// (2,5 caracteres por segundo = 2s a cada 5 digitos, minimo 5s visivel).
// Renova o indicador a cada 20s porque o WhatsApp expira "digitando" em ~25s.
async function waitRealisticTyping(zapId, chatId, typingStart, text) {
  return typingService.waitRealistic(zapId, chatId, typingStart, text);
}

// ------------------------------------------------------------
// Audio transcription helper
// ------------------------------------------------------------
async function transcribeAudio(audio, providersData, zapId, apiKeySelections) {
  // audio: { data: base64, mimetype, size }
  // Try aiResponder.transcribeAudio if exists, else fallback to asking to repeat
  if (aiResponder && typeof aiResponder.transcribeAudio === 'function') {
    const log = (type, msg) => sendLog(zapId, type, msg);
    return await aiResponder.transcribeAudio(audio, providersData, zapId, apiKeySelections, log);
  }
  // Fallback: try OpenAI whisper via any provider that has key
  const anyProvider = (providersData || []).find(p => p.apiKey || (Array.isArray(p.apiKeys) && p.apiKeys[0]));
  if (!anyProvider) throw new Error('Nenhum provedor com chave para transcrever audio');
  throw new Error('Transcrição de áudio não configurada');
}

// ------------------------------------------------------------
// Fila por conversa: mensagens do MESMO chat sao processadas na ordem em
// que chegaram. Sem isso, com o tempo aleatorio de resposta (15/25/35s),
// a IA poderia responder a segunda mensagem antes da primeira.
// ------------------------------------------------------------
async function handleIncomingMessage(messageData) {
  let result;
  try {
    result = await getMessagePipeline().handleIncomingMessage(messageData);
  } catch (e) {
    finalizeAudioTask(messageData, null, e);
    throw e;
  }
  finalizeAudioTask(messageData, result);
  return result;
}

// Fecha o ciclo da tarefa de audio. A resposta ao cliente e o unico ponto que
// nao pode repetir: se o processo cair depois de enviar, a tarefa fica em
// AI_PROCESSING e vira DLQ no proximo boot (nao responde duas vezes).
function finalizeAudioTask(messageData, result, error) {
  if (!messageData || !messageData.audioTaskKey || !audioSystem) return;
  const key = messageData.audioTaskKey;
  try {
    const task = audioSystem.store.get(key);
    if (!task || task.state === 'DEAD_LETTER' || task.state === 'COMPLETED') return;
    if (error) {
      audioSystem.pipeline.failAI(key, error.message || String(error));
      return;
    }
    if (result && result.accepted === false && result.reason === 'audio_retry') {
      return; // tarefa continua em RETRYING para o proximo ciclo
    }
    if (result && result.ok === false && /^audio_/.test(String(result.reason || ''))) {
      audioSystem.pipeline.failAI(key, result.reason);
      return;
    }
    audioSystem.pipeline.complete(key, {
      responseReason: result && result.reason ? String(result.reason).slice(0, 200) : 'ok'
    });
  } catch (e) {
    console.error('[AUDIO] falha ao finalizar tarefa:', e && e.message ? e.message : e);
  } finally {
    if (messageData.audioRunOwned) {
      messageData.audioRunOwned = false;
      try { audioSystem.inflight.delete(key); } catch (_) {}
    }
  }
}

// ------------------------------------------------------------
// Core: handle incoming WhatsApp message -> IA -> reply
// Implementacao no nucleo compartilhado (src/core/messaging/pipeline.js).
// ------------------------------------------------------------
async function processMessage(messageData) {
  return getMessagePipeline().processMessage(messageData);
}

// ------------------------------------------------------------
// Window
// ------------------------------------------------------------
function createWindow() {
  const extraArgs = [];
  if (!app.isPackaged) {
    extraArgs.push('--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage');
  }
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1000,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#FFFFFF',
    icon: path.join(__dirname, 'src', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    },
    additionalArguments: extraArgs
  });
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error('FALHA:', errorCode, errorDescription);
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

// ------------------------------------------------------------
// Servidor HTTP de status/QR (headless / tunel SSH)
// ------------------------------------------------------------
function buildStatusState() {
  const zaps = loadZapsData().map((z) => {
    let st = { status: 'disconnected' };
    try {
      if (whatsappManager && whatsappManager.getStatus) st = whatsappManager.getStatus(String(z.id)) || st;
    } catch (_) {}
    return {
      id: String(z.id),
      name: z.name || '',
      phone: String(z.phone || '').replace(/\D/g, ''),
      enabled: z.enabled !== false,
      autoReply: !!z.autoReply,
      status: st.status || 'disconnected',
      pairingCode: st.pairingCode || null,
      method: st.method || null
    };
  });
  return {
    ok: true,
    headless: isHeadless(),
    uptime: Math.floor(process.uptime()),
    platform: process.platform,
    dataDir: getDataDir(),
    zaps
  };
}

let statusServer = null;

function startStatusServer() {
  if (statusServer) return statusServer;
  const headless = isHeadless();
  const portEnv = process.env.LINK_HTTP_PORT;
  if (!headless && !portEnv) return null;
  const port = Number(portEnv) || 8123;
  const host = process.env.LINK_HTTP_HOST || '127.0.0.1';
  const token = process.env.LINK_HTTP_TOKEN || '';
  try {
    const { createStatusServer } = require('./src/js/status-server');
    statusServer = createStatusServer({
      host,
      port,
      token,
      getState: buildStatusState,
      getLogs: () => logRing,
      onConnect: (zapId, opts) => {
        const zap = loadZapsData().find((z) => String(z.id) === String(zapId));
        if (!zap) return { status: 404, ok: false, error: 'zap nao configurado (nao consta no zaps.json)' };
        if (!whatsappManager) return { status: 503, ok: false, error: 'gerenciador do WhatsApp indisponivel' };
        const phone = String((opts && opts.phone) || zap.phone || '').replace(/\D/g, '');
        if (!phone) return { status: 400, ok: false, error: 'informe o número do celular (campo "phone")' };
        Promise.resolve(whatsappManager.connectZap(String(zapId), phone, 'pairing'))
          .catch((e) => console.error(`[HTTP] connectZap(${zapId}) falhou: ${e.message}`));
        return { status: 202, ok: true, message: 'codigo de pareamento solicitado - acompanhe o status da pagina' };
      },
      onDisconnect: async (zapId) => {
        if (!whatsappManager) return { status: 503, ok: false, error: 'gerenciador do WhatsApp indisponivel' };
        await whatsappManager.disconnectZap(String(zapId));
        return { status: 200, ok: true };
      }
    });
    statusServer.on('error', (e) => {
      console.error(`[HTTP] Servidor de status em ${host}:${port} falhou: ${e.message}`);
      statusServer = null;
    });
    statusServer.listen(port, host, () => {
      const addr = statusServer.address();
      const shownPort = addr && addr.port ? addr.port : port;
      console.log(`[HTTP] Servidor de status em http://${host}:${shownPort}${token ? ' (com token)' : ''}`);
    });
  } catch (e) {
    console.error('[HTTP] Falha ao iniciar servidor de status:', e.message);
    statusServer = null;
  }
  return statusServer;
}

function getStatusServer() {
  return statusServer;
}

function persistBotStatus() {
  try {
    ensureDataDir();
    const filePath = getFilePath('bot-status.json');
    const zaps = loadZapsData();
    const states = whatsappManager && typeof whatsappManager.listConnectionStates === 'function'
      ? whatsappManager.listConnectionStates()
      : [];
    const statusData = {
      updatedAt: new Date().toISOString(),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      headless: isHeadless(),
      logLines: terminalLog.length,
      zaps: zaps.map(z => {
        const state = states.find(s => String(s.id) === String(z.id)) || {};
        return {
          id: z.id,
          name: z.name,
          phone: z.phone,
          enabled: z.enabled !== false,
          status: state.status || 'disconnected',
          qrPending: !!state.qrPending,
          pairingCode: state.pairingCode || null,
          lastErrorAt: zapErrors.get(String(z.id)) || null
        };
      })
    };
    fs.writeFileSync(filePath, JSON.stringify(statusData, null, 2));
  } catch (_) {}
}

function autoConnectSavedSessions(staggerMs = 2000) {
  if (!whatsappManager || typeof whatsappManager.connectZap !== 'function') return 0;
  let count = 0;
  loadZapsData().forEach((z, i) => {
    const zapId = String(z.id);
    if (z.enabled === false) return;
    const sessionDir = path.join(getDataDir(), 'sessions', zapId);
    if (!fs.existsSync(sessionDir)) return;
    count++;
    setTimeout(() => {
      console.log(`[AUTO] Reconectando zap ${zapId} (${z.name || ''}) com sessao salva...`);
      Promise.resolve(whatsappManager.connectZap(zapId, String(z.phone || ''), 'qrcode'))
        .then(() => {
          persistBotStatus();
          // Se for headless com LINK_AUTO_PAIR=1: detecta se a sessao salva expirou (caiu em waiting_qr)
          // para nao ficar como zumbi invisivel sem pareamento
          if (isHeadless() && String(process.env.LINK_AUTO_PAIR || '') === '1') {
            setTimeout(() => {
              const st = whatsappManager.getStatus(zapId);
              if (st && st.status === 'waiting_qr') {
                const phone = String(z.phone || '').replace(/\D/g, '');
                if (phone) {
                  console.log(`[AUTO-PAIR] Sessao salva do zap ${zapId} expirou (caiu em QR). Limpando sessao e gerando QR novo...`);
                  try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (_) {}
                  whatsappManager.connectZap(zapId, phone, 'pairing')
                    .catch((err) => console.error(`[AUTO-PAIR] Falha ao gerar QR do zap ${zapId}: ${err.message}`));
                }
              }
            }, 45000);
          }
        })
        .catch((e) => console.error(`[AUTO] Falha ao reconectar ${zapId}: ${e.message}`));
    }, i * staggerMs);
  });
  if (!count) console.log('[AUTO] Nenhuma sessao salva para reconectar.');
  else console.log(`[AUTO] ${count} zap(s) com sessao salva marcado(s) para reconexao automatica.`);
  return count;
}

// Conexao automatica no boot (GitHub Actions / servidor): com
// LINK_AUTO_PAIR=1, zaps SEM sessao salva e com telefone no zaps.json
// recebem connectZap(phone, pairing). O codigo e publicado no repo de dados
// (pairing-codes.json) e o painel o exibe.
function autoPairMissingSessions() {
  try {
    const flag = String(process.env.LINK_AUTO_PAIR || '').toLowerCase();
    if (flag !== '1' && flag !== 'true' && flag !== 'yes') return 0;
  } catch (_) { return 0; }
  if (!whatsappManager || typeof whatsappManager.connectZap !== 'function') return 0;
  let count = 0;
  loadZapsData().forEach((z, i) => {
    const zapId = String(z.id);
    const phone = String(z.phone || '').replace(/\D/g, '');
    if (!phone) return;
    const sessionDir = path.join(getDataDir(), 'sessions', zapId);
    if (fs.existsSync(sessionDir)) return;
    count++;
    setTimeout(() => {
      console.log(`[AUTO-PAIR] Zap ${zapId} sem sessao salva - gerando codigo de pareamento...`);
      Promise.resolve(whatsappManager.connectZap(zapId, phone, 'pairing'))
        .catch((e) => console.error(`[AUTO-PAIR] Falha ao gerar codigo do zap ${zapId}: ${e.message}`));
    }, 5000 + i * 3000);
  });
  if (count) console.log(`[AUTO-PAIR] ${count} zap(s) aguardando leitura do QR.`);
  else console.log('[AUTO-PAIR] Nenhum zap precisa de pareamento agora.');
  return count;
}

// ------------------------------------------------------------
// Pedidos de pareamento vindos do painel (connect-requests.json)
// ------------------------------------------------------------
// O painel grava { <zapId>: { phone, ts } } no repo de dados. O servidor
// headless le o arquivo, apaga a sessao antiga e gera um codigo novo.
const processedPairRequests = new Map();

async function processPairingRequests() {
  if (!whatsappManager) return;
  let reqs = null;
  try {
    const p = getFilePath('connect-requests.json');
    if (!fs.existsSync(p)) return;
    reqs = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) { return; }
  if (!reqs || typeof reqs !== 'object' || Array.isArray(reqs)) return;

  const now = Date.now();
  for (const [rawId, req] of Object.entries(reqs)) {
    if (!req || typeof req !== 'object') continue;
    const id = String(rawId);
    const phone = String(req.phone || '').replace(/\D/g, '');
    const ts = Number(req.ts || 0);
    if (!phone || !ts) continue;
    if (now - ts > 15 * 60 * 1000) continue; // pedido expirado
    if (processedPairRequests.get(id) === ts) continue; // ja tratado

    let st = { status: 'disconnected' };
    try { st = whatsappManager.getStatus(id) || st; } catch (_) {}
    // Se ja esta pronto e o pedido nao e recente, ignora (evita reparear
    // depois de um restart do container).
    if (st.status === 'ready' && now - ts > 2 * 60 * 1000) {
      processedPairRequests.set(id, ts);
      continue;
    }

    processedPairRequests.set(id, ts);
    console.log(`[PAIR-REQ] Pareamento solicitado pelo painel para o zap ${id} (${phone})`);
    try {
      try { await whatsappManager.disconnectZap(id, 'pareamento solicitado pelo painel'); } catch (_) {}
      try { fs.rmSync(path.join(getDataDir(), 'sessions', id), { recursive: true, force: true }); } catch (_) {}
      await whatsappManager.connectZap(id, phone, 'pairing');
    } catch (e) {
      console.error(`[PAIR-REQ] Falha ao parear ${id}: ${e.message}`);
    }
  }
}

function startPairingRequestWatcher(intervalMs = 10000) {
  if (!isHeadless() || !whatsappManager) return null;
  const timer = setInterval(() => {
    processPairingRequests().catch((e) => console.error('[PAIR-REQ] falhou:', e.message));
  }, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  // primeira leitura logo apos o boot
  setTimeout(() => {
    processPairingRequests().catch((e) => console.error('[PAIR-REQ] falhou:', e.message));
  }, 3000);
  return timer;
}

// ------------------------------------------------------------
// Watchdog de conexao (servidor headless)
// ------------------------------------------------------------
// Um zap pode cair por erro transitorio do Chromium/WhatsApp Web (por exemplo
// "Execution context was destroyed" durante o boot). Sem isso ele ficava
// "disconnected" para sempre, porque o reconciler so conecta zaps novos.
function startConnectionWatchdog(intervalMs = 60000) {
  if (!isHeadless() || !whatsappManager) return null;
  const attempts = new Map();
  const inFlight = new Set();
  const BUSY = ['ready', 'connecting', 'initializing', 'waiting_qr', 'waiting_pairing', 'pairing_accepted', 'authenticated'];
  // Timeout de pareamento: se o zap fica > 10 min em waiting_qr/pairing, forca reconexao
  const PAIRING_TIMEOUT_MS = 10 * 60 * 1000;
  const pairingStart = new Map();
  const autoPair = ['1', 'true', 'yes'].includes(String(process.env.LINK_AUTO_PAIR || '').toLowerCase());

  const timer = setInterval(async () => {
    try {
      if (isServerPaused()) return;
      for (const z of loadZapsData()) {
        if (!z || z.enabled === false) continue;
        const id = String(z.id);
        if (inFlight.has(id)) continue;
        try {
          if (!checkBillingActive(id).active) continue;
        } catch (_) {
          continue;
        }
        const st = (whatsappManager.getStatus(id) || { status: 'disconnected' });

        // O proprio WhatsApp Web renova o QR a cada ~20s (evento 'qr').
        // Nao desconecte aqui: reconectar no meio da naveacao derrubava o
        // contexto do Chromium e impedia o QR de ser publicado.
        if (BUSY.includes(st.status)) {
          // Timeout de pareamento: se fica mais de 10 min aguardando, recomeca
          // o pareamento por codigo (a sessao antiga provavelmente expirou).
          const pairingId = `pairing:${id}`;
          if ((st.status === 'waiting_qr' || st.status === 'waiting_pairing') && pairingStart.has(pairingId)) {
            if (Date.now() - pairingStart.get(pairingId) > PAIRING_TIMEOUT_MS) {
              console.warn(`[WATCHDOG] Zap ${id} aguardando pareamento por mais de 10 min - gerando codigo novo`);
              inFlight.add(id);
              try {
                const phone = String(z.phone || '').replace(/\D/g, '');
                if (phone) {
                  try { fs.rmSync(path.join(getDataDir(), 'sessions', id), { recursive: true, force: true }); } catch (_) {}
                  await whatsappManager.connectZap(id, phone, 'pairing');
                }
              } catch (e) { /* perdeu: retry mais tarde */ }
              finally {
                inFlight.delete(id);
                pairingStart.delete(pairingId);
              }
              continue;
            }
          } else if (!pairingStart.has(pairingId)) {
            pairingStart.set(pairingId, Date.now());
          }
          // Conectou: zera o backoff para uma proxima queda ser tratada rapido.
          if (st.status === 'ready') attempts.delete(id);
          continue;
        }
        const sessionDir = path.join(getDataDir(), 'sessions', id);
        const hasSession = fs.existsSync(sessionDir);
        const phone = String(z.phone || '').replace(/\D/g, '');
        if (!hasSession && !(autoPair && phone)) continue;

        const rec = attempts.get(id) || { last: 0, n: 0 };
        const delay = Math.min(10 * 60 * 1000, 30000 * Math.pow(2, Math.min(5, rec.n)));
        if (Date.now() - rec.last < delay) continue;
        rec.last = Date.now();
        rec.n += 1;
        attempts.set(id, rec);
        inFlight.add(id);
        console.log(`[WATCHDOG] Zap ${id} esta ${st.status || 'desconectado'} - tentando reconectar (tentativa ${rec.n})...`);
        try {
          await whatsappManager.connectZap(id, phone, hasSession ? 'qrcode' : 'pairing');
        } catch (e) {
          console.error(`[WATCHDOG] Falha ao reconectar zap ${id}: ${e.message}`);
        } finally {
          inFlight.delete(id);
        }
      }
    } catch (e) {
      console.error('[WATCHDOG] falhou:', e.message);
    }
  }, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  console.log(`[WATCHDOG] Ativo (a cada ${Math.round(intervalMs / 1000)}s)`);
  return timer;
}

// ------------------------------------------------------------
// Reconciler do servidor: aplica ao vivo o zaps.json alterado no painel
// (novo zap = conecta/pareia; zap removido/desativado = desconecta)
// ------------------------------------------------------------
function snapshotServerZaps() {
  const map = new Map();
  const list = loadZapsData();
  if (!Array.isArray(list)) return map;
  for (const z of list) {
    let billingActive = false;
    try { billingActive = checkBillingActive(z.id).active; } catch (_) {}
    map.set(String(z.id), { enabled: z.enabled !== false, billingActive });
  }
  return map;
}

// Executa UMA reconciliacao. Exportada para teste; o timer so chama isto.
async function reconcileServerZapsOnce() {
  if (!whatsappManager) return;
  const autoPair = ['1', 'true', 'yes'].includes(String(process.env.LINK_AUTO_PAIR || '').toLowerCase());
  try {
      const zaps = loadZapsData();
      // Trava de seguranca: config invalida ou vazia NAO pode ser interpretada
      // como "todos os zaps foram removidos" - isso apagaria todas as sessoes.
      if (isConfigUnsafe('zaps.json')) {
        console.error('[SYNC] zaps.json invalido - reconciliacao abortada para proteger as sessoes');
        return;
      }
      if (!Array.isArray(zaps)) {
        console.error('[SYNC] zaps.json nao e uma lista - reconciliacao abortada');
        return;
      }
      if (zaps.length === 0 && serverKnownZaps.size > 0) {
        // Lista vazia so e aceita quando o painel confirmou a exclusao. Sem o
        // marcador, tratamos como corrupcao e nao tocamos nas sessoes.
        const marker = loadJsonFile('zaps.empty-ok.json', null);
        const confirmed = marker && marker.empty === true &&
          (Date.now() - Number(marker.at || 0)) < 24 * 60 * 60 * 1000;
        if (!confirmed) {
          console.error('[SYNC] zaps.json veio vazio sem confirmacao - reconciliacao abortada para nao apagar sessoes');
          return;
        }
        console.warn('[SYNC] zaps.json vazio confirmado pelo painel - removendo zaps do servidor');
      }
      const ids = new Set(zaps.map((z) => String(z.id)));
      // Removidos no painel: desconecta e move a sessao para a lixeira
      // (recuperavel por 14 dias). Nunca apaga de verdade.
      for (const id of [...serverKnownZaps.keys()]) {
        if (ids.has(id)) continue;
        console.log(`[SYNC] Zap ${id} removido no painel - desconectando`);
        try { await whatsappManager.disconnectZap(id, 'removido no painel'); } catch (_) {}
        moveToTrash(path.join(getDataDir(), 'sessions', id), 'zap removido');
        moveToTrash(path.join(getDataDir(), 'sessions', `${id}.cache-keep`), 'zap removido');
        moveToTrash(path.join(getDataDir(), 'trainings', id), 'zap removido');
        serverKnownZaps.delete(id);
      }
      for (const z of zaps) {
        const id = String(z.id);
        const prev = serverKnownZaps.get(id);
        const st = whatsappManager.getStatus(id) || { status: 'disconnected' };
        const busy = ['connecting', 'initializing', 'waiting_qr', 'waiting_pairing', 'pairing_accepted', 'authenticated', 'ready'].includes(st.status);
        let billingActive = false;
        try { billingActive = checkBillingActive(id).active; } catch (_) {}
        const allowed = z.enabled !== false && billingActive;
        if (!allowed) {
          if (busy) {
            const reason = z.enabled === false ? 'desativado no painel' : 'assinatura atrasada ou acesso indisponivel';
            console.log(`[SYNC] Zap ${id} sem acesso (${reason}) - desconectando`);
            try { await whatsappManager.disconnectZap(id, reason); } catch (_) {}
          }
          serverKnownZaps.set(id, { enabled: z.enabled !== false, billingActive });
          continue;
        }
        if ((!prev || prev.enabled === false || prev.billingActive === false) && !busy) {
          const sessionDir = path.join(getDataDir(), 'sessions', id);
          const hasSession = fs.existsSync(sessionDir);
          const phone = String(z.phone || '').replace(/\D/g, '');
          if (hasSession) {
            console.log(`[SYNC] Novo zap ${id} com sessao salva - conectando`);
            Promise.resolve(whatsappManager.connectZap(id, phone, 'qrcode'))
              .catch((e) => console.error(`[SYNC] connectZap(${id}) falhou: ${e.message}`));
          } else if (autoPair && phone) {
            console.log(`[SYNC] Novo zap ${id} sem sessao - gerando codigo de pareamento`);
            Promise.resolve(whatsappManager.connectZap(id, phone, 'pairing'))
              .catch((e) => console.error(`[SYNC] pairing(${id}) falhou: ${e.message}`));
          }
        }
        serverKnownZaps.set(id, { enabled: z.enabled !== false, billingActive });
      }
    } catch (e) {
      console.error('[SYNC] reconciler falhou:', e.message);
    }
}

function startServerReconciler(intervalMs = 15000) {
  if (!isHeadless() || !whatsappManager) return null;
  if (!serverKnownZaps) serverKnownZaps = snapshotServerZaps();
  pruneTrash(14);
  const timer = setInterval(() => {
    reconcileServerZapsOnce().catch((e) => console.error('[SYNC] reconciler falhou:', e.message));
  }, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  console.log(`[SYNC] Reconciler ativo (a cada ${Math.round(intervalMs / 1000)}s)`);
  return timer;
}

// ------------------------------------------------------------
// Reciclagem noturna das sessoes
// ------------------------------------------------------------
// O WhatsApp Web acumula memoria ao longo dos dias dentro do Chromium.
// Reconectar preservando a sessao (LocalAuth no disco) devolve essa memoria
// sem re-parear o cliente. Um Zap por vez, espacado, de madrugada.
function startSessionRecycler() {
  if (!isHeadless() || !whatsappManager) return null;
  const rawEnv = process.env.LINK_RECYCLE_HOUR;
  const raw = String(rawEnv == null || rawEnv === '' ? '4' : rawEnv).trim().toLowerCase();
  if (['off', 'false', 'no', 'disable', 'disabled'].includes(raw)) {
    console.log('[RECYCLE] reciclagem noturna desativada (LINK_RECYCLE_HOUR)');
    return null;
  }
  const parsed = Number(raw);
  const hour = Number.isInteger(parsed) && parsed >= 0 && parsed <= 23 ? parsed : 4;
  if (hour !== parsed) console.log(`[RECYCLE] LINK_RECYCLE_HOUR invalido ("${raw}") - usando ${hour}h`);
  const gapMs = Math.max(30000, Number(process.env.LINK_RECYCLE_GAP_MS) || 120000);
  let lastDay = '';
  let running = false;

  const run = async () => {
    if (running) return;
    running = true;
    const list = loadZapsData().filter((z) => z && z.enabled !== false);
    let done = 0;
    try {
      for (const z of list) {
        const id = String(z.id);
        try { if (!checkBillingActive(id).active) continue; } catch (_) { continue; }
        const st = whatsappManager.getStatus(id) || { status: 'disconnected' };
        if (st.status !== 'ready') continue;
        try {
          console.log(`[RECYCLE] reiniciando sessao do zap ${id} (${z.name || id}) para liberar memoria`);
          await whatsappManager._forceReconnect(id);
          done++;
        } catch (e) {
          console.error(`[RECYCLE] falha no zap ${id}: ${e.message}`);
        }
        await new Promise((r) => setTimeout(r, gapMs));
      }
    } finally {
      running = false;
    }
    console.log(`[RECYCLE] concluido: ${done} zap(s) reciclado(s)`);
  };

  const timer = setInterval(() => {
    const now = new Date();
    const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    if (now.getHours() !== hour || now.getMinutes() > 20 || lastDay === day) return;
    lastDay = day;
    run().catch((e) => console.error('[RECYCLE] falhou:', e.message));
  }, 5 * 60 * 1000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  console.log(`[RECYCLE] reciclagem diaria as ${String(hour).padStart(2, '0')}:00 (1 zap a cada ${Math.round(gapMs / 1000)}s)`);
  return timer;
}

// ------------------------------------------------------------
// Mensagem Automatica - agente de campanha (ChatBox)
// ------------------------------------------------------------
async function deleteSentMessage(zapId, msgId) {
  if (!msgId) throw new Error('mensagem sem identificador registrado');
  const clientData = whatsappManager && whatsappManager.clients.get(String(zapId));
  if (!clientData || !clientData.client || clientData.status !== 'ready') {
    throw new Error('zap desconectado');
  }
  const msg = await clientData.client.getMessageById(msgId);
  if (!msg) throw new Error('mensagem nao encontrada no historico');
  try {
    await msg.delete(true);
    return 'everyone';
  } catch (e) {
    // Janela de "apagar para todos" expirou (ou nao permitido): apaga so pra voce
    await msg.delete(false);
    return 'mine';
  }
}

function parseAgentJson(text) {
  const t0 = String(text || '').trim();
  if (!t0) return null;
  let t = t0;
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(t.slice(start, end + 1));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch (_) {}
  return null;
}

function buildAutoMsgPrompt(zap, attachments) {
  const s = autoMessage.state;
  const recipients = Object.keys(s.recipients);
  const pending = s.queue.filter(q => q.status === 'pending' || q.status === 'sending');
  const sentCount = s.queue.filter(q => q.status === 'sent').length;
  const failed = s.queue.filter(q => q.status === 'failed').length;

  const fmtNums = (list, max) => list.slice(0, max).map(n => '+' + n).join(', ') +
    (list.length > max ? ` (+${list.length - max})` : '');

  const attachmentsInfo = (attachments || []).length
    ? (attachments || []).map(a => `- ${a.name} (${a.mimeType || 'arquivo'}, ${(String(a.data || '').length * 0.75 / 1024).toFixed(0)} KB)`).join('\n')
    : '(nenhum anexo nesta mensagem)';

  return `Voce e o operador de uma campanha de mensagens de WhatsApp dentro de um app. O usuario conversa com voce por aqui (ChatBox) e da ordens: para quem enviar, o que enviar, quando apagar, etc. Voce tem UMA funcao so: disparar mensagens de WhatsApp conforme o pedido.

O HISTORICO da conversa esta nas mensagens abaixo - use-o para lembrar do que ja foi feito, o que o usuario ja pediu e o que deu certo.

SEMPRE responda com UM unico objeto JSON, sem texto antes ou depois:
{
  "reply": "resposta imediata ao usuario, curta (ex: 'Ok, vou enviar agora' ou a resposta a uma pergunta)",  "actions": [
    { "type": "send", "numbers": ["5532999999999"], "text": "texto exato da mensagem", "repeat": 1, "files": [] },
    { "type": "delete", "numbers": ["5532999999999"] },
    { "type": "add", "numbers": ["5532999999999"] }
  ],
  "followup": "mensagem enviada DEPOIS das acoes executadas, citando o resultado (ex: 'Acabei de enviar a mensagem para +5532999999999, mais alguma coisa?')"
}

REGRAS:
- "reply": e o que voce diz ANTES de agir (entendimento/confirmacao/resposta). Sempre preencha.
- "followup": descreva o resultado das acoes (exclusoes, numeros registrados, fila). Para ENVIOS o SISTEMA mostra o resultado real ao usuario automaticamente - NUNCA prometa "ja enviei" antes de saber; prefira "Coloquei na fila". Quando "actions" for [], omita.
- "send": use somente quando o usuario pedir para enviar/disparar/mandar mensagens.
  - "numbers": lista de numeros normalizados com DDI (Brasil = 55 + DDD + numero), ou "all" para TODOS os numeros da agenda.
  - "text": a mensagem exata que deve ser enviada (use o texto do usuario; reescreva somente se ele pedir).
  - "repeat": quantas vezes enviar para cada numero (2 = "envie duas vezes"). Padrao 1.
  - "files": nomes dos anexos DESTA mensagem que devem ir junto. [] = nenhum.
- Identifique no texto do usuario o que e NUMERO DE TELEFONE e o que e MENSAGEM a enviar, e monte as acoes conforme.
- "delete": use quando o usuario pedir para apagar alguma mensagem ja enviada.
- "add": apenas registrar um numero na agenda sem enviar nada.
- NUNCA invente numeros: use apenas numeros que o usuario informou ou que estao na agenda.
- Se o usuario so conversar (pergunta, duvida, feedback), responda com "reply" e "actions": [].
- O intervalo de 5 minutos entre contatos e automatico - nao e um problema, so informe quando perguntarem.
- Arquivos/anexos: decida conforme o pedido do usuario:
  (a) "use a imagem como exemplo" => use como referencia e escreva o texto; "files": [].
  (b) "envie junto com a mensagem" => "files": [nome do arquivo].
  (c) "envie so para o numero X" => "files": [nome] e "numbers": [numero].

CONTEXTO DA CAMPANHA AGORA:
- Conta WhatsApp usada para disparar: ${zap ? (zap.name || '') : ''} (id ${autoMessage.state.zapId || 'nenhum'})
- Status da campanha: ${s.status}
- Agenda de numeros (${recipients.length}): ${recipients.length ? fmtNums(recipients, 40) : '(vazia)'}
- Fila: ${pending.length} pendente(s), ${sentCount} enviada(s), ${failed} falha(s)
- Proximos pendentes: ${pending.length ? fmtNums(pending.map(p => p.phone), 15) : '(nenhum)'}

ANEXOS DESTA MENSAGEM DO USUARIO:
${attachmentsInfo}`;

}

async function autoMsgChat(payload) {
  payload = payload || {};
  const zapId = String(payload.zapId || '');
  const text = String(payload.text || '').trim();
  const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];

  if (!autoMessage) throw new Error('Mensagem automatica indisponivel');
  if (!zapId) throw new Error('Selecione uma conta WhatsApp antes de conversar');
  if (!text && attachments.length === 0) throw new Error('Escreva uma mensagem para a IA');

  const zapsData = loadZapsData();
  const providersData = loadProvidersData();
  const zap = zapsData.find(z => String(z.id) === String(zapId));
  if (!zap) throw new Error('Conta WhatsApp nao encontrada');

  if (!autoMessage.setZap(zapId)) {
    throw new Error('Ha uma campanha pendente para outra conta. Pare a campanha antes de trocar de Zap.');
  }

  const mentioned = autoMessage.extractNumbers(text);
  const added = mentioned.filter(n => autoMessage.addRecipient(n));
  if (added.length) {
    autoMessage.addLog('info', `Numeros adicionados a agenda: ${added.map(n => '+' + n).join(', ')}`);
  }

  autoMessage.pushChat('user', text + (attachments.length ? `\n[anexos: ${attachments.map(a => a.name).join(', ')}]` : ''));
  autoMessage.addLog('info', `Pedido no ChatBox: "${text.substring(0, 140)}${text.length > 140 ? '...' : ''}"`);

  const systemPrompt = buildAutoMsgPrompt(zap, attachments);
  const messages = [
    { role: 'system', content: systemPrompt },
    ...autoMessage.historyTurns(zapId),
    { role: 'user', content: text || `(o usuario enviou ${attachments.length} arquivo(s): ${attachments.map(a => a.name).join(', ')})` }
  ];

  const modelsToTry = aiResponder && typeof aiResponder.getModelsToTry === 'function'
    ? aiResponder.getModelsToTry(zap, providersData)
    : [];

  if (!modelsToTry.length) {
    const reply = 'Nenhum provedor de IA configurado. Configure em Provedores antes de usar a Mensagem Automática.';
    autoMessage.addLog('error', reply);
    autoMessage.pushChat('agent', reply);
    autoMessage.save();
    autoMessage.emitUpdate();
    return { ok: false, reply, actions: [] };
  }

  let parsed = null;
  let raw = null;
  let lastErr = null;

  for (let i = 0; i < modelsToTry.length; i++) {
    const entry = modelsToTry[i];
    if (!entry.provider || !entry.provider.apiKey) continue;
    try {
      autoMessage.addLog('ai', `[${i + 1}/${modelsToTry.length}] Consultando ${entry.provider.name} / ${entry.model.id}...`);
      const r = await aiResponder.callAI(entry.provider, entry.model, messages);
      const txt = typeof r === 'string' ? r.trim() : '';
      if (!txt) { lastErr = 'resposta vazia'; continue; }
      if (typeof aiResponder.isJunkResponse === 'function' && aiResponder.isJunkResponse(txt)) {
        lastErr = 'resposta invalida (texto de sistema)';
        continue;
      }
      parsed = parseAgentJson(txt);
      if (parsed) { raw = txt; break; }

      // Uma unica tentativa pedindo so o JSON
      const retryMsgs = messages.concat([
        { role: 'assistant', content: txt },
        { role: 'user', content: 'Responda SOMENTE com o objeto JSON valido, com "reply", "actions" e (se houver acoes) "followup". Nada fora do JSON.' }
      ]);
      const r2 = await aiResponder.callAI(entry.provider, entry.model, retryMsgs);
      const txt2 = typeof r2 === 'string' ? r2.trim() : '';
      parsed = parseAgentJson(txt2);
      if (parsed) { raw = txt2; break; }
      lastErr = 'modelo nao retornou JSON valido';
    } catch (e) {
      lastErr = e.message;
      autoMessage.addLog('warning', `${entry.provider.name} / ${entry.model.id} falhou: ${e.message}`);
    }
  }

  let reply = '';
  let actions = [];
  let followup = '';
  if (parsed) {
    reply = String(parsed.reply || '').trim();
    actions = Array.isArray(parsed.actions) ? parsed.actions : [];
    followup = String(parsed.followup || '').trim();
    if (!reply) reply = 'Pedido entendido.';
  } else {
    autoMessage.addLog('warning', `IA nao respondeu em JSON valido (${lastErr || 'desconhecido'}) - pedido NAO executado`);
    reply = (raw || '').trim() || 'Não consegui processar seu pedido. Pode reformular?';
  }

  autoMessage.addLog('ai', `IA: ${previewText(reply)}`);
  autoMessage.pushChat('agent', reply);
  autoMessage.save();
  autoMessage.emitUpdate();

  const countsBefore = autoMessage.getState().counts;
  const result = await autoMessage.runActions(actions, attachments);
  if (result.scheduled > 0) {
    autoMessage.addLog('info', `Acoes: ${result.notes.join(' | ')} - proximo envio em 5:00`);
    // espera o primeiro envio concluir para o followup refletir o resultado real
    await autoMessage.waitForFirstOutcome(15000);
  } else if (actions.length) {
    autoMessage.addLog('info', `Ações: ${result.notes.join(' | ')}`);
  }
  autoMessage.save();
  autoMessage.emitUpdate();

  if (actions.length) {
    const after = autoMessage.getState().counts;
    const sentDelta = Math.max(0, (after.sent || 0) - (countsBefore.sent || 0));
    const failedDelta = Math.max(0, (after.failed || 0) - (countsBefore.failed || 0));
    // O resultado REAL manda: a IA nao pode prometer "enviei" sem ter enviado
    if (failedDelta && !sentDelta) {
      followup = `Tentei enviar, mas ${autoMsgCount(failedDelta, 'mensagem falhou', 'mensagens falharam')} (detalhes no histórico). Quer que eu tente de novo?`;
    } else if (sentDelta && failedDelta) {
      followup = `Acabei de enviar ${autoMsgCount(sentDelta, 'mensagem', 'mensagens')}, com ${autoMsgCount(failedDelta, 'falha', 'falhas')}. Mais alguma coisa?`;
    } else if (sentDelta) {
      followup = `Acabei de enviar ${sentDelta === 1 ? 'a mensagem' : sentDelta + ' mensagens'}. Mais alguma coisa?`;
    } else if (result.scheduled > 0) {
      followup = `Coloquei ${autoMsgCount(result.scheduled, 'mensagem na fila', 'mensagens na fila')} com intervalo de 5 minutos — o primeiro resultado aparece aqui em instantes.`;
    } else if (!followup) {
      followup = autoMsgFollowup(result, countsBefore, after);
    }
    if (followup) {
      autoMessage.pushChat('agent', followup);
      autoMessage.save();
      autoMessage.emitUpdate();
    }
  }

  return { ok: true, reply, followup, actions: result, raw: parsed ? null : raw };
}

// Followup automatico quando a IA nao informou o resultado
function autoMsgCount(value, singular, plural) {
  const count = Number(value) || 0;
  return `${count} ${count === 1 ? singular : plural}`;
}

function autoMsgFollowup(result, before, after) {
  const sent = Math.max(0, (after && after.sent || 0) - (before && before.sent || 0));
  const failed = Math.max(0, (after && after.failed || 0) - (before && before.failed || 0));
  if (failed && !sent) return `Tentei enviar, mas ${autoMsgCount(failed, 'mensagem falhou', 'mensagens falharam')}. Quer que eu tente de novo?`;
  if (sent && failed) return `Acabei de enviar ${autoMsgCount(sent, 'mensagem', 'mensagens')}, com ${autoMsgCount(failed, 'falha', 'falhas')}. Mais alguma coisa?`;
  if (sent) return `Acabei de enviar ${sent === 1 ? 'a mensagem' : sent + ' mensagens'}. Mais alguma coisa?`;
  if (result && result.scheduled > 0) return `Deixei ${autoMsgCount(result.scheduled, 'mensagem na fila', 'mensagens na fila')} com intervalo de 5 minutos. Mais alguma coisa?`;
  return 'Pedido executado. Mais alguma coisa?';
}

function previewText(text) {
  const t = String(text || '');
  return t.length > 160 ? t.substring(0, 160) + '...' : t;
}

function initAutoMessage() {
  autoMessage = new AutoMessageManager();
  autoMessage.configure({
    filePath: getFilePath('auto-msg-state.json'),
    getStatus: (zapId) => {
      try { return whatsappManager.getStatus(String(zapId)); } catch (_) { return { status: 'disconnected' }; }
    },
    sendMessage: (zapId, phone, txt) => whatsappManager.sendMessage(String(zapId), phone, txt),
    sendMedia: (zapId, phone, media) => whatsappManager.sendMedia(String(zapId), phone, media),
    deleteMessage: deleteSentMessage,
    getContactName: (zapId, phone) => {
      try { return whatsappManager.getContactName(String(zapId), String(phone)); } catch (_) { return ''; }
    },
    onLog: (entry) => {
      coreEvents.emit('auto-msg-log', entry);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('auto-msg-log', entry);
    },
    onUpdate: () => {
      const state = autoMessage.getState();
      coreEvents.emit('auto-msg-update', state);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('auto-msg-update', state);
    },
    logger: console.log
  });
  autoMessage.load();
  const resumed = autoMessage.resumeOnBoot();
  if (resumed) ensureCampaignZapConnected();
  return autoMessage;
}

// Reconnecta a conta da campanha se ela caiu junto com o app
function ensureCampaignZapConnected() {
  if (!autoMessage || !whatsappManager) return;
  const zapId = autoMessage.state.zapId;
  if (!zapId) return;
  try {
    const st = (whatsappManager.getStatus(zapId) || {}).status;
    if (st === 'ready' || st === 'connecting' || st === 'waiting_qr' || st === 'waiting_pairing') return;
    const sessionDir = path.join(getDataDir(), 'sessions', zapId);
    if (!fs.existsSync(sessionDir)) {
      autoMessage.addLog('warning', `Sem sessao salva para a conta ${zapId} - conecte manualmente para a campanha continuar`);
      autoMessage.emitUpdate();
      return;
    }
    autoMessage.addLog('info', `Reconectando a conta ${zapId} para continuar a campanha...`);
    const campZap = loadZapsData().find(x => String(x.id) === String(zapId)) || {};
    Promise.resolve(whatsappManager.connectZap(zapId, String(campZap.phone || ''), 'qrcode'))
      .catch((e) => console.error(`[AUTOMSG] Falha ao reconectar conta da campanha ${zapId}: ${e.message}`));
  } catch (e) {
    console.error('[AUTOMSG] ensureCampaignZapConnected falhou:', e.message);
  }
}

// ------------------------------------------------------------
// App lifecycle
// ------------------------------------------------------------
// Quando roda localmente (npm start), usa flags de compatibilidade:
// - desativa GPU (evita crash por driver)
// - usa sandbox desativado (evita problemas de permissao)
// - pasta de dados local (evita Acesso negado em AppData)
// `process.elements` nao existe no Electron; o teste precisa ser app.isPackaged,
// senao o app instalado acha que roda em dev e tenta gravar dentro do app.asar
// (ENOTDIR) e morre antes de abrir a janela.
const isPackaged = app.isPackaged || process.env.NODE_ENV === 'production';
if (!isPackaged) {
  try {
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-dev-shm-usage');
  } catch (_) {}
}
const ready = app.whenReady().then(() => {
  registerSecureStoreIpc();
  if (!isPackaged) {
    app.setPath('userData', path.join(__dirname, 'data'));
  }
  ensureDataDir();
  loadTerminalFromDisk();

  // Aplica a configuracao de servidor remoto salva ANTES de criar a janela:
  // o preload le LINK_API_URL no proprio processo do renderer.
  try {
    const savedRemote = loadRemoteConfig();
    if (savedRemote && !isServerRole() && !String(process.env.LINK_API_URL || '').trim()) {
      process.env.LINK_API_URL = savedRemote.url;
      process.env.LINK_API_PREFIX = savedRemote.apiPrefix;
    }
  } catch (_) {}

  if (!isHeadless()) createWindow();

  // Modo cliente remoto: toda a logica roda no backend. O Setup apenas
  // renderiza a UI e envia comandos via HTTP/WS (preload/api-client).
  if (isRemoteClientMode()) {
    try {
      appendServerTerminalEntry({
        level: 'success',
        source: 'PAINEL',
        msg: `Modo cliente: conectado ao servidor ${String(process.env.LINK_API_URL || '').trim()}. O WhatsApp roda na VPS.`
      });
    } catch (_) {}
    return;
  }

  // Modo servidor: o app local e apenas o painel. As configuracoes vao para
  // o clone do repo de dados e o servidor 24h as aplica (nao conectamos o
  // WhatsApp aqui para nao derrubar a sessao do servidor).
  try {
    const localDir = path.resolve(getDataDir());
    const syncOff = ['0', 'false', 'no'].includes(String(process.env.LINK_SERVER_SYNC || '').toLowerCase());
    const isElectron = !!process.versions.electron; // falso nos testes (Node puro)
    const cfg = loadServerRepoConfig();
    serverModeRequested = !!process.env.LINK_DATA_REPO_DIR || !!(cfg && cfg.enabled !== false);
    const resolvedRepo = resolveServerRepoDir();
    if (isElectron && !isHeadless() && !syncOff && serverModeRequested && resolvedRepo) {
      serverSync = new ServerSync({ sourceDir: localDir, dataDir: resolvedRepo });
      serverMode = !!serverSync.enabled;
    }
    if (isElectron && !isHeadless() && !syncOff && !resolvedRepo && serverModeRequested) {
      console.error('[SYNC] Servidor 24h configurado, mas o repositorio de dados nao foi encontrado. O WhatsApp NAO sera iniciado neste PC.');
    }
  } catch (e) {
    console.error('[SYNC] init falhou:', e.message);
  }
  if (serverMode) {
    process.env.LINK_CONNECT_READONLY = '1';
    console.log(`[SYNC] Modo servidor ativo - configs seguem para ${serverSync.dataDir}`);
  } else if (serverModeRequested && !isHeadless()) {
    // Nao deixa o PC virar uma segunda instancia por acidente: se o usuario
    // configurou servidor 24h, a conexao local fica bloqueada mesmo que o
    // clone tenha sumido.
    process.env.LINK_CONNECT_READONLY = '1';
  }
  const bootModeMsg = serverMode
    ? 'Painel conectado ao servidor 24h. O bot roda no servidor - este PC nao inicia o WhatsApp.'
    : serverModeRequested
      ? 'Servidor 24h configurado, mas o repositorio de dados nao foi encontrado. O WhatsApp NAO sera iniciado neste PC; reconecte a pasta em Gerenciar Servidor.'
      : isHeadless()
        ? 'Servidor 24h iniciado neste host. O bot conta com o gerenciador de servico para reiniciar sozinho.'
        : 'Painel local iniciado. ATENCAO: neste modo o bot roda neste PC e para quando o programa fecha.';
  appendServerTerminalEntry({
    level: serverMode ? 'success' : (serverModeRequested ? 'error' : 'warn'),
    source: 'PAINEL',
    msg: bootModeMsg
  });

  whatsappManager = new WhatsAppManager(mainWindow);
  if (typeof whatsappManager.setAccessGate === 'function') whatsappManager.setAccessGate(checkBillingActive);
  // Todo evento do gerenciador (status, QR, mensagens) tambem vai para o
  // barramento do nucleo, que alimenta o WebSocket do backend.
  if (typeof whatsappManager.sendToRenderer === 'function') {
    const originalSend = whatsappManager.sendToRenderer.bind(whatsappManager);
    whatsappManager.sendToRenderer = (channel, data) => {
      if (channel === 'whatsapp-log') {
        recordZapLog(data);
        return;
      }
      try { coreEvents.emit(channel, data); } catch (_) {}
      return originalSend(channel, data);
    };
  }
  aiResponder = new AIResponder();
  initConversationStore();
  
  // Initialize monitoring system
  const { BotMonitor } = require('./src/js/monitor');
  const botMonitor = new BotMonitor(whatsappManager);

  // Start monitoring in server mode (headless) or when explicitly enabled
  if (serverMode || isHeadless() || process.env.LINK_MONITOR_ENABLED === '1') {
    try {
      if (typeof whatsappManager.getSystemHealth === 'function') {
        botMonitor.start(30000); // Check every 30 seconds
        console.log('[MONITOR] Bot monitoring enabled (30s interval)');
      }
    } catch (e) {
      console.error('[MONITOR] Falha ao iniciar monitoramento:', e.message);
    }
  }
  function getAgentServerLogs(limit = 200) {
    loadTerminalFromDisk();
    const max = Math.max(1, Math.min(2000, Number(limit) || 200));
    return terminalLog.slice(-max);
  }

  function getAgentAudioHealth() {
    try {
      const system = getAudioSystem();
      const stt = getSttSystem();
      return {
        ok: true,
        audio: {
          store: system.store.stats(),
          scheduler: system.scheduler.stats(),
          pipeline: system.pipeline.stats(),
          inflight: system.inflight.size
        },
        transcription: stt ? stt.manager.stats() : null
      };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  }

  async function retryFailedAudio(limit = 20) {
    const system = getAudioSystem();
    const max = Math.max(1, Math.min(100, Number(limit) || 20));
    const tasks = [...system.store.tasks.values()]
      .filter(task => task.state === 'DEAD_LETTER' && ['download', 'transcribe'].includes(String(task.failureStage || '')))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, max);
    const retried = [];
    const skipped = [...system.store.tasks.values()]
      .filter(task => task.state === 'DEAD_LETTER' && !['download', 'transcribe'].includes(String(task.failureStage || '')))
      .slice(0, max)
      .map(task => ({ zapId: task.zapId, msgId: task.msgId, failureStage: task.failureStage || 'resposta', reason: 'etapa de IA/resposta nao e retomada para evitar duplicidade' }));
    for (const task of tasks) {
      const result = system.pipeline.retryDeadLetter(task.key);
      if (result) retried.push({ zapId: task.zapId, msgId: task.msgId, state: result.state });
    }
    return { attempted: tasks.length, retried: retried.length, skipped: skipped.length, items: retried, skippedItems: skipped, remainingDeadLetters: system.store.stats().deadLetters };
  }

  function getAgentConfigHealth() {
    const checks = [];
    const run = (name, fn) => {
      try {
        fn();
        checks.push({ name, ok: true });
      } catch (error) {
        checks.push({ name, ok: false, error: error.message || String(error) });
      }
    };
    run('zaps.json', () => { if (isConfigUnsafe('zaps.json')) throw new Error('arquivo corrompido sem backup valido'); loadZapsData(); });
    run('providers.json', () => loadProvidersData());
    run('trainings.json', () => loadTrainingsData());
    run('billing-ledger.json', () => getBillingStore().assertReadable());
    const ok = checks.every(check => check.ok);
    return { ok, checks, note: 'A verificacao nao altera nem exibe o conteudo dos arquivos.' };
  }

  function getAgentBackupHealth() {
    return readBackupHealthAsync({
      dir: process.env.BACKUP_DIR || path.resolve(corePaths.getDataDir(), '..', 'backups'),
      passphrase: process.env.BACKUP_PASSPHRASE || '',
      passphraseConfigured: !!process.env.BACKUP_PASSPHRASE
    });
  }

  function emitAgentProgress(event) {
    try { coreEvents.emit('agent-progress', event); } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent-progress', event);
  }

  appAgent = new AppAgent({
    aiResponder,
    getProviders: loadProvidersData,
    resolveProviderKey,
    loadZaps: loadZapsData,
    saveZaps: (zaps) => {
      const problem = validateZapsPayload(zaps);
      if (problem) throw new Error(`lista de zaps invalida: ${problem}`);
      const before = loadZapsData();
      const safe = preserveBillingPlans(zaps);
      saveJsonAtomic(getFilePath('zaps.json'), safe);
      auditZapConfigChanges(before, safe, 'agente');
      if (serverSync) serverSync.scheduleSync();
    },
    loadTrainings: loadTrainingsData,
    saveTrainings: (data) => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('trainings invalido');
      const before = loadTrainingsData();
      saveJsonAtomic(getFilePath('trainings.json'), data);
      auditTrainingChanges(before, data, 'agente');
      if (serverSync) serverSync.scheduleSync();
    },
    getConversationStore: () => conversationStore || initConversationStore(),
    whatsapp: whatsappManager,
    restartServer: () => restartVps(),
    restartBackendService: () => restartBackendService(),
    restartTranscriptionService: () => restartTranscriptionService(),
    getResources: () => resourcesSnapshot(),
    getServerOverview: () => getServerOverview(),
    getServerLogs: getAgentServerLogs,
    getZapLogs: (zapId, limit) => zapLogStore.list(zapId, limit),
    getAudioHealth: getAgentAudioHealth,
    retryFailedAudio,
    getConfigHealth: getAgentConfigHealth,
    getBackupHealth: getAgentBackupHealth,
    getBillingLedger: () => getBillingStore().snapshot(),
    emitProgress: emitAgentProgress,
    runServerCommand: async (text) => {
      const before = terminalLog.length;
      try {
        await runServerCommand(text);
      } catch (e) {
        return { ok: false, saida: e.message || String(e) };
      }
      const saida = terminalLog.slice(before)
        .map((en) => `[${en.level || 'info'}] ${en.msg}`)
        .join('\n');
      return { ok: true, saida: saida || 'Comando executado. Veja o terminal do painel do servidor.' };
    },
    requestServerPairing,
    getServerPairingCodes: () => (serverSync ? serverSync.getPairingCodes() : {}),
    isServerMode: () => !!serverMode,
    log: (type, msg) => {
      const t = String(type || '').toLowerCase();
      const level = ['error', 'erro', 'fail', 'falha'].includes(t) ? 'error'
        : ['warn', 'warning', 'aviso'].includes(t) ? 'warn'
        : 'info';
      appendServerTerminalEntry({ level, source: 'AGENTE', msg: String(msg) });
    }
  });
  try { initAutoMessage(); } catch (e) { console.error('[AUTOMSG] Falha ao iniciar mensagem automatica:', e.message); }
  whatsappManager.setOnMessageCallback(async (messageData) => {
    try {
      return await handleIncomingMessage(messageData);
    } catch (e) {
      console.error('handleIncomingMessage erro:', e);
      return { ok: false, accepted: false, reason: 'exception', error: e.message };
    }
  });
  // Fila persistente de audio: o gerenciador adia o download para o pipeline
  // e recupera tarefas pendentes depois de um reinicio.
  try {
    whatsappManager.setAudioPipeline(getAudioSystem().pipeline);
  } catch (e) {
    console.error('[AUDIO] fila persistente indisponivel - usando download direto:', e.message);
  }
  const audioRecoveryBoot = setTimeout(() => { recoverAudioTasks(true).catch(() => {}); }, 8000);
  if (typeof audioRecoveryBoot.unref === 'function') audioRecoveryBoot.unref();
  const audioRecoveryPoll = setInterval(() => { recoverAudioTasks(false).catch(() => {}); }, 60000);
  if (typeof audioRecoveryPoll.unref === 'function') audioRecoveryPoll.unref();
  startStatusServer();
  if (serverMode) {
    // Mantem o status real do servidor no painel e repassa codigo/QR para a UI
    try {
      serverSync.onPairingCode((d) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('whatsapp-pairing-code', d);
      });
      serverSync.onStatus((d) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('whatsapp-status', d);
      });
      serverSync.onLog((entry) => {
        if (!entry || !entry.msg) return;
        appendServerTerminalEntry(entry, { remote: true });
      });
      serverSync.refreshStatus().catch(() => {});
      const syncPoll = setInterval(() => serverSync.refreshStatus().catch(() => {}), 15000);
      if (syncPoll && typeof syncPoll.unref === 'function') syncPoll.unref();
    } catch (e) {
      console.error('[SYNC] listeners falharam:', e.message);
    }
  } else if (serverModeRequested) {
    console.log('[PAINEL] Conexao local bloqueada: o zap roda no servidor 24h. Corrija a pasta do repositorio em Gerenciar Servidor.');
  } else if (!isServerPaused()) {
    autoConnectSavedSessions();
  } else {
    console.log('[PAINEL] Servidor desligado pelo usuario - reconexao automatica ignorada.');
  }
  if (isHeadless()) {
    autoPairMissingSessions();
    startServerReconciler();
    startConnectionWatchdog();
    startPairingRequestWatcher();
    startSessionRecycler();
  }
  // Executor de comandos do painel + sync de status/log no backend 24h da
  // VPS. So o processo com LINK_ROLE=server roda isso (o bot headless do
  // Actions nao executa comandos: quem executa e o backend sempre no ar).
  if (String(process.env.LINK_ROLE || '').toLowerCase() === 'server') {
    try {
      const execDataDir = ensureDataDir();
      if (fs.existsSync(path.join(execDataDir, '.git'))) {
        pollServerExecCommands().catch(() => {});
        const execPoll = setInterval(() => pollServerExecCommands().catch(() => {}), 15000);
        if (execPoll && typeof execPoll.unref === 'function') execPoll.unref();
      } else {
        console.log('[EXEC] Diretorio de dados sem repositorio git - comandos do painel nao serao executados aqui.');
      }
    } catch (e) {
      console.log(`[EXEC] Executor indisponivel: ${e.message}`);
    }
  }
  const statusTimer = setInterval(persistBotStatus, 30000);
  if (statusTimer && typeof statusTimer.unref === 'function') statusTimer.unref();
});

let isAppQuitting = false;
// Handler compartilhado de desligamento gracioso: fecha loja com seguranca
// (flush de conversas, desconecta sessoes WhatsApp, persiste status).
async function gracefulShutdown() {
  if (isAppQuitting) return;
  isAppQuitting = true;
  try {
    if (conversationStore) conversationStore.flush();
    zapLogStore.flush();
    if (whatsappManager) await whatsappManager.disconnectAll();
    persistBotStatus();
    console.log('[SHUTDOWN] desligamento gracioso concluído');
  } catch (_) {}
  app.exit(0);
}

app.on('before-quit', (e) => {
  if (isAppQuitting) return;
  e.preventDefault();
  (async () => {
    await gracefulShutdown();
  })();
});

// SIGTERM / SIGINT (systemd/docker stop, kill, Actions cancel) — so chamam
// gracefulShutdown em modo headless; em modo janela, before-quit ja cuida disso.
process.on('SIGTERM', () => { gracefulShutdown(); });
process.on('SIGINT', () => { gracefulShutdown(); });

app.on('window-all-closed', () => {
  if (isHeadless()) return;
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (isHeadless()) return;
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ------------------------------------------------------------
// IPC - Window controls
// ------------------------------------------------------------
ipcMain.on('window-minimize', () => { if (mainWindow) mainWindow.minimize(); });
ipcMain.on('window-maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('window-close', () => { if (mainWindow) mainWindow.close(); });
ipcMain.on('window-focus', () => { if (mainWindow) mainWindow.focus(); });
ipcMain.on('app-alert', (e, message) => {
  dialog.showMessageBoxSync(mainWindow, { type: 'info', message: String(message || ''), buttons: ['OK'], defaultId: 0, noLink: true, title: app.getName() });
  e.returnValue = true;
});
ipcMain.on('app-confirm', (e, message) => {
  const r = dialog.showMessageBoxSync(mainWindow, { type: 'warning', message: String(message || ''), buttons: ['Sim', 'Não'], defaultId: 1, cancelId: 1, noLink: true, title: app.getName() });
  e.returnValue = r === 0;
});
ipcMain.on('window-start-drag', () => { rendererDragging = true; });
ipcMain.on('window-stop-drag', () => { rendererDragging = false; });
ipcMain.on('window-drag-move', (e, dx, dy) => {
  if (!rendererDragging || !mainWindow) return;
  // dx/dy are deltas (see renderer), clamp to avoid huge jumps
  const ddx = Math.max(-200, Math.min(200, Number(dx) || 0));
  const ddy = Math.max(-200, Math.min(200, Number(dy) || 0));
  const [x, y] = mainWindow.getPosition();
  mainWindow.setPosition(x + ddx, y + ddy);
});

// ------------------------------------------------------------
// IPC - WhatsApp
// ------------------------------------------------------------
handle('whatsapp-connect', (e, zapId, phone, method) => {
  // No backend headless o proprio processo e o servidor 24h: ele PODE conectar.
  if (!isHeadless() && (serverMode || serverModeRequested)) return { status: 'readonly', error: 'zap gerenciado pelo servidor - nao conecte pelo PC' };
  return whatsappManager.connectZap(String(zapId), phone, method);
});
handle('whatsapp-disconnect', (e, zapId) => {
  if (!isHeadless() && (serverMode || serverModeRequested)) return { ok: false, error: 'zap gerenciado pelo servidor' };
  return whatsappManager.disconnectZap(String(zapId));
});
handle('whatsapp-status', (e, zapId) => {
  if (serverMode && serverSync) {
    const s = serverSync.getZapStatus(String(zapId));
    if (s) return s;
  }
  return whatsappManager.getStatus(String(zapId));
});
handle('pick-zap-icon', async () => {
  try {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Escolher ícone do Zap',
      properties: ['openFile'],
      filters: [{ name: 'Imagens', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
    });
    if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { ok: false, canceled: true };
    }
    const img = nativeImage.createFromPath(res.filePaths[0]);
    if (img.isEmpty()) return { ok: false, error: 'arquivo de imagem inválido' };
    const size = img.getSize();
    const max = 128;
    const scale = Math.min(1, max / Math.max(size.width || 1, size.height || 1));
    const out = scale < 1
      ? img.resize({ width: Math.round(size.width * scale), height: Math.round(size.height * scale) })
      : img;
    return { ok: true, dataUrl: out.toDataURL() };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});
handle('whatsapp-send', async (e, zapId, phone, text, chatId) => {
  const target = chatId || phone;
  const r = await whatsappManager.sendMessage(String(zapId), target, text, { source: 'owner' });
  // Marca resposta do dono pelo chatId real e pelo numero (a IA cancela a resposta)
  whatsappManager.markOwnerReply(String(zapId), chatId || phone);
  if (chatId && phone && chatId !== phone) whatsappManager.markOwnerReply(String(zapId), phone);
  return r;
});
handle('whatsapp-conversations', (e, zapId) => whatsappManager.getConversations(String(zapId)));
handle('whatsapp-messages', (e, zapId, chatId) => whatsappManager.getMessages(String(zapId), chatId));
handle('message-activity', (e, zapId) => {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const hourly = new Array(24).fill(0);
  const store = initConversationStore();
  const zapKey = String(zapId || '');
  for (const conversation of store.conversations) {
    if (String(conversation.zapId) !== zapKey) continue;
    for (const message of (conversation.messages || [])) {
      const at = Number(message.at || 0);
      if (message.role !== 'assistant' || at < start || at >= end) continue;
      hourly[new Date(at).getHours()]++;
    }
  }
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return { ok: true, day, hourly };
});
handle('whatsapp-chat-history', async (e, zapId, chatId, limit) => {
  try {
    return await whatsappManager.fetchChatHistory(String(zapId), chatId, limit);
  } catch (err) {
    console.error('[CONV] erro ao buscar historico:', err.message);
    return whatsappManager.getMessages(String(zapId), chatId);
  }
});
ipcMain.on('whatsapp-set-active-chat', (e, zapId, chatId) => {
  try { whatsappManager.setActiveChat(zapId, chatId); } catch (_) { /* ignora */ }
});
handle('whatsapp-set-active-chat', (e, zapId, chatId) => {
  try { whatsappManager.setActiveChat(zapId, chatId); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; }
});
// Midia de uma mensagem do historico (audio para tocar, imagem/figurinha para exibir)
handle('whatsapp-chat-media', async (e, zapId, chatId, msgId, hint) => {
  try {
    return await whatsappManager.fetchMessageMedia(String(zapId), chatId, msgId, hint || {});
  } catch (err) {
    console.error('[CONV] erro ao baixar midia da conversa:', err.message);
    return { success: false, error: err.message };
  }
});
handle('whatsapp-send-media', async (e, zapId, phone, media) => {
  const r = await whatsappManager.sendMedia(String(zapId), phone, media || {});
  whatsappManager.markOwnerReply(String(zapId), phone);
  return r;
});

// ------------------------------------------------------------
// IPC - Mensagem Automatica
// ------------------------------------------------------------
handle('auto-msg-state', () => (autoMessage ? autoMessage.getState() : null));
handle('auto-msg-chat', (e, payload) => autoMsgChat(payload));
handle('auto-msg-stop', () => {
  if (autoMessage) autoMessage.stop();
  return autoMessage ? autoMessage.getState() : null;
});
// Linha de sistema no historico (ex: resposta recebida de um contato)
handle('auto-msg-note', (e, payload) => {
  payload = payload || {};
  if (autoMessage && payload.text && payload.zapId) {
    autoMessage.pushSystem(String(payload.text).substring(0, 300), String(payload.zapId));
    autoMessage.save();
    autoMessage.emitUpdate();
  }
  return autoMessage ? autoMessage.getState() : null;
});
handle('auto-msg-transcribe', async (e, audio, zapId) => {
  const zid = String(zapId || '');
  try {
    const stt = getLocalSttForZap(zid);
    if (stt) {
      const raw = audio && typeof audio === 'object' ? audio : {};
      let buffer = Buffer.alloc(0);
      try {
        if (raw.data) buffer = Buffer.from(String(raw.data).replace(/^data:[^,]*,/, ''), 'base64');
        else if (raw.buffer) buffer = Buffer.isBuffer(raw.buffer) ? raw.buffer : Buffer.from(raw.buffer);
      } catch (_) {}
      const res = await stt.manager.transcribe({
        buffer,
        mimetype: raw.mimetype || raw.mime || 'audio/ogg',
        size: buffer.length,
        zapId: zid || 'painel',
        msgId: `auto-${Date.now()}`
      });
      return res.text;
    }
    const providersData = loadProvidersData();
    const zap = loadZapsData().find(z => String(z.id) === zid);
    return await transcribeAudio(audio, providersData, zid, zap ? zap.apiKeySelections : null);
  } catch (err) {
    if (!err.defer && ['empty', 'corrupt', 'limit', 'unsupported'].includes(err.kind)) return '';
    if (err.defer) sttLog('warning', 'transcricao do painel adiada: motor local indisponivel');
    throw err;
  }
});

// Diagnostico do servico de transcricao (consumido pelo /server/status e pelo
// painel). Inclui fila, motor, cache, recursos e metricas.
handle('stt-status', () => {
  const stt = getSttSystem();
  if (!stt) return { ok: false, enabled: false, error: 'motor local nao inicializado' };
  let store = null;
  try { store = getAudioSystem().store.stats(); } catch (_) {}
  return { ok: true, ...stt.manager.stats(), store };
});

// ------------------------------------------------------------
// IPC - Agente IA do Dashboard (controla o app)
// ------------------------------------------------------------
handle('agent-chat', async (e, payload) => {
  if (!appAgent) return { reply: 'Agente ainda não inicializado. Reinicie o aplicativo.', steps: [] };
  try {
    return await appAgent.run(payload || {});
  } catch (err) {
    const message = redactText(err && err.message ? err.message : String(err));
    console.error('[AGENTE] erro:', redactText(err && err.stack ? err.stack : message));
    return {
      reply: 'Tive um problema para processar: ' + message,
      steps: [],
      error: true
    };
  }
});

// ------------------------------------------------------------
// IPC - Data persistence
// ------------------------------------------------------------
handle('billing-check', (e, zapId) => checkBillingActive(String(zapId)));
handle('billing-detail', (e, zapId) => {
  try {
    const billing = describeBillingForZap(zapId);
    if (!billing) throw new Error('Zap não encontrado');
    return { ok: true, ...billing };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});
handle('billing-overview', () => {
  try {
    const ledger = getBillingStore().snapshot();
    const now = new Date();
    const zaps = loadZapsData();
    const subscriptions = zaps
      .map((zap) => ({ zap, billing: billingCore.describeBilling(zap, now, ledger) }))
      .filter((item) => item.billing.enabled)
      .sort((a, b) => String(a.zap.name || '').localeCompare(String(b.zap.name || ''), 'pt-BR'));
    return {
      ok: true,
      subscriptions,
      totals: {
        active: subscriptions.filter((item) => item.billing.active).length,
        grace: subscriptions.filter((item) => item.billing.status === 'grace').length,
        overdue: subscriptions.filter((item) => item.billing.status === 'overdue').length,
        amountDueCents: subscriptions.reduce((sum, item) => sum + item.billing.arrearsAmountCents, 0)
      },
      items: subscriptions.map((item) => ({ zapId: String(item.zap.id), name: item.zap.name || '', enabled: item.zap.enabled !== false, ...item.billing })),
      total: subscriptions.length,
      overdue: subscriptions.filter((item) => item.billing.status === 'overdue').length,
      pending: subscriptions.filter((item) => item.billing.status === 'pending').length,
      grace: subscriptions.filter((item) => item.billing.status === 'grace').length,
      suspended: subscriptions.filter((item) => item.billing.status === 'overdue').length
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});
handle('billing-pay', (e, zapId, period, signature) => {
  try {
    const id = String(zapId || '').trim();
    const zaps = loadZapsData();
    const zap = zaps.find((item) => String(item.id) === id);
    if (!zap) throw new Error('Zap não encontrado');
    const billing = billingCore.describeBilling(zap, new Date(), getBillingStore().snapshot());
    if (!billing.enabled) throw new Error('assinatura desativada');
    const invoice = billing.invoices.find((item) => item.period === period);
    if (!invoice) throw new Error('fatura não encontrada');
    if (invoice.paid) return { ok: true, alreadyPaid: true, billing: describeBillingForZap(id) };
    if (invoice.cancelled) throw new Error('fatura cancelada');
    if (!invoice.payable) throw new Error('o pagamento só pode ser confirmado a partir de 5 dias antes do vencimento');
    const result = getBillingStore().appendPayment({
      zapId: id,
      period: invoice.period,
      amountCents: invoice.amountCents,
      amount: invoice.amount,
      currency: invoice.currency,
      signature
    });
    invalidateBillingAccess(id);
    if (!result.duplicate) {
      recordConfigChange(id, `Pagamento de ${invoice.period} confirmado com assinatura — ${invoice.amount} ${invoice.currency}.`, [{ field: 'payment', label: 'Pagamento', period: invoice.period }], 'painel', 'billing.changed');
    }
    return { ok: true, payment: result.payment, duplicate: result.duplicate, billing: describeBillingForZap(id) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});
handle('billing-extend', (e, zapId, period, days, reason, requestId) => {
  try {
    const id = String(zapId || '').trim();
    const amount = Number(days);
    if (!Number.isInteger(amount) || amount < 1 || amount > 365) throw new Error('a prorrogacao deve ter entre 1 e 365 dias');
    const zaps = loadZapsData();
    const zap = zaps.find((item) => String(item.id) === id);
    if (!zap) throw new Error('Zap não encontrado');
    const billing = billingCore.describeBilling(zap, new Date(), getBillingStore().snapshot());
    if (!billing.enabled) throw new Error('assinatura desativada');
    const invoice = billing.invoices.find((item) => item.period === period);
    if (!invoice || invoice.paid || invoice.cancelled) throw new Error(invoice && invoice.paid ? 'fatura já paga' : invoice && invoice.cancelled ? 'fatura cancelada' : 'fatura não encontrada');
    const previousGraceEndsAt = Date.parse(invoice.graceEndsAt);
    const newGraceEndsAt = new Date(previousGraceEndsAt + amount * billingCore.DAY_MS).toISOString();
    const extension = getBillingStore().appendExtension({
      zapId: id,
      period: invoice.period,
      days: amount,
      previousGraceEndsAt: invoice.graceEndsAt,
      newGraceEndsAt,
      reason: String(reason || '').trim(),
      requestId: String(requestId || '').trim()
    });
    invalidateBillingAccess(id);
    if (!(extension && extension.duplicate)) {
      recordConfigChange(id, `Pagamento de ${invoice.period} prorrogado por ${amount} dia(s).`, [{ field: 'extension', label: 'Prorrogação', period: invoice.period, days: amount }], 'painel', 'billing.changed');
    }
    return { ok: true, extension, billing: describeBillingForZap(id) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});
handle('billing-cancel', (e, zapId, period, reason) => {
  try {
    const id = String(zapId || '').trim();
    const zaps = loadZapsData();
    const zap = zaps.find((item) => String(item.id) === id);
    if (!zap) throw new Error('Zap não encontrado');
    const billing = billingCore.describeBilling(zap, new Date(), getBillingStore().snapshot());
    if (!billing.enabled) throw new Error('assinatura desativada');
    const invoice = billing.invoices.find((item) => item.period === period);
    if (!invoice) throw new Error('fatura não encontrada');
    if (invoice.paid) throw new Error('fatura já paga');
    if (invoice.cancelled) return { ok: true, alreadyCancelled: true, cancellation: invoice.cancellation, billing: describeBillingForZap(id) };
    const result = getBillingStore().appendCancellation({
      zapId: id,
      period: invoice.period,
      amountCents: invoice.amountCents,
      currency: invoice.currency,
      reason: String(reason || '').trim()
    });
    invalidateBillingAccess(id);
    if (!result.duplicate) {
      recordConfigChange(id, `Pagamento de ${invoice.period} cancelado — mês isento.`, [{ field: 'cancellation', label: 'Cancelamento', period: invoice.period }], 'painel', 'billing.changed');
    }
    return { ok: true, cancellation: result.cancellation, duplicate: result.duplicate, billing: describeBillingForZap(id) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});
handle('billing-save', (e, zapId, data) => {
  try {
    const id = String(zapId || '').trim();
    const zaps = loadZapsData();
    const zap = zaps.find((item) => String(item.id) === id);
    if (!zap) throw new Error('Zap não encontrado');
    const now = new Date();
    const existing = billingCore.resolveBillingPlan(zap, now) || {};
    const patch = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    zap.billingPlan = billingCore.normalizeBillingConfig({ ...existing, ...patch }, existing, now);
    const billing = describeBillingForZap(id);
    ensureDataDir();
    saveJsonAtomic(getFilePath('zaps.json'), zaps);
    invalidateBillingAccess(id);
    const plan = zap.billingPlan || {};
    recordConfigChange(id, `Assinatura ${plan.enabled ? 'ativada' : 'desativada'} — vencimento dia ${plan.dueDay}, carência ${plan.graceDays} dia(s), valor R$ ${Number(plan.monthlyAmount || 0).toFixed(2)}.`, [{
      field: 'billingPlan',
      label: 'Assinatura',
      enabled: !!plan.enabled,
      dueDay: plan.dueDay,
      graceDays: plan.graceDays,
      monthlyAmount: plan.monthlyAmount
    }], 'painel', 'billing.changed');
    return { ok: true, billingPlan: zap.billingPlan, billing };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

handle('load-zaps', () => {
  if (!fs.existsSync(getFilePath('zaps.json'))) return null;
  const data = loadZapsData();
  if (isConfigUnsafe('zaps.json')) {
    // Nunca devolve lista vazia: o renderer apagaria a UI e o cache local.
    throw new Error('zaps.json esta corrompido e nao ha backup valido. O arquivo foi preservado para recuperacao.');
  }
  return data;
});
handle('load-zap-logs', (e, zapId, limit) => {
  zapLogStore.flush();
  return { ok: true, events: zapLogStore.list(String(zapId || ''), limit) };
});
function recordConfigChange(zapId, msg, changes, source, category) {
  const at = Date.now();
  return recordZapLog({
    id: `config:${zapId}:${hashText(JSON.stringify(changes || []))}:${at}`,
    zapId,
    type: category === 'billing.changed' ? 'info' : 'success',
    category: category || 'config.changed',
    actor: source || 'painel',
    msg,
    content: msg,
    ts: at,
    metadata: { source: source || 'painel', changes: changes || [] }
  });
}

function auditZapConfigChanges(beforeList, afterList, source) {
  const before = new Map((Array.isArray(beforeList) ? beforeList : []).map(zap => [String(zap.id), zap]));
  const after = new Map((Array.isArray(afterList) ? afterList : []).map(zap => [String(zap.id), zap]));
  for (const [id, zap] of after) {
    const previous = before.get(id);
    if (!previous) {
      recordConfigChange(id, `Zap criado: ${zap.name || id}`, [{ field: 'create', label: 'Criação' }], source);
      continue;
    }
    const changes = diffZap(previous, zap);
    if (!changes.length) continue;
    const summary = changes.map(change => `${change.label}: ${change.beforeText} → ${change.afterText}`).join('; ');
    recordConfigChange(id, `Configuração alterada — ${summary}`, changes, source);
  }
  for (const [id, zap] of before) {
    if (!after.has(id)) {
      recordZapLog({
        zapId: id,
        type: 'warning',
        category: 'config.changed',
        actor: source || 'painel',
        msg: `Zap removido: ${zap.name || id}`,
        content: `Zap removido: ${zap.name || id}`
      });
    }
  }
}

function stableAuditJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableAuditJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableAuditJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value == null ? null : value);
}

function trainingAuditSnapshot(item) {
  return JSON.stringify({
    title: item && item.title,
    enabled: item && item.enabled !== false,
    contentHash: hashText(item && item.content),
    imagesHash: hashText(stableAuditJson((item && item.images) || [])),
    linksHash: hashText(stableAuditJson((item && item.links) || []))
  });
}

function auditTrainingChanges(beforeData, afterData, source) {
  const before = beforeData && typeof beforeData === 'object' ? beforeData : {};
  const after = afterData && typeof afterData === 'object' ? afterData : {};
  const ids = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const zapId of ids) {
    const oldList = Array.isArray(before[zapId]) ? before[zapId] : [];
    const newList = Array.isArray(after[zapId]) ? after[zapId] : [];
    const oldById = new Map(oldList.map(item => [String(item.id), item]));
    const newById = new Map(newList.map(item => [String(item.id), item]));
    const created = newList.filter(item => !oldById.has(String(item.id))).length;
    const removed = oldList.filter(item => !newById.has(String(item.id))).length;
    let updated = 0;
    for (const item of newList) {
      const previous = oldById.get(String(item.id));
      if (!previous) continue;
      const oldSummary = trainingAuditSnapshot(previous);
      const newSummary = trainingAuditSnapshot(item);
      if (oldSummary !== newSummary) updated++;
    }
    if (!created && !removed && !updated) continue;
    const parts = [];
    if (created) parts.push(`${created} criado(s)`);
    if (updated) parts.push(`${updated} editado(s)`);
    if (removed) parts.push(`${removed} excluído(s)`);
    recordConfigChange(zapId, `Treinamentos alterados — ${parts.join(', ')}.`, [{ field: 'trainings', label: 'Treinamentos', created, updated, removed }], source);
  }
}

function providerAuditSnapshot(provider) {
  if (!provider || typeof provider !== 'object') return null;
  const snapshot = JSON.parse(JSON.stringify(provider));
  decryptAllProvidersKeys([snapshot]);
  const keysHash = hashText(stableAuditJson([snapshot.apiKey || '', snapshot.apiKeys || []]));
  delete snapshot.apiKey;
  delete snapshot.apiKeys;
  return { ...snapshot, keysHash };
}

function auditProviderChange(providerId, previous, next, action, source) {
  const id = String(providerId || '');
  if (!id) return;
  const provider = next || previous || {};
  let zaps = [];
  try { zaps = loadZapsData(); } catch (_) { return; }
  for (const zap of zaps) {
    const usesProvider = Array.isArray(zap.providers) && zap.providers.includes(id)
      || Array.isArray(zap.selectedModels) && zap.selectedModels.some(key => String(key).startsWith(`${id}|`));
    if (!usesProvider) continue;
    const details = {
      providerId: id,
      providerName: provider.name || id,
      action,
      models: Array.isArray(provider.models) ? provider.models.length : 0,
      keys: Array.isArray(provider.apiKeys) ? provider.apiKeys.length : (provider.apiKey ? 1 : 0)
    };
    recordConfigChange(zap.id, `Provedor ${details.providerName} ${action} — ${details.models} modelo(s), ${details.keys} chave(s).`, [details], source);
  }
}

handle('save-zaps', (e, data, opts) => {
  const problem = validateZapsPayload(data);
  if (problem) {
    console.error(`save-zaps recusado: ${problem}`);
    return false;
  }
  ensureDataDir();
  const p = getFilePath('zaps.json');
  const before = fs.existsSync(p) ? loadZapsData() : [];
  const beforeById = new Map((Array.isArray(before) ? before : []).map((zap) => [String(zap.id), zap]));
  // Configuracao generica do Zap nao pode sobrescrever o plano financeiro.
  // Alteracoes de assinatura passam exclusivamente por billing-save.
  const safeData = preserveBillingPlans(data);
  const allowEmpty = !!(opts && opts.allowEmpty);
  // Guarda contra bug de UI/IPC que apagaria todos os Zaps. No servidor isso
  // faria o reconciliador remover todas as sessoes.
  if (safeData.length === 0 && Array.isArray(before) && before.length > 0 && !allowEmpty) {
    console.error('[CONFIG] save-zaps recusou esvaziar a lista sem allowEmpty explicito');
    return false;
  }
  try {
    const size = saveJsonAtomic(p, safeData);
    // Marcador explicito: o servidor so aceita uma lista vazia quando o painel
    // confirmou a exclusao (allowEmpty). Sem isso, lista vazia = possivel
    // corrupcao e o reconciliador deve abortar.
    try {
      saveJsonAtomic(getFilePath('zaps.empty-ok.json'), {
        empty: safeData.length === 0,
        at: Date.now()
      });
    } catch (_) {}
    console.log(`save-zaps: ${size} bytes, ${safeData.length} zaps`);
    if (Array.isArray(before)) {
      const afterIds = new Set(safeData.map((z) => String(z.id)));
      for (const z of safeData) {
        if (!beforeById.has(String(z.id))) {
          appendServerTerminalEntry({ level: 'success', source: 'PAINEL', msg: `Zap adicionado: ${z.name || z.id}` });
        }
      }
      for (const [id, z] of beforeById) {
        if (!afterIds.has(id)) {
          appendServerTerminalEntry({ level: 'warn', source: 'PAINEL', msg: `Zap removido: ${z.name || id}` });
        }
      }
      auditZapConfigChanges(before, safeData, 'painel');
    }
  } catch (err) {
    console.error('save-zaps falhou:', err.message, err.code);
    try { if (fs.existsSync(p + '.tmp')) fs.unlinkSync(p + '.tmp'); } catch (_) {}
    return false;
  }
  if (serverSync) serverSync.scheduleSync();
  return true;
});
handle('load-providers', () => loadProvidersData());
handle('save-providers', (e, data) => {
  if (!Array.isArray(data)) {
    console.error('save-providers recusado: payload nao e uma lista');
    return false;
  }
  ensureDataDir();
  const p = getFilePath('providers.json');
  const before = fs.existsSync(p) ? loadProvidersData() : [];
  // Nunca deixa um bug de UI apagar todas as chaves de API de uma vez.
  if (data.length === 0 && Array.isArray(before) && before.length > 0) {
    console.error('[CONFIG] save-providers recusou esvaziar a lista de provedores');
    return false;
  }
  try {
    const safe = JSON.parse(JSON.stringify(data));
    encryptAllProvidersKeys(safe);
    saveJsonAtomic(p, safe);
    const beforeById = new Map((Array.isArray(before) ? before : []).map(provider => [String(provider.id), provider]));
    const afterById = new Map(safe.map(provider => [String(provider.id), provider]));
    for (const provider of safe) {
      const previous = beforeById.get(String(provider.id));
      if (!previous || stableAuditJson(providerAuditSnapshot(previous)) !== stableAuditJson(providerAuditSnapshot(provider))) {
        auditProviderChange(provider.id, previous, provider, previous ? 'atualizado' : 'adicionado', 'painel');
      }
    }
    for (const provider of before) {
      if (!afterById.has(String(provider.id))) {
        auditProviderChange(provider.id, provider, null, 'removido', 'painel');
      }
    }
  } catch (err) {
    console.error('save-providers falhou:', err.message);
    try { if (fs.existsSync(p + '.tmp')) fs.unlinkSync(p + '.tmp'); } catch (_) {}
    return false;
  }
  if (serverSync) serverSync.scheduleSync();
  return true;
});
handle('save-provider', (e, providerId, data) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  ensureDataDir();
  const list = loadProvidersData();
  const id = String(providerId || data.id || '').trim();
  if (!id) throw new Error('provedor sem id');
  const existing = list.find((provider) => String(provider.id) === id);
  let provider;
  try {
    provider = normalizeProvider({ ...data, id }, existing || {});
  } catch (error) {
    console.error('[CONFIG] provedor invalido:', error.message);
    throw new Error(error.message);
  }
  const safe = JSON.parse(JSON.stringify(provider));
  encryptAllProvidersKeys([safe]);
  const index = list.findIndex((item) => String(item.id) === id);
  if (index >= 0) list[index] = safe;
  else list.push(safe);
  try {
    saveJsonAtomic(getFilePath('providers.json'), list);
  } catch (error) {
    console.error('[CONFIG] save-provider falhou:', error.message);
    throw new Error('nao foi possivel gravar providers.json; o arquivo anterior foi preservado');
  }
  if (!existing || stableAuditJson(providerAuditSnapshot(existing)) !== stableAuditJson(providerAuditSnapshot(provider))) {
    auditProviderChange(id, existing, provider, existing ? 'atualizado' : 'adicionado', 'painel');
  }
  if (serverSync) serverSync.scheduleSync();
  return loadProvidersData().find((item) => String(item.id) === id) || null;
});

handle('delete-provider', (e, providerId) => {
  const id = String(providerId || '').trim();
  if (!id) return false;
  const list = loadProvidersData();
  const removed = list.find((provider) => String(provider.id) === id);
  const next = list.filter((provider) => String(provider.id) !== id);
  if (next.length === list.length) return false;
  try {
    saveJsonAtomic(getFilePath('providers.json'), next);
  } catch (error) {
    console.error('[CONFIG] delete-provider falhou:', error.message);
    return false;
  }
  auditProviderChange(id, removed, null, 'removido', 'painel');
  if (serverSync) serverSync.scheduleSync();
  return true;
});

handle('discover-provider-models', async (e, data) => {
  const input = data && typeof data === 'object' ? data : {};
  const existing = input.id ? loadProvidersData().find((provider) => String(provider.id) === String(input.id)) : null;
  if (existing && input.apiKey == null) input.apiKey = existing.apiKey;
  try {
    const models = await discoverProviderModels(input, { existing });
    return { ok: true, models };
  } catch (error) {
    const message = String(error && error.message ? error.message : error).replace(/([?&]key=)[^&\s]+/gi, '$1[oculta]');
    console.error('[CONFIG] descoberta de modelos falhou:', message);
    throw new Error(message);
  }
});

handle('test-provider-model', async (e, data) => {
  const input = data && typeof data === 'object' ? data : {};
  const storedProvider = loadProvidersData().find((item) => String(item.id) === String(input.providerId || ''));
  const provider = input.provider && typeof input.provider === 'object' ? input.provider : storedProvider;
  const models = provider && Array.isArray(provider.models) ? provider.models : [];
  const requestedModelId = String(input.modelId || (typeof input.model === 'string' ? input.model : '') || '').trim();
  const model = input.model && typeof input.model === 'object' ? input.model : models.find((item) => item.id === requestedModelId);
  const modelId = String((model && model.id) || requestedModelId || '').trim();
  if (!provider || !model || !modelId) {
    throw new Error('Provedor ou modelo não encontrado. Salve o provedor ou envie o rascunho completo para o teste.');
  }
  const keys = Array.isArray(provider.apiKeys) && provider.apiKeys.length
    ? provider.apiKeys
    : (provider.apiKey ? [provider.apiKey] : []);
  const keyIndex = Number.isInteger(input.keyIndex) && input.keyIndex >= 0 ? input.keyIndex : 0;
  const apiKey = keys[keyIndex] || keys[0] || '';
  const responder = aiResponder || new AIResponder();
  const text = await responder.callAI(
    { ...provider, apiKey },
    { ...model, id: modelId },
    [
      { role: 'system', content: 'Responda em portugues, em uma frase curta, confirmando que a conexao funcionou.' },
      { role: 'user', content: 'Diga apenas: conexao funcionando.' }
    ]
  );
  return { ok: true, text: String(text || '').trim() };
});

handle('load-trainings', () => loadTrainingsData());
handle('save-trainings', (e, data, deletedFiles) => {
  ensureDataDir();
  const beforeTrainings = loadTrainingsData();
  // Handle image files: data contains trainings with images that have `data` (base64) for new images
  // Write files to disk and replace `data` with `file` relative path
  try {
    for (const zapId of Object.keys(data)) {
      const list = data[zapId] || [];
      for (const t of list) {
        if (!t || !Array.isArray(t.images)) continue;
        for (const img of t.images) {
          if (!img) continue;
          if (img.data) {
            const ext = (img.filename && path.extname(img.filename)) || '.jpg';
            const id = String(img.id || Date.now());
            const rel = path.join('trainings', String(zapId), `${id}${ext}`);
            const abs = path.join(getDataDir(), rel);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            // img.data may be "data:image/jpeg;base64,XXXX" from FileReader.readAsDataURL
            let b64 = img.data;
            const commaIdx = b64.indexOf(',');
            if (b64.startsWith('data:') && commaIdx !== -1) b64 = b64.slice(commaIdx + 1);
            // also handle already-pure base64
            b64 = b64.trim();
            try {
              fs.writeFileSync(abs, Buffer.from(b64, 'base64'));
            } catch (writeErr) {
              console.error('save-trainings write falhou:', writeErr.message);
              continue;
            }
            img.file = rel;
            delete img.data;
            // ensure mimeType/filename are preserved
            if (!img.mimeType) img.mimeType = 'image/jpeg';
          }
        }
      }
    }
    // Delete requested files
    if (Array.isArray(deletedFiles)) {
      for (const rel of deletedFiles) {
        if (!rel || typeof rel !== 'string') continue;
        const abs = resolveDataPath(rel);
        if (abs && fs.existsSync(abs)) {
          try { fs.unlinkSync(abs); } catch (_) {}
        }
      }
    }
    fs.writeFileSync(getFilePath('trainings.json'), JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('save-trainings erro:', err);
    throw err;
  }
  try { auditTrainingChanges(beforeTrainings, data, 'painel'); } catch (_) {}
  if (serverSync) serverSync.scheduleSync();
  return true;
});
handle('delete-trainings-for-zap', (e, zapId) => {
  const zid = String(zapId);
  const all = loadTrainingsData();
  const list = all[zid] || [];
  // Delete image files
  for (const t of list) {
    for (const img of (t.images || [])) {
      if (img && img.file) {
        const abs = resolveDataPath(img.file);
        if (abs && fs.existsSync(abs)) { try { fs.unlinkSync(abs); } catch (_) {} }
      }
    }
  }
  // Remove a pasta inteira do zap (imagens/arquivos que sobraram)
  const zapDir = path.join(getDataDir(), 'trainings', zid);
  try { fs.rmSync(zapDir, { recursive: true, force: true }); } catch (_) {}
  delete all[zid];
  fs.writeFileSync(getFilePath('trainings.json'), JSON.stringify(all, null, 2));
  recordConfigChange(zid, `Treinamentos excluídos — ${list.length} item(ns).`, [{ field: 'trainings', label: 'Treinamentos', removed: list.length }], 'painel');
  if (serverSync) serverSync.scheduleSync();
  return true;
});

// ------------------------------------------------------------
// IPC - Sincronizacao com o servidor (painel unificado)
// ------------------------------------------------------------
function runGit(args, opts) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: opts && opts.cwd,
      timeout: (opts && opts.timeout) || 180000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' })
    }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || (err && err.message ? err.message : '')
      });
    });
  });
}

function serverConfigPublic() {
  const cfg = loadServerRepoConfig();
  const repoDir = resolveServerRepoDir();
  return {
    configured: !!(cfg && cfg.enabled !== false),
    enabled: !!serverMode,
    repoDir: repoDir || (cfg && cfg.dir) || null,
    repoUrl: cfg && cfg.repoUrl ? String(cfg.repoUrl) : '',
    hasToken: !!(cfg && cfg.token),
    found: !!repoDir,
    mode: serverMode ? 'server' : (serverModeRequested ? 'server-missing' : (isHeadless() ? 'headless' : 'local')),
    error: null
  };
}

handle('server-config-get', () => serverConfigPublic());

// ------------------------------------------------------------
// Conexao do Setup com o backend na VPS (modo cliente remoto)
// ------------------------------------------------------------
function normalizeRemoteUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  if (!value) throw new Error('informe o endereco do servidor');
  let parsed;
  try { parsed = new URL(value); } catch (_) { throw new Error('endereço inválido'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('use http:// ou https://');
  }
  return value;
}

async function probeRemoteServer(url) {
  const base = normalizeRemoteUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(base + '/health', { signal: controller.signal });
    const health = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`o servidor respondeu ${res.status}`);
    if (!health || health.ok !== true) throw new Error('resposta inesperada do servidor');
    return { ok: true, health, url: base };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('tempo esgotado ao testar o servidor');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

handle('remote-config-get', () => {
  const cfg = loadRemoteConfig();
  return {
    mode: isRemoteClientMode() ? 'remote' : 'local',
    enabled: isRemoteClientMode(),
    url: cfg ? cfg.url : String(process.env.LINK_API_URL || '').trim(),
    apiPrefix: cfg ? cfg.apiPrefix : String(process.env.LINK_API_PREFIX || '/api/v1'),
    savedAt: cfg ? cfg.savedAt : null
  };
});
handle('remote-config-test', async (e, url) => {
  try {
    const result = await probeRemoteServer(url);
    return { ok: true, url: result.url, health: result.health };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
handle('remote-config-save', (e, data) => {
  try {
    if (isServerRole()) {
      return { ok: false, error: 'Este processo é o servidor: ele não pode virar cliente de outro servidor.' };
    }
    const url = normalizeRemoteUrl(data && data.url);
    const cfg = {
      enabled: true,
      url,
      apiPrefix: String((data && data.apiPrefix) || '/api/v1'),
      savedAt: new Date().toISOString()
    };
    saveJsonAtomic(getFilePath('remote-server.json'), cfg);
    return { ok: true, ...cfg, requiresRestart: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
handle('remote-config-disable', () => {
  try {
    saveJsonAtomic(getFilePath('remote-server.json'), {
      enabled: false,
      disabledAt: new Date().toISOString()
    });
    return { ok: true, requiresRestart: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

handle('server-config-pick', async () => {
  try {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Escolha a pasta do repositorio de dados do servidor',
      properties: ['openDirectory']
    });
    if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { ok: false, canceled: true };
    }
    const dir = path.resolve(res.filePaths[0]);
    if (!looksLikeGitRepo(dir)) {
      return { ok: false, error: 'Essa pasta não é um clone do repositório de dados (não tem .git).' };
    }
    const previous = loadServerRepoConfig() || {};
    saveServerRepoConfig({
      enabled: true,
      dir,
      repoUrl: previous.repoUrl || '',
      token: previous.token || '',
      updatedAt: new Date().toISOString()
    });
    return { ok: true, repoDir: dir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

handle('server-config-clone', async (e, payload) => {
  payload = payload || {};
  const repoUrl = String(payload.repoUrl || '').trim();
  const token = String(payload.token || '').trim();
  if (!repoUrl) return { ok: false, error: 'Informe a URL do repositorio de dados.' };
  try {
    const dest = path.join(getDataDir(), 'server-repo');
    if (fs.existsSync(path.join(dest, '.git'))) {
      // Ja existe: atualiza e usa
      const fetch = await runGit(['fetch', '--depth=1', 'origin', 'main'], { cwd: dest });
      if (fetch.code !== 0) return { ok: false, error: (fetch.stderr || 'falha ao atualizar o clone').trim() };
    } else {
      if (fs.existsSync(dest)) {
        const entries = fs.readdirSync(dest);
        if (entries.length) return { ok: false, error: `A pasta ${dest} já existe e não está vazia.` };
      }
      fs.mkdirSync(dest, { recursive: true });
      const cloneUrl = serverRepoUrlWithToken(repoUrl, token);
      const clone = await runGit(['clone', '--depth=1', '--branch', 'main', cloneUrl, dest]);
      if (clone.code !== 0) {
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
        return { ok: false, error: (clone.stderr || 'git clone falhou').trim() };
      }
    }
    const previous = loadServerRepoConfig() || {};
    saveServerRepoConfig({
      enabled: true,
      dir: dest,
      repoUrl,
      token: token ? encryptServerToken(token) : (previous.token || ''),
      updatedAt: new Date().toISOString()
    });
    return { ok: true, repoDir: dest };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

handle('server-config-disable', () => {
  const cfg = loadServerRepoConfig() || {};
  saveServerRepoConfig(Object.assign({}, cfg, {
    enabled: false,
    updatedAt: new Date().toISOString()
  }));
  return { ok: true };
});

handle('server-relaunch', () => {
  try {
    app.relaunch();
    app.exit(0);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

handle('server-terminal-export', async () => {
  try {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Salvar log do servidor',
      defaultPath: `log-servidor-${new Date().toISOString().slice(0, 10)}.txt`,
      filters: [{ name: 'Texto', extensions: ['txt', 'log'] }]
    });
    if (!res || res.canceled || !res.filePath) return { ok: false, canceled: true };
    const text = terminalLog.map((entry) => {
      const ts = entry.ts ? new Date(entry.ts).toLocaleString('pt-BR') : '';
      return `${ts} [${entry.source || 'SERVIDOR'}] ${entry.msg || ''}`;
    }).join('\n');
    fs.writeFileSync(res.filePath, text + '\n', 'utf8');
    return { ok: true, filePath: res.filePath };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

handle('server-info', () => ({
  enabled: serverMode,
  dataDir: serverSync ? serverSync.dataDir : null,
  status: serverSync ? serverSync.getStatus() : { enabled: false, state: 'disabled' }
}));
handle('server-sync-now', () => (serverSync ? serverSync.syncNow() : { ok: false, disabled: true, error: 'sincronizacao desativada' }));
handle('server-sync-status', () => (serverSync ? serverSync.getStatus() : { enabled: false, state: 'disabled' }));
handle('server-delete-zap-session', (e, zapId) => {
  const id = String(zapId);
  // Sempre apaga a sessao local, mesmo sem server-sync (modo local)
  for (const suffix of ['', '.cache-keep']) {
    try {
      fs.rmSync(path.join(getDataDir(), 'sessions', id + suffix), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (_) {}
  }
  if (serverSync) return serverSync.deleteZapSession(id);
  return { ok: true, localOnly: true };
});
handle('server-status', () => {
  const base = serverSync ? serverSync.getBotStatus() : null;
  const errors = [];
  try {
    const logPath = getFilePath ? getFilePath('bot-status.json') : null;
    if (logPath && fs.existsSync(logPath)) {
      const s = JSON.parse(fs.readFileSync(logPath, 'utf8'));
      if (s.lastErrors && Array.isArray(s.lastErrors)) errors.push(...s.lastErrors.slice(-5));
    }
  } catch (_) {}
  return { ...(base || {}), errors, updatedAt: Date.now() };
});
handle('server-pairing-codes', () => (serverSync ? serverSync.getPairingCodes() : {}));

// Codigo de pareamento atual do servidor para a tela de conexao do painel.
handle('server-current-qr', async (e, zapId) => {
  if (!serverMode || !serverSync) return { ok: false, error: 'modo servidor inativo' };
  const id = String(zapId || '');
  const st = serverSync.getZapStatus(id) || {};
  let pairingCode = st.pairingCode || null;
  if (!pairingCode) {
    try {
      const codes = serverSync.getPairingCodes() || {};
      if (codes[id] && codes[id].code) pairingCode = String(codes[id].code);
    } catch (_) {}
  }
  return {
    ok: true,
    status: st.status || 'disconnected',
    pairingCode
  };
});

// Pede ao servidor 24h que pareie um zap por codigo. Grava o pedido no repo
// de dados (connect-requests.json); o container le, limpa a sessao antiga e
// publica o codigo em pairing-codes.json. No modo local, dispara o
// pareamento direto pelo whatsappManager.
async function requestServerPairing(zapId, phone) {
  const id = String(zapId || '');
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!id) return { ok: false, error: 'Zap inválido' };
  if (!cleanPhone) return { ok: false, error: 'informe o número do celular' };
  const requestedAt = Date.now();
  try {
    const zaps = loadZapsData();
    const z = Array.isArray(zaps) ? zaps.find((x) => String(x.id) === id) : null;
    if (z) {
      z.phone = cleanPhone;
      saveJsonAtomic(getFilePath('zaps.json'), zaps);
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (serverSync) {
    try {
      const reqPath = getFilePath('connect-requests.json');
      let reqs = {};
      try {
        const raw = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) reqs = raw;
      } catch (_) {}
      reqs[id] = { phone: cleanPhone, ts: requestedAt };
      saveJsonAtomic(reqPath, reqs);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    try {
      // A sincronização precisa ser feita em uma função async
      setTimeout(async () => {
        try { await serverSync.syncNow(); } catch (_) {}
      }, 0);
    } catch (_) {}
  } else {
    if (!whatsappManager || typeof whatsappManager.connectZap !== 'function') {
      return { ok: false, error: 'Gerenciador do WhatsApp indisponível.' };
    }
    const rememberPairingError = (error) => {
      whatsappManager.setPairingError(id, error && error.message ? error.message : error);
    };
    try {
      let timer;
      const connection = whatsappManager.connectZap(id, cleanPhone, 'pairing');
      const quickResult = await Promise.race([
        connection,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 5000); })
      ]);
      clearTimeout(timer);
      if (quickResult === false) return { ok: false, error: 'o WhatsApp nao ficou pronto a tempo' };
      if (quickResult && quickResult.status === 'readonly') return { ok: false, error: 'este Zap e gerenciado pelo servidor' };
      if (quickResult && quickResult.status === 'blocked') return { ok: false, error: quickResult.error || 'o Zap esta bloqueado' };
      if (quickResult && quickResult.status === 'billing_suspended') return { ok: false, error: 'o Zap esta suspenso por faturamento em atraso' };
      if (quickResult && quickResult.status === 'error') {
        rememberPairingError(quickResult.error || 'falha ao iniciar pareamento');
        return { ok: false, error: quickResult.error || 'falha ao iniciar pareamento' };
      }
      connection.then((result) => {
        if (result && result.status === 'error') rememberPairingError(result.error || 'falha ao iniciar pareamento');
      }).catch(rememberPairingError);
    } catch (err) {
      rememberPairingError(err);
      return { ok: false, error: err.message };
    }
  }
  return { ok: true, requestedAt };
}

handle('server-connect-zap', async (e, zapId, phone) => requestServerPairing(zapId, phone));

// ------------------------------------------------------------
// IPC - Painel "Gerenciar Servidor" (status, liga/desliga e terminal)
// ------------------------------------------------------------
function isServerPaused() {
  try {
    if (serverMode && serverSync) {
      if (serverSync.remoteStop) return true;
      return fs.existsSync(path.join(serverSync.dataDir, 'STOP'));
    }
    return !!(loadJsonFile('server-paused.json', {}) || {}).paused;
  } catch (_) {
    return false;
  }
}

function readConnectionStates() {
  if (serverMode && serverSync) {
    const bot = serverSync.getBotStatus();
    if (bot && Array.isArray(bot.zaps)) return bot.zaps;
    return [];
  }
  if (whatsappManager && typeof whatsappManager.listConnectionStates === 'function') {
    return whatsappManager.listConnectionStates();
  }
  return [];
}

function zapStatusLabel(status) {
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
  return map[status] || status || 'Desconhecido';
}

let vpsHealthCache = { at: 0, ok: null };
async function probeVpsHealth() {
  // Cache de 90s para o painel nao bombardear a VPS a cada poll.
  if (Date.now() - vpsHealthCache.at < 90000) return vpsHealthCache.ok;
  vpsHealthCache.at = Date.now();
  const base = (process.env.LINK_API_URL || '').trim()
    || (DEFAULT_REMOTE_SERVER.url + DEFAULT_REMOTE_SERVER.apiPrefix);
  if (!base) {
    vpsHealthCache.ok = null;
    return null;
  }
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/health`, {
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json' }
    });
    vpsHealthCache.ok = res.ok;
    return res.ok;
  } catch (_) {
    vpsHealthCache.ok = false;
    return false;
  }
}

async function getServerOverview() {
  const now = Date.now();
  const zaps = loadZapsData();
  const states = readConnectionStates();
  const stateById = new Map(states.map((s) => [String(s.id), s]));
  const enabledById = new Map();
  for (const z of zaps) {
    if (z && z.enabled !== false) enabledById.set(String(z.id), z);
  }
  // No modo servidor o bot-status.json e a fonte real: inclui Zaps que
  // existem no servidor mas ainda nao chegaram no zaps.json local.
  if (serverMode) {
    for (const st of states) {
      const id = String(st.id);
      if (!enabledById.has(id) && st.enabled !== false) {
        enabledById.set(id, { id: st.id, name: st.name || id, phone: st.phone || '' });
      }
    }
  }
  const enabledZaps = [...enabledById.values()];
  const RECENT_ERROR_MS = 24 * 60 * 60 * 1000;

  let connected = 0;
  let recentErrors = 0;
  let lastErrorAt = 0;
  for (const z of enabledZaps) {
    const id = String(z.id);
    const st = stateById.get(id) || {};
    if (st.status === 'ready') connected++;
    const errAt = Math.max(
      Number(z.lastErrorAt) || 0,
      Number(st.lastErrorAt) || 0,
      Number(zapErrors.get(id)) || 0
    );
    if (errAt > lastErrorAt) lastErrorAt = errAt;
    if (errAt && now - errAt < RECENT_ERROR_MS) recentErrors++;
  }
  if (lastServerError && lastServerError.at > lastErrorAt) lastErrorAt = lastServerError.at;

  const bot = serverMode && serverSync ? serverSync.getBotStatus() : null;
  const syncStatus = serverSync ? serverSync.getStatus() : null;
  const syncError = !!(syncStatus && syncStatus.state === 'error');
  const paused = isServerPaused();
  const remoteMissing = serverModeRequested && !serverMode && !isHeadless();
  const total = enabledZaps.length;
  const updatedAt = bot && bot.updatedAt ? bot.updatedAt : null;
  const remoteAge = updatedAt ? now - new Date(updatedAt).getTime() : Infinity;
  let uptime = serverMode && bot && bot.uptimeSeconds != null
    ? Number(bot.uptimeSeconds) || 0
    : Math.floor(process.uptime());
  // No modo servidor o status pode chegar com alguns minutos de atraso.
  // Soma o tempo desde a publicacao para o cronometro nao ficar defasado.
  if (serverMode && !paused && Number.isFinite(remoteAge) && remoteAge > 0) {
    uptime += Math.floor(remoteAge / 1000);
  }
  // Teste de saude da VPS: so faz sentido fora do proprio servidor.
  const vpsOnline = (serverModeRequested || serverMode) && !isServerRole()
    ? await probeVpsHealth()
    : null;

  let level = 'ok';
  let label = 'Funcionando';
  let hint = connected === total && total > 0 ? `${connected} de ${total} Zap(s) conectado(s)` : 'Servidor ativo';

  // Zap com sessao invalidada (deslogou/trocou de aparelho) ou pareamento que
  // falhou: so volta a funcionar depois de parear de novo = critico.
  const authBroken = enabledZaps.some((z) => {
    const st = stateById.get(String(z.id)) || {};
    return st.status === 'auth_failure' || st.status === 'pairing_error';
  });
  // Erros do log desde o ultimo boot da maquina: e o mesmo numero do badge.
  // O terminal e carregado do disco sob demanda; sem essa chamada, logo apos
  // um restart do servico a contagem viria 0 ate o primeiro evento novo.
  loadTerminalFromDisk();
  const resources = resourcesSnapshot();
  const bootMs = resources.systemBootAt ? new Date(resources.systemBootAt).getTime() : 0;
  const errorCount = terminalLog.filter((e) => {
    if (e.level !== 'error') return false;
    if (!bootMs) return true;
    try {
      const t = new Date(e.ts).getTime();
      return Number.isNaN(t) || t >= bootMs;
    } catch (_) { return true; }
  }).length;

  // Regras em ordem de gravidade (o painel mostra so a bolinha colorida):
  //  VERDE  = funcionando sem erros e com todos os Zaps prontos
  //  AMARELO = funcionando, mas com erros no log ou Zaps fora do ar
  //  VERMELHO = nao envia mensagens (desligado/sem contato/todos fora) ou
  //             erro critico que compromete algum Zap (sessao invalidada)
  if (remoteMissing) {
    level = 'bad';
    label = 'Sem conexão';
    hint = 'A pasta do repositório de dados não foi encontrada. Use "Conectar servidor" abaixo.';
  } else if (paused) {
    level = 'bad';
    label = 'Desligado';
    hint = vpsOnline === false
      ? 'O aplicativo está parado e a VPS não respondeu ao teste de saúde.'
      : 'O aplicativo está parado e não responde mensagens.';
  } else if (serverMode && !bot) {
    level = 'warn';
    label = 'Sem contato';
    hint = 'Aguardando o servidor publicar o primeiro status...';
  } else if (serverMode && Number.isFinite(remoteAge) && remoteAge > 10 * 60 * 1000) {
    level = 'bad';
    label = 'Sem contato';
    hint = `O servidor não publica status há ${Math.floor(remoteAge / 60000)} min - ele pode ter caido.`;
  } else if (vpsOnline === false) {
    level = 'bad';
    label = 'Sem contato';
    hint = 'A VPS não respondeu ao teste de saúde — as mensagens não estão saindo.';
  } else if (authBroken) {
    level = 'bad';
    label = 'Zap comprometido';
    hint = 'Pelo menos um Zap está com falha de autenticação — faça o pareamento novamente para voltar a responder.';
  } else if (total > 0 && connected === 0) {
    level = 'bad';
    label = 'Zaps desconectados';
    hint = 'Nenhum Zap está pronto — o servidor não envia mensagens.';
  } else if (errorCount > 0 || recentErrors || syncError) {
    level = 'warn';
    label = 'Com erros';
    hint = errorCount > 0
      ? `${errorCount} ${errorCount === 1 ? 'erro' : 'erros'} no log desde o último reinício`
      : (recentErrors
        ? `${recentErrors} Zaps com erro recente`
        : 'Falha na sincronização com o servidor');
  } else if (total === 0) {
    level = 'warn';
    label = 'Funcionando';
    hint = 'Nenhum Zap configurado ainda — adicione um Zap para o servidor começar a responder.';
  } else if (connected < total) {
    level = 'warn';
    label = 'Com erros';
    hint = `${connected} de ${total} Zaps conectados — conecte os que faltam.`;
  }

  const errorEntries = terminalLog.slice().reverse()
    .filter((e) => e.level === 'error')
    .slice(0, 5);

  return {
    running: !paused && !remoteMissing,
    paused,
    configured: serverModeRequested,
    remoteMissing,
    level,
    label,
    hint,
    vpsOnline,
    mode: serverMode ? 'Servidor 24h' : (remoteMissing ? 'Servidor 24h (sem conexão)' : (isHeadless() ? 'Servidor local' : 'Este PC')),
    serverMode,
    headless: isHeadless(),
    uptime: paused ? 0 : uptime,
    // Tempo real da maquina ligada (zera so quando a VPS reinicia de verdade)
    // e o instante do boot: referencia para contar os erros "daqui pra frente".
    systemUptime: resources.systemUptimeSeconds || 0,
    systemBootAt: resources.systemBootAt || null,
    // Erros do log desde o boot (mesma janela do badge no painel).
    errorCount,
    connected: paused ? 0 : connected,
    total,
    recentErrors,
    updatedAt,
    lastUpdateAt: updatedAt,
    remoteAgeSec: Number.isFinite(remoteAge) ? Math.floor(remoteAge / 1000) : null,
    lastSyncAt: syncStatus ? syncStatus.lastSyncAt : null,
    lastErrorAt: lastErrorAt || null,
    lastError: lastServerError ? lastServerError.msg : null,
    errors: errorEntries,
    sync: syncStatus,
    // Resumo do motor de transcricao local. `null` quando o servico nem foi
    // inicializado neste processo (modo API puro): o painel omite a linha.
    transcription: sttSystem ? sttSystem.manager.stats() : null,
    // RAM/swap/disco do servidor (na VPS: os numeros reais da maquina).
    resources,
    zaps: enabledZaps.map((z) => {
      const st = stateById.get(String(z.id)) || {};
      return {
        id: z.id,
        name: z.name || String(z.id),
        phone: z.phone || '',
        status: paused ? 'disconnected' : (st.status || 'disconnected')
      };
    })
  };
}

async function setServerRunning(running) {
  const want = !!running;
  if (serverModeRequested && !serverMode && !isHeadless()) {
    return { ok: false, error: 'Repositório do servidor não encontrado. Reconecte a pasta em Gerenciar Servidor.' };
  }
  if (serverMode && serverSync) {
    try {
      const result = await serverSync.setServerRunning(want);
      if (result && result.ok) {
        appendServerTerminalEntry({
          level: 'success',
          source: 'PAINEL',
          msg: want
            ? 'Servidor ligado pelo painel. A execução será retomada em até 15 minutos.'
            : 'Servidor desligado pelo painel. O aplicativo será parado em até 1 minuto.'
        });
      } else {
        appendServerTerminalEntry({
          level: 'error',
          source: 'PAINEL',
          msg: `Falha ao ${want ? 'ligar' : 'desligar'} o servidor: ${(result && result.error) || 'erro desconhecido'}`
        });
      }
      // Notifica todas as janelas para atualizar o painel imediatamente
      coreEvents.emit('server-power-updated', { running: want, paused: isServerPaused() });
      const { BrowserWindow } = require('electron');
      BrowserWindow.getAllWindows().forEach(w => {
        if (!w.isDestroyed()) w.webContents.send('server-power-updated', { running: want, paused: isServerPaused() });
      });
      return result;
    } catch (e) {
      appendServerTerminalEntry({
        level: 'error',
        source: 'PAINEL',
        msg: `Falha ao ${want ? 'ligar' : 'desligar'} o servidor: ${e.message}`
      });
      return { ok: false, error: e.message };
    }
  }

  try {
    ensureDataDir();
    const file = getFilePath('server-paused.json');
    fs.writeFileSync(file, JSON.stringify({ paused: !want, at: new Date().toISOString() }, null, 2));
  } catch (e) {
    appendServerTerminalEntry({ level: 'error', source: 'PAINEL', msg: `Falha ao gravar estado do servidor: ${e.message}` });
    return { ok: false, error: e.message };
  }

  if (want) {
    appendServerTerminalEntry({ level: 'success', source: 'PAINEL', msg: 'Servidor ligado pelo painel. Reconectando Zaps...' });
    autoConnectSavedSessions();
  } else {
    appendServerTerminalEntry({ level: 'success', source: 'PAINEL', msg: 'Servidor desligado pelo painel. Desconectando Zaps...' });
    try {
      if (whatsappManager && typeof whatsappManager.disconnectAll === 'function') {
        await whatsappManager.disconnectAll();
      }
    } catch (e) {
      appendServerTerminalEntry({ level: 'error', source: 'PAINEL', msg: `Erro ao desconectar Zaps: ${e.message}` });
    }
  }
  return { ok: true, running: want };
}

function findZapByQuery(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  const digits = q.replace(/\D/g, '');
  const zaps = loadZapsData();
  return zaps.find((z) => {
    if (String(z.id) === q) return true;
    if ((String(z.name || '')).toLowerCase() === q) return true;
    if ((String(z.name || '')).toLowerCase().includes(q)) return true;
    const phone = String(z.phone || '').replace(/\D/g, '');
    return digits && phone && (phone === digits || phone.includes(digits));
  }) || null;
}

async function runServerCommand(text) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, saida: '' };
  appendServerTerminalEntry({ level: 'command', source: 'VOCE', msg: raw });

  const parts = raw.split(/\s+/);
  const cmd = String(parts.shift() || '').toLowerCase();
  const arg = parts.join(' ').trim();
  const lines = [];
  const out = (level, msg) => {
    lines.push(String(msg || ''));
    appendServerTerminalEntry({ level, source: 'PAINEL', msg });
  };

  switch (cmd) {
    case 'ajuda':
    case 'help':
    case '?':
      out('info', 'Comandos disponíveis:');
      out('info', '  status                 - estado do servidor em resumo');
      out('info', '  zaps                   - lista os Zaps e os status');
      out('info', '  ligar                  - liga o servidor/bot');
      out('info', '  desligar               - desliga o servidor/bot');
      out('info', '  conectar <zap>         - conecta um Zap');
      out('info', '  desconectar <zap>      - desconecta um Zap');
      out('info', '  sincronizar            - sincroniza as configurações agora');
      out('info', '  exec <comando shell>   - executa um comando NA VPS (ex: exec uptime)');
      out('info', '  limpar                 - limpa o terminal');
      out('info', '  ping                   - testa o terminal');
      break;

    case 'status': {
      const o = await getServerOverview();
      out(o.level === 'bad' ? 'error' : (o.level === 'warn' ? 'warn' : 'success'), `${o.label} - ${o.hint}`);
      out('info', `Modo: ${o.mode} | Uptime: ${Math.floor(o.uptime / 60)} min`);
      out('info', `Zaps conectados: ${o.connected}/${o.total}`);
      if (o.vpsOnline === false) out('error', 'A VPS não respondeu ao teste de saúde.');
      if (o.paused) out('warn', 'O aplicativo está desligado. Use "ligar" para retomar.');
      break;
    }

    case 'zaps':
    case 'listar': {
      const o = await getServerOverview();
      if (!o.zaps.length) {
        out('info', 'Nenhum Zap configurado.');
      } else {
        for (const z of o.zaps) {
          const level = z.status === 'ready' ? 'success' : (['auth_failure', 'pairing_error'].includes(z.status) ? 'error' : 'info');
          out(level, `- ${z.name}${z.phone ? ` (${z.phone})` : ''}: ${zapStatusLabel(z.status)}`);
        }
      }
      break;
    }

    case 'ligar':
    case 'start':
    case 'on': {
      const r = await setServerRunning(true);
      if (r && r.ok === false) out('error', `Não foi possível ligar: ${r.error || 'erro desconhecido'}`);
      else out('success', 'Bot ligado. A VPS retoma a execucao em alguns minutos.');
      break;
    }

    case 'desligar':
    case 'stop':
    case 'off': {
      const r = await setServerRunning(false);
      if (r && r.ok === false) out('error', `Não foi possível desligar: ${r.error || 'erro desconhecido'}`);
      else out('warn', 'Aplicativo desligado. A VPS para a execução em até 1 minuto.');
      break;
    }

    case 'conectar':
    case 'connect': {
      if (serverMode) {
        const zap = findZapByQuery(arg);
        if (!zap) {
          out('error', arg ? `Zap não encontrado: ${arg}` : 'Informe o nome, número ou ID do Zap. Ex.: conectar Meu Zap');
          break;
        }
        out('info', `Pedindo pareamento do Zap ${zap.name || zap.id} ao servidor 24h...`);
        try {
          const req = await requestServerPairing(String(zap.id), String(zap.phone || ''));
          if (req && req.ok === false) out('error', `Falha ao pedir pareamento: ${req.error}`);
          else out('success', `Pedido enviado. O codigo aparecera no painel do Zap em instantes.`);
        } catch (e) {
          out('error', `Falha ao pedir pareamento: ${e.message}`);
        }
        break;
      }
      if (isServerPaused()) {
        out('warn', 'O servidor esta desligado. Use "ligar" antes de conectar um Zap.');
        break;
      }
      const zap = findZapByQuery(arg);
      if (!zap) {
        out('error', arg ? `Zap não encontrado: ${arg}` : 'Informe o nome, número ou ID do Zap. Ex.: conectar Meu Zap');
        break;
      }
      if (!whatsappManager) {
        out('error', 'Gerenciador do WhatsApp indisponível.');
        break;
      }
      out('info', `Conectando Zap ${zap.name || zap.id}...`);
      try {
        await whatsappManager.connectZap(String(zap.id), String(zap.phone || ''), 'pairing');
      } catch (e) {
        out('error', `Falha ao conectar ${zap.name || zap.id}: ${e.message}`);
      }
      break;
    }

    case 'desconectar':
    case 'disconnect': {
      if (serverMode) {
        out('warn', 'No modo servidor 24h a desconexao e feita pelo proprio servidor. Use o botao Desconectar no painel do Zap.');
        break;
      }
      const zap = findZapByQuery(arg);
      if (!zap) {
        out('error', arg ? `Zap não encontrado: ${arg}` : 'Informe o nome, número ou ID do Zap. Ex.: desconectar Meu Zap');
        break;
      }
      if (!whatsappManager) {
        out('error', 'Gerenciador do WhatsApp indisponível.');
        break;
      }
      out('info', `Desconectando Zap ${zap.name || zap.id}...`);
      try {
        await whatsappManager.disconnectZap(String(zap.id), 'comando do painel');
      } catch (e) {
        out('error', `Falha ao desconectar ${zap.name || zap.id}: ${e.message}`);
      }
      break;
    }

    case 'exec':
    case 'sh': {
      if (!arg) {
        out('error', 'Informe o comando. Ex.: exec uptime');
        break;
      }
      if (/\r|\n/.test(arg)) {
        out('error', 'Comando inválido (quebra de linha).');
        break;
      }
      if (isServerRole()) {
        // Rodando NA VPS (backend/bot): executa de verdade aqui.
        out('info', `Executando na VPS: ${arg}`);
        const r = await execOnServer(arg);
        if (r.ok) {
          for (const ln of r.saida.split('\n')) out('success', ln);
        } else {
          out('error', r.error || 'Falha ao executar.');
        }
      } else if (serverMode && serverSync) {
        // App do PC em modo servidor: envia o comando para a VPS pelo repo.
        try {
          const pushed = await serverSync.pushExecCommand(arg);
          out('info', pushed && pushed.ok
            ? `Comando enviado para a VPS (id ${pushed.id}). A saida aparece aqui quando a VPS executar (pode levar 1-2 min).`
            : `Falha ao enviar comando para a VPS: ${(pushed && pushed.error) || 'erro desconhecido'}`);
        } catch (e) {
          out('error', `Falha ao enviar comando para a VPS: ${e.message}`);
        }
      } else {
        out('warn', 'Sem canal para a VPS (repositório do servidor não encontrado). O comando NÃO será executado na VPS.');
      }
      break;
    }

    case 'sincronizar':
    case 'sync': {
      if (!serverSync) {
        out('warn', 'Sincronização indisponível neste modo (servidor local).');
        break;
      }
      out('info', 'Sincronizando configurações...');
      try {
        const r = await serverSync.syncNow();
        out(r && r.ok ? 'success' : 'error', r && r.ok
          ? `Sincronizacao concluida${r.unchanged ? ' (sem alteracoes)' : ''}.`
          : `Falha na sincronizacao: ${(r && r.error) || 'erro desconhecido'}`);
      } catch (e) {
        out('error', `Falha na sincronizacao: ${e.message}`);
      }
      break;
    }

    case 'limpar':
    case 'clear':
      clearServerTerminal();
      break;

    case 'ping':
      out('success', 'pong');
      break;

    default:
      out('error', `Comando desconhecido: ${cmd}. Digite "ajuda" para ver os comandos.`);
  }
  return { ok: true, saida: lines.join('\n') };
}

// Executa um comando shell na VPS (usado pelo comando "exec" do painel).
function execOnServer(command) {
  return new Promise((resolve) => {
    try {
      execFile('bash', ['-lc', String(command)], {
        timeout: 90000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: false
      }, (err, stdout, stderr) => {
        const outText = String(stdout || '');
        const errText = String(stderr || '');
        const saida = (outText + (errText ? (outText ? '\n' : '') + errText : '')).trim().slice(0, 4000);
        if (err) {
          resolve({ ok: false, error: (err.message || String(err)).slice(0, 300), saida: saida.slice(0, 1500) });
        } else {
          resolve({ ok: true, saida: saida || '(sem saida)' });
        }
      });
    } catch (e) {
      resolve({ ok: false, error: e.message || String(e) });
    }
  });
}

// ------------------------------------------------------------
// Executor de comandos do painel no backend 24h da VPS
// ------------------------------------------------------------
// O painel do PC envia comandos criando server-cmds/<id>.json no repo de
// dados. O backend (LINK_ROLE=server) pega esses arquivos, executa, apaga e
// publica a saida no server-terminal.jsonl. No mesmo ciclo ele sincroniza o
// terminal, bot-status.json e pairing-codes.json locais para o repo, para o
// painel mostrar dados reais e o log nunca sumir.
let serverExecPollRunning = false;
let serverExecLastFlush = 0;

function serverExecRunGit(args, env) {
  return new Promise((resolve) => {
    try {
      execFile('git', args, {
        timeout: 30000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: false,
        env: env || process.env
      }, (err, stdout, stderr) => {
        resolve({ code: err ? ((err && err.code) || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (e) {
      resolve({ code: 1, stdout: '', stderr: e.message || String(e) });
    }
  });
}

// Junta as entradas locais do terminal com as do origin (dedup por chave).
// Nunca remove linhas do origin - so acrescenta as novas do backend.
async function serverExecMergedTerminal() {
  let originLines = '';
  const shown = await serverExecRunGit(['show', 'origin/main:server-terminal.jsonl']);
  if (shown.code === 0) originLines = shown.stdout;
  const seen = new Set();
  for (const line of originLines.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && e.msg) seen.add(terminalEntryKey(e));
    } catch (_) { /* linha corrompida */ }
  }
  let localText = '';
  try { localText = fs.readFileSync(terminalFilePath(), 'utf8'); } catch (_) {}
  const merged = originLines ? [originLines.replace(/\r?\n$/, '')] : [];
  let added = 0;
  for (const line of localText.split(/\r?\n/)) {
    if (!line.trim() || added >= 3000) continue;
    let key = null;
    try {
      const e = JSON.parse(line);
      if (e && e.msg) key = terminalEntryKey(e);
    } catch (_) {}
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(line);
    added++;
  }
  return { text: merged.join('\n') + '\n', added };
}

// Commita sobre origin/main com um index temporario (nunca toca o working
// tree). removeCmdFile: server-cmds/<arquivo> a apagar. extraFiles: arquivos
// locais incluidos somente se o blob mudou em relacao ao origin.
async function serverExecCommit(dataDir, { removeCmdFile, mergeTerminal, extraFiles, note }) {
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'zap-exec-'));
  const indexFile = path.join(tmpDir, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const fetch = await serverExecRunGit(['fetch', '--quiet', 'origin', 'main'], { cwd: dataDir });
      if (fetch.code !== 0) return false;
      const head = await serverExecRunGit(['rev-parse', 'origin/main'], { cwd: dataDir });
      const headSha = head.stdout.trim();
      if (head.code !== 0 || !headSha) return false;

      let r = await serverExecRunGit(['read-tree', 'origin/main'], { cwd: dataDir, env });
      if (r.code !== 0) return false;
      let changed = false;

      if (mergeTerminal) {
        const merged = await serverExecMergedTerminal();
        if (merged.added > 0) {
          const tmpFile = path.join(tmpDir, 'terminal.jsonl');
          fs.writeFileSync(tmpFile, merged.text);
          const blob = await serverExecRunGit(['hash-object', '-w', tmpFile], { cwd: dataDir });
          const sha = blob.stdout.trim();
          if (blob.code === 0 && sha) {
            r = await serverExecRunGit(['update-index', '--add', '--cacheinfo', `100644,${sha},server-terminal.jsonl`], { cwd: dataDir, env });
            if (r.code === 0) changed = true;
          }
        }
      }

      if (extraFiles && extraFiles.length) {
        for (const f of extraFiles) {
          if (!fs.existsSync(f.localPath)) continue;
          const blob = await serverExecRunGit(['hash-object', '-w', f.localPath], { cwd: dataDir });
          const sha = blob.stdout.trim();
          if (blob.code !== 0 || !sha) continue;
          const cur = await serverExecRunGit(['rev-parse', `origin/main:${f.name}`], { cwd: dataDir });
          if (cur.code === 0 && cur.stdout.trim() === sha) continue;
          r = await serverExecRunGit(['update-index', '--add', '--cacheinfo', `100644,${sha},${f.name}`], { cwd: dataDir, env });
          if (r.code === 0) changed = true;
        }
      }

      if (removeCmdFile) {
        const has = await serverExecRunGit(['cat-file', '-e', `origin/main:server-cmds/${removeCmdFile}`], { cwd: dataDir });
        if (has.code === 0) {
          r = await serverExecRunGit(['update-index', '--force-remove', `server-cmds/${removeCmdFile}`], { cwd: dataDir, env });
          if (r.code === 0) changed = true;
        }
      }

      if (!changed) return true;

      const tree = await serverExecRunGit(['write-tree'], { cwd: dataDir, env });
      const treeSha = tree.stdout.trim();
      if (tree.code !== 0 || !treeSha) return false;

      const commit = await serverExecRunGit([
        '-c', 'user.name=Link no WhatsApp',
        '-c', 'user.email=link@localhost',
        'commit-tree', treeSha, '-p', headSha, '-m', note || 'exec: sync do servidor'
      ], { cwd: dataDir });
      const commitSha = commit.stdout.trim();
      if (commit.code !== 0 || !commitSha) return false;

      const push = await serverExecRunGit(['push', 'origin', `${commitSha}:main`], { cwd: dataDir });
      if (push.code === 0) return true;
    }
    return false;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function serverExecHandleCommand(dataDir, file) {
  const show = await serverExecRunGit(['show', `origin/main:server-cmds/${file}`], { cwd: dataDir });
  if (show.code !== 0) return;
  let cmd = null;
  try { cmd = JSON.parse(show.stdout); } catch (_) { cmd = null; }
  if (!cmd || typeof cmd.command !== 'string' || !cmd.command.trim()) {
    await serverExecCommit(dataDir, { removeCmdFile: file, note: `exec: comando invalido removido (${file})` });
    return;
  }
  if (cmd.ts && Date.now() - Number(cmd.ts) > 30 * 60 * 1000) {
    console.log(`[EXEC] comando expirado ignorado (${file})`);
    await serverExecCommit(dataDir, { removeCmdFile: file, mergeTerminal: true, note: `exec: comando expirado ignorado (${file})` });
    return;
  }
  console.log(`[EXEC] executando #${cmd.id || file}: ${cmd.command}`);
  appendServerTerminalEntry({ level: 'info', source: 'EXEC', msg: `$ ${cmd.command}` });
  const res = await execOnServer(cmd.command);
  const out = String(res.saida || '');
  for (const line of out.split(/\r?\n/)) {
    if (line.trim()) appendServerTerminalEntry({ level: res.ok ? 'info' : 'error', source: 'EXEC', msg: line });
  }
  if (!res.ok && res.error) {
    appendServerTerminalEntry({ level: 'error', source: 'EXEC', msg: res.error });
  }
  await serverExecCommit(dataDir, { removeCmdFile: file, mergeTerminal: true, note: `exec: concluido (${file})` });
}

async function pollServerExecCommands() {
  if (serverExecPollRunning) return;
  serverExecPollRunning = true;
  try {
    const dataDir = ensureDataDir();
    if (!fs.existsSync(path.join(dataDir, '.git'))) return;
    const fetch = await serverExecRunGit(['fetch', '--quiet', 'origin', 'main'], { cwd: dataDir });
    if (fetch.code !== 0) return;

    // Comandos enviados pelo painel do PC (no maximo 3 por ciclo)
    const list = await serverExecRunGit(['ls-tree', '--name-only', 'origin/main:server-cmds/'], { cwd: dataDir });
    if (list.code === 0) {
      const files = list.stdout.split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => /\.json$/.test(s))
        .slice(0, 3);
      for (const file of files) await serverExecHandleCommand(dataDir, file);
    }

    // Flush periodico: terminal + status + pairing para o repo (dados reais)
    const now = Date.now();
    if (now - serverExecLastFlush >= 60000) {
      serverExecLastFlush = now;
      const extra = [
        { name: 'bot-status.json', localPath: getFilePath('bot-status.json') },
        { name: 'pairing-codes.json', localPath: getFilePath('pairing-codes.json') }
      ];
      try {
        for (const n of fs.readdirSync(dataDir).filter((x) => /^qr-.*\.png$/.test(x)).slice(0, 20)) {
          extra.push({ name: n, localPath: path.join(dataDir, n) });
        }
      } catch (_) {}
      await serverExecCommit(dataDir, { mergeTerminal: true, extraFiles: extra, note: 'exec: sync automatico do servidor' });
    }
  } catch (_) {
    // silencioso: nao deixa o loop de execucao derrubar o backend
  } finally {
    serverExecPollRunning = false;
  }
}

handle('server-overview', () => getServerOverview());
handle('server-power', (e, running) => setServerRunning(!!running));

// ------------------------------------------------------------
// Reiniciar a VPS
// ------------------------------------------------------------
// Roda um script root-only (/usr/local/sbin/link-reboot) liberado no sudoers
// pelo install.sh. O backend roda como usuario comum: sem essa regra o
// comando falharia pedindo senha.
const VPS_REBOOT_HELPER = '/usr/local/sbin/link-reboot';

function runQuiet(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      resolve(code);
    };
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        finish(-1);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      child.on('error', () => { clearTimeout(timer); finish(-1); });
      child.on('exit', (code) => { clearTimeout(timer); finish(code == null ? -1 : code); });
    } catch (_) {
      finish(-1);
    }
  });
}

async function restartVps() {
  if (!isHeadless() && !isServerRole()) {
    return { ok: false, error: 'Reiniciar a VPS só funciona no servidor 24h.' };
  }
  if (process.platform === 'win32') {
    return { ok: false, error: 'Reiniciar a VPS só funciona no servidor Linux.' };
  }
  // Testa a permissao antes: "sudo -n -l <cmd>" sai 0 quando o usuario pode
  // rodar o comando sem senha.
  const allowed = await runQuiet('sudo', ['-n', '-l', VPS_REBOOT_HELPER], 6000);
  if (allowed !== 0) {
    appendServerTerminalEntry({
      level: 'error',
      source: 'PAINEL',
      msg: `Sem permissao para reiniciar: falta a regra de sudo para ${VPS_REBOOT_HELPER}. Rode scripts/install.sh na VPS.`
    });
    return { ok: false, error: 'O servidor não tem permissão para reiniciar. Execute scripts/install.sh na VPS.' };
  }
  appendServerTerminalEntry({
    level: 'warn',
    source: 'PAINEL',
    msg: 'Reinicio da VPS solicitado pelo painel. O servidor volta sozinho em cerca de 1 minuto.'
  });
  // Dispara depois de responder: o cliente precisa receber o "ok" antes de a
  // maquina cair.
  setTimeout(() => {
    try {
      const child = spawn('sudo', ['-n', VPS_REBOOT_HELPER], { stdio: 'ignore', detached: true });
      child.on('error', (err) => {
        appendServerTerminalEntry({
          level: 'error',
          source: 'PAINEL',
          msg: `Falha ao reiniciar a VPS: ${err.message}`
        });
      });
      if (typeof child.unref === 'function') child.unref();
    } catch (err) {
      appendServerTerminalEntry({
        level: 'error',
        source: 'PAINEL',
        msg: `Falha ao reiniciar a VPS: ${err.message}`
      });
    }
  }, 600);
  return { ok: true, restarting: true };
}

async function restartFixedService(helper, label) {
  if (!isHeadless() && !isServerRole()) {
    return { ok: false, error: `${label} so funciona no servidor 24h.` };
  }
  if (process.platform === 'win32') {
    return { ok: false, error: `${label} so funciona no servidor Linux.` };
  }
  const allowed = await runQuiet('sudo', ['-n', '-l', helper], 6000);
  if (allowed !== 0) {
    appendServerTerminalEntry({
      level: 'error',
      source: 'AGENTE',
      msg: `${label} bloqueado: falta a regra de sudo para ${helper}. Rode scripts/install.sh na VPS.`
    });
    return { ok: false, error: `Sem permissao para ${label.toLowerCase()}. Execute scripts/install.sh na VPS.` };
  }
  appendServerTerminalEntry({ level: 'warn', source: 'AGENTE', msg: `${label} solicitado pelo agente.` });
  setTimeout(() => {
    try {
      const child = spawn('sudo', ['-n', helper], { stdio: 'ignore', detached: true });
      child.on('error', (error) => appendServerTerminalEntry({ level: 'error', source: 'AGENTE', msg: `Falha em ${label}: ${error.message}` }));
      if (typeof child.unref === 'function') child.unref();
    } catch (error) {
      appendServerTerminalEntry({ level: 'error', source: 'AGENTE', msg: `Falha em ${label}: ${error.message}` });
    }
  }, 600);
  return { ok: true, restarting: true, message: `${label} iniciado. A conexao pode cair por alguns segundos.` };
}

async function restartBackendService() {
  return restartFixedService('/usr/local/sbin/link-restart-service', 'Reinicio do backend');
}

async function restartTranscriptionService() {
  return restartFixedService('/usr/local/sbin/link-restart-stt', 'Reinicio da transcricao');
}

handle('server-restart', () => restartVps());

handle('zap-block-all-existing', (e, zapRef) => {
  try {
    if (!appAgent) return { ok: false, error: 'Agente ainda nao inicializado.' };
    return appAgent.agentAction({ action: 'block_all_existing', zap: zapRef, userConfirmed: true });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
handle('server-terminal-logs', () => {
  loadTerminalFromDisk();
  return terminalLog.slice(-TERMINAL_MAX_LINES);
});
handle('server-terminal-clear', () => {
  clearServerTerminal();
  return { ok: true };
});
handle('server-command', (e, text) => runServerCommand(text));

// Fachada para o backend: acesso ao estado vivo + superficie de comandos.
function getRuntime() {
  return {
    ready,
    paths: corePaths,
    events: coreEvents,
    typing: typingService,
    invoke: invokeCommand,
    hasCommand,
    listCommands,
    getWhatsapp: () => whatsappManager,
    getAiResponder: () => aiResponder,
    getConversationStore: () => conversationStore,
    getAutoMessage: () => autoMessage,
    getAppAgent: () => appAgent,
    loadZapsData,
    loadProvidersData,
    loadTrainingsData,
    buildStatusState,
    getLogRing,
    getBillingForZap,
    checkBillingActive,
    setServerRunning,
    getServerOverview,
    isServerPaused,
    persistBotStatus,
    runServerCommand,
    encryptProviderKey,
    decryptProviderKey,
    decryptAllProvidersKeys,
    encryptAllProvidersKeys,
    serverConfigPublic,
    loadServerRepoConfig,
    saveServerRepoConfig,
    isHeadless,
    isRemoteClientMode
  };
}

module.exports = {
  ready,
  getRuntime,
  invokeCommand,
  hasCommand,
  listCommands,
  getDataDir,
  getFilePath,
  ensureDataDir,
  isHeadless,
  isRemoteClientMode,
  buildStatusState,
  startStatusServer,
  getStatusServer,
  getLogRing,
  autoConnectSavedSessions,
  getAutoMessage: () => autoMessage,
  // Testes de seguranca de configuracao
  reconcileServerZapsOnce,
  snapshotServerZaps,
  isConfigUnsafe,
  validateZapsPayload
};
