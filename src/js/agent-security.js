'use strict';

const SENSITIVE_KEY = /(api[-_]?key|token|password|passphrase|secret|authorization|signature|data[-_]?url|base64|private[-_]?key)/i;
const MAX_DEPTH = 6;
const MAX_ITEMS = 100;

function redactText(value, maxString) {
  let text = String(value);
  text = text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[CHAVE PRIVADA REDIGIDA]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[JWT REDIGIDO]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDIGIDO]');
  text = text.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, '[SEGREDO REDIGIDO]');
  text = text.replace(/data:[^,\s;]+;base64,[A-Za-z0-9+/=]+/gi, '[DADOS BASE64 REDIGIDOS]');
  text = text.replace(/(["']?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|passphrase|secret|authorization|signature)["']?\s*[:=]\s*["']?)[^"'\s,&}]+/gi, '$1[REDIGIDO]');
  text = text.replace(/([?&](?:key|api_key|apikey|access_token|refresh_token|token|auth|authorization|password|passphrase|secret|signature|sig)=)[^&\s]+/gi, '$1[REDIGIDO]');
  text = text.replace(/\b((?:ADMIN_PASSWORD|JWT_SECRET|BACKUP_PASSPHRASE|API_KEY|[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSPHRASE))\s*=\s*)[^\s]+/gi, '$1[REDIGIDO]');
  text = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[CREDENCIAL REDIGIDA]@');
  const limit = Math.max(200, Number(maxString) || 4000);
  return text.length > limit ? `${text.slice(0, limit)}… [texto truncado]` : text;
}

function redactSecrets(value, options = {}, seen = new WeakSet()) {
  const maxString = options.maxString;
  const depth = Number(options.depth) || 0;
  if (depth > MAX_DEPTH) return '[PROFUNDIDADE MAXIMA]';
  const childOptions = { ...options, depth: depth + 1 };
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value, maxString);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Error) return redactText(value.message, maxString);
  if (typeof value !== 'object') return String(value).slice(0, 500);
  if (seen.has(value)) return '[OBJETO CIRCULAR]';
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.slice(0, MAX_ITEMS).map(item => redactSecrets(item, childOptions, seen));
    if (value.length > MAX_ITEMS) out.push(`… +${value.length - MAX_ITEMS} itens`);
  } else {
    out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? '[REDIGIDO]' : redactSecrets(item, childOptions, seen);
    }
  }
  seen.delete(value);
  return out;
}

const TOOL_RISK = Object.freeze({
  list_zaps: 'read',
  add_zap: 'write',
  update_zap: 'write',
  delete_zap: 'destructive',
  block_contact: 'write',
  unblock_contact: 'write',
  list_blocked: 'read',
  block_all_existing: 'destructive',
  add_training: 'write',
  list_trainings: 'read',
  delete_training: 'destructive',
  send_message: 'external',
  get_stats: 'read',
  search_contacts: 'read',
  server_status: 'read',
  server_command: 'read',
  restart_server: 'restart',
  restart_vps: 'restart',
  restart_backend_service: 'restart',
  pairing_code: 'write',
  system_health_report: 'read',
  diagnose_server: 'read',
  server_resources: 'read',
  upgrade_assessment: 'read',
  recent_server_errors: 'read',
  server_log_summary: 'read',
  zap_health: 'read',
  zap_log_summary: 'read',
  audio_health: 'read',
  provider_health: 'read',
  backup_health: 'read',
  config_health: 'read',
  connectivity_health: 'read',
  whatsapp_sessions: 'read',
  safe_repair_plan: 'read',
  explain_error: 'read',
  reconnect_zap: 'repair',
  reconnect_all_zaps: 'repair',
  retry_failed_audio: 'repair',
  sync_server_config: 'repair',
  restart_transcription_service: 'repair',
  resume_server: 'operate',
  pause_server: 'operate',
  billing_monthly_summary: 'read',
  billing_overdue: 'read',
  billing_upcoming: 'read',
  billing_payment_history: 'read',
  billing_zap_detail: 'read'
});

const EXPLICIT_RULES = {
  delete_zap: /(?:apag|exclu|remov)[\w\s]{0,30}zap/i,
  delete_training: /(?:apag|exclu|remov)[\w\s]{0,40}treinamento/i,
  block_all_existing: /bloque[\w\s]{0,30}(?:todos|todas|todo)/i,
  send_message: /(?:envi(?:e|ar)|mand(?:e|ar)|manda|envie)\b/i,
  restart_server: /reinici[\w\s]{0,30}(?:vps|servidor|maquina)/i,
  restart_vps: /reinici[\w\s]{0,30}(?:vps|servidor|maquina)/i,
  restart_backend_service: /reinici[\w\s]{0,30}(?:backend|servico|api)/i,
  pause_server: /(?:deslig|paus|parar)[\w\s]{0,30}(?:bot|servidor|vps)/i,
  resume_server: /(?:ligar|retom|resum)[\w\s]{0,30}(?:bot|servidor|vps)/i
};

function normalize(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function hasExplicitRequest(message, name) {
  const text = normalize(message);
  if (/\b(?:nao|nunca|jamais|sem)\b/.test(text) || /\?$/.test(text.trim())) return false;
  const rule = EXPLICIT_RULES[name];
  if (!rule) return false;
  rule.lastIndex = 0;
  return rule.test(text);
}

function isConfirmationReply(message) {
  const text = normalize(message).replace(/[.!]+$/g, '').trim();
  return /^(?:sim|s|confirmo|confirmar|pode|pode sim|autorizo|autorizar|prossiga|continuar|executar|executa)$/.test(text);
}

function isCancellationReply(message) {
  const text = normalize(message).replace(/[.!]+$/g, '').trim();
  return /^(?:nao|n|cancelar|cancela|parar|pare|desistir|abortar)$/.test(text);
}

function guardTool(name, args, context = {}) {
  const tool = String(name || '').toLowerCase();
  const risk = TOOL_RISK[tool];
  if (!risk) return { ok: false, error: `Ferramenta sem classificacao de seguranca: ${tool}` };
  if (/^(?:shell|exec|delete_file|edit_env|change_firewall|install_package|raw_command)$/.test(tool)) {
    return { ok: false, error: 'Comando arbitrario ou alteracao essencial bloqueado pela politica de seguranca.' };
  }
  if (['destructive', 'external', 'restart', 'operate'].includes(risk)) {
    const confirmed = context.confirmation && context.confirmation.verified === true
      && context.confirmation.tool === tool;
    const trustedUserAction = context.trustedUserAction === true;
    if (!confirmed && !trustedUserAction) {
      return {
        ok: false,
        needsConfirmation: true,
        error: 'Esta acao muda dados ou interrompe a operacao. Confirme a ação exata antes de executa-la.'
      };
    }
  }
  return null;
}

module.exports = { redactSecrets, redactText, TOOL_RISK, guardTool, hasExplicitRequest, isConfirmationReply, isCancellationReply };
