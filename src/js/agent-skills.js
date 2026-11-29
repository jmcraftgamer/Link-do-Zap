'use strict';

const SKILLS = Object.freeze({
  health: Object.freeze({
    id: 'health',
    defaultTool: 'system_health_report',
    completionTools: ['system_health_report'],
    requiresTool: true,
    triggers: [
      /saude do (?:sistema|servidor|vps)/i,
      /como (?:esta|anda) (?:o sistema|o servidor|a vps)/i,
      /diagnostic[oa] (?:geral|completo|do servidor|da vps)/i,
      /quanta(?:s)? (?:ram|memoria|gigas)/i,
      /quanto (?:de )?(?:ram|memoria|disco)/i,
      /precisa (?:fazer )?(?:um )?upgrade/i,
      /erros? recentes?/i,
      /audio (?:esta )?(?:falhando|parou|nao funciona)/i
    ],
    instructions: `HABILIDADE SAUDE DO SISTEMA:
- Chame system_health_report antes de responder.
- Analise RAM usada e disponivel, swap, disco, CPU/load, uptime, Zaps conectados, erros recentes, transcricao, backup e configuracao.
- Se houver risco de capacidade, chame upgrade_assessment e explique a margem atual e a recomendacao.
- Se houver falha de audio, chame audio_health; se houver erros, chame recent_server_errors ou explain_error.
- Separe fatos observados de hipoteses. Diga a causa mais provavel e qual acao segura resolve.
- Nao reinicie nem altere nada quando o pedido for somente consultar a saude.`
  }),
  billing: Object.freeze({
    id: 'billing',
    defaultTool: 'billing_monthly_summary',
    completionTools: ['billing_monthly_summary', 'billing_overdue', 'billing_upcoming', 'billing_payment_history', 'billing_zap_detail'],
    requiresTool: true,
    triggers: [
      /faturamento/i, /quanto (?:vamos|iremos|temos) (?:receber|faturar)/i,
      /faturas? (?:deste|desse|do) mes/i, /pagamentos? (?:pendentes|atrasados|recebidos)/i,
      /quais (?:zaps?|clientes?) (?:estao|esta) (?:atrasad|pendente)/i,
      /historico de pagamentos?/i, /receita (?:deste|desse) mes/i,
      /assinaturas? (?:pagas|pendentes|atrasadas)/i
    ],
    instructions: `HABILIDADE FATURAMENTO:
- Use somente as ferramentas billing_*; elas sao somente leitura e nunca alteram valores, faturas ou pagamentos.
- Para o mes atual, chame billing_monthly_summary e informe valor esperado, recebido, pendente, em carencia, atrasado e cancelado/isento.
- Para cobranca, chame billing_overdue e ordene pelos dias de atraso e pelo valor acumulado.
- Para historico, chame billing_payment_history. Nao invente pagamentos nem inclua assinaturas de comprovantes.
- Explique a diferenca entre faturamento esperado e dinheiro efetivamente recebido no mes.`
  }),
  server_repair: Object.freeze({
    id: 'server_repair',
    defaultTool: 'diagnose_server',
    completionTools: ['diagnose_server', 'safe_repair_plan', 'system_health_report'],
    requiresTool: true,
    triggers: [
      /(?:corrig|resolv|consert|arrum)[\w\s]{0,40}(?:servidor|vps|sistema|erro|problema)/i,
      /servidor (?:nao responde|fora do ar|caiu|travou|desconectou)/i,
      /vps (?:nao responde|fora do ar|caiu|travou|desconectou)/i,
      /setup (?:desconectou|parou|nao conecta)/i,
      /zaps? (?:desconect|pararam|nao respondem)/i
    ],
    instructions: `HABILIDADE REPARO SEGURO:
- Comece por diagnose_server ou safe_repair_plan. Essas ferramentas somente diagnosticam e nao mudam nada.
- Identifique a causa antes de agir. Prefira reconectar Zap, sincronizar configuracao ou reprocessar audio quando isso resolver.
- Reinicio de backend/VPS, pausa, exclusao e bloqueio em massa exigem pedido explicito da pessoa; a ferramenta bloqueia se nao houver.
- Nunca tente shell arbitrario, editar .env, chaves, firewall, portas, pacotes, usuarios ou apagar arquivos.
- Se a causa nao puder ser corrigida com seguranca, explique o risco e PECA confirmacao antes de qualquer acao que interrompa a operacao.`
  })
});

function normalize(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function selectSkill(message) {
  const text = normalize(message);
  let best = null;
  let bestScore = 0;
  for (const skill of Object.values(SKILLS)) {
    let score = 0;
    for (const trigger of skill.triggers) {
      trigger.lastIndex = 0;
      if (trigger.test(text)) score++;
    }
    if (score > bestScore) {
      best = skill;
      bestScore = score;
    }
  }
  return best;
}

module.exports = { SKILLS, selectSkill };
