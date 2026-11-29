(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ZapLog = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MAX_TEXT = 20000;

  function hashText(value) {
    const text = String(value == null ? '' : value);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function cleanText(value) {
    return String(value == null ? '' : value).replace(/\r\n/g, '\n').trim().slice(0, MAX_TEXT);
  }

  function inferCategory(type, msg) {
    if (type === 'incoming') return 'message.incoming';
    if (type === 'outgoing') return 'message.outgoing';
    if (type === 'ai') return 'ai.event';
    if (type === 'error') return 'error';
    if (type === 'warning') return 'warning';
    if (type === 'success') return 'success';
    if (/status|conexao|reconex|pareamento|autentic/i.test(String(msg))) return 'status';
    return 'event';
  }

  function normalizeEvent(input) {
    const event = input && typeof input === 'object' ? input : {};
    const zapId = String(event.zapId == null ? '' : event.zapId);
    const type = String(event.type || 'info');
    const msg = cleanText(event.msg != null ? event.msg : event.content);
    const content = cleanText(event.content != null ? event.content : msg);
    const ts = Number(event.ts) || Date.now();
    const category = String(event.category || inferCategory(type, msg));
    const messageId = String(event.messageId || '');
    const id = String(event.id || event.eventId || '') || hashText([
      zapId, category, type, messageId, event.chatId || '', event.actor || '',
      event.contactNumber || '', content, ts
    ].join('|'));
    return {
      id,
      zapId,
      ts,
      seq: Number(event.seq) || 0,
      type,
      category,
      actor: String(event.actor || ''),
      chatId: String(event.chatId || ''),
      contactName: String(event.contactName || ''),
      contactNumber: String(event.contactNumber || ''),
      messageId,
      correlationId: String(event.correlationId || ''),
      msg,
      content,
      metadata: event.metadata && typeof event.metadata === 'object' ? event.metadata : {}
    };
  }

  function dedupKey(event) {
    if (event.messageId && event.category.indexOf('message.') === 0) {
      return `${event.zapId}|${event.category}|${event.messageId}`;
    }
    return event.id;
  }

  function groupKey(event) {
    return [
      event.zapId, event.category, event.type, event.actor, event.chatId,
      event.contactNumber, cleanText(event.content || event.msg)
    ].join('|');
  }

  function groupEvents(events) {
    const groups = [];
    for (const raw of events || []) {
      const event = normalizeEvent(raw);
      const key = groupKey(event);
      const previous = groups[groups.length - 1];
      if (previous && previous.key === key) {
        previous.count++;
        previous.lastTs = event.ts;
        previous.events.push(event);
      } else {
        groups.push({
          key,
          count: 1,
          firstTs: event.ts,
          lastTs: event.ts,
          event,
          events: [event]
        });
      }
    }
    return groups;
  }

  function formatTimestamp(ts) {
    const date = new Date(Number(ts) || Date.now());
    return date.toLocaleTimeString('pt-BR', { hour12: false });
  }

  function formatGroupTime(group) {
    const first = formatTimestamp(group.firstTs);
    const last = formatTimestamp(group.lastTs);
    return first === last ? first : `${first}–${last}`;
  }

  function createLogBuffer(maxEvents) {
    const limit = Math.max(1, Number(maxEvents) || 2000);
    const events = [];
    const seenIds = new Set();
    const seenMessages = new Set();

    function merge(inputs) {
      let added = 0;
      for (const raw of Array.isArray(inputs) ? inputs : []) {
        const event = normalizeEvent(raw);
        if (!event.zapId || seenIds.has(event.id)) continue;
        const messageKey = dedupKey(event);
        if (messageKey !== event.id && seenMessages.has(messageKey)) continue;
        seenIds.add(event.id);
        if (messageKey !== event.id) seenMessages.add(messageKey);
        events.push(event);
        added++;
      }
      events.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
      if (events.length > limit) {
        const removed = events.splice(0, events.length - limit);
        for (const event of removed) {
          seenIds.delete(event.id);
          if (event.messageId && event.category.indexOf('message.') === 0) {
            seenMessages.delete(`${event.zapId}|${event.category}|${event.messageId}`);
          }
        }
      }
      return added;
    }

    return {
      merge,
      list(zapId) {
        const id = String(zapId);
        return events.filter(event => event.zapId === id);
      },
      groups(zapId) {
        return groupEvents(this.list(zapId));
      }
    };
  }

  const TRACKED_FIELDS = [
    ['name', 'Nome'],
    ['phone', 'Telefone'],
    ['enabled', 'Zap'],
    ['autoReply', 'Resposta automática'],
    ['instantReply', 'Resposta instantânea'],
    ['personality', 'Personalidade'],
    ['area', 'Área de atuação'],
    ['providers', 'Provedores'],
    ['apiKeySelections', 'Chaves selecionadas'],
    ['selectedModels', 'Modelos'],
    ['model', 'Modelo principal'],
    ['autoSwitch', 'Troca automática de modelo'],
    ['workHours', 'Horário de atendimento'],
    ['blockedContacts', 'Contatos bloqueados'],
    ['aiName', 'Nome da IA'],
    ['customPrompt', 'Prompt personalizado'],
    ['icon', 'Ícone']
  ];

  function canonicalValue(field, value) {
    if (field === 'icon' || field === 'customPrompt') return value ? `alterado:${hashText(value)}` : 'vazio';
    if (Array.isArray(value)) {
      const items = value.map(item => String(item == null ? '' : item));
      if (field === 'blockedContacts') return items.sort();
      return items;
    }
    if (value && typeof value === 'object') {
      const out = {};
      Object.keys(value).sort().forEach(key => { out[key] = value[key]; });
      if (out.days && Array.isArray(out.days)) out.days = out.days.slice().sort();
      return out;
    }
    return value == null ? '' : value;
  }

  function displayValue(field, value) {
    if (field === 'icon' || field === 'customPrompt') return value ? 'alterado' : 'vazio';
    if (field === 'blockedContacts') return `${Array.isArray(value) ? value.length : 0} contato(s)`;
    if (field === 'workHours') {
      if (!value || value.enabled !== true) return 'desativado';
      const days = Array.isArray(value.days) && value.days.length ? value.days.join(',') : 'todos';
      return `${value.start || '--'}–${value.end || '--'} (${days})`;
    }
    if (Array.isArray(value)) return value.length ? value.join(', ') : 'nenhum';
    if (value && typeof value === 'object') return JSON.stringify(value);
    if (typeof value === 'boolean') return value ? 'ativado' : 'desativado';
    return String(value == null || value === '' ? 'vazio' : value);
  }

  function diffZap(before, after) {
    if (!before || !after) return [];
    const changes = [];
    for (const [field, label] of TRACKED_FIELDS) {
      const previous = canonicalValue(field, before[field]);
      const next = canonicalValue(field, after[field]);
      if (JSON.stringify(previous) === JSON.stringify(next)) continue;
      changes.push({
        field,
        label,
        before: field === 'customPrompt' || field === 'icon' ? null : before[field] == null ? null : before[field],
        after: field === 'customPrompt' || field === 'icon' ? null : after[field] == null ? null : after[field],
        beforeText: displayValue(field, before[field]),
        afterText: displayValue(field, after[field])
      });
    }
    return changes;
  }

  return {
    MAX_TEXT,
    hashText,
    cleanText,
    normalizeEvent,
    dedupKey,
    groupEvents,
    formatTimestamp,
    formatGroupTime,
    createLogBuffer,
    diffZap,
    displayValue
  };
});
