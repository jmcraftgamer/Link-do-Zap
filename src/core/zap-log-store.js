const fs = require('fs');
const path = require('path');
const { normalizeEvent, dedupKey } = require('../js/zap-log');

class ZapLogStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.maxEvents = Math.max(100, Number(options.maxEvents) || 20000);
    this.events = [];
    this.seenIds = new Set();
    this.seenMessages = new Set();
    this.seq = 0;
    this.pending = [];
    this.flushTimer = null;
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const lines = fs.readFileSync(this.filePath, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const event = normalizeEvent(JSON.parse(line));
          if (!event.zapId || this.seenIds.has(event.id)) continue;
          const key = dedupKey(event);
          if (key !== event.id && this.seenMessages.has(key)) continue;
          this.seenIds.add(event.id);
          if (key !== event.id) this.seenMessages.add(key);
          this.events.push(event);
          this.seq = Math.max(this.seq, event.seq);
        } catch (_) {}
      }
      this.events.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
      if (this.events.length > this.maxEvents) this.events = this.events.slice(-this.maxEvents);
      this.rebuildIndexes();
    } catch (_) {
      this.events = [];
      this.seq = 0;
      this.rebuildIndexes();
    }
  }

  rebuildIndexes() {
    this.seenIds = new Set(this.events.map(event => event.id));
    this.seenMessages = new Set();
    for (const event of this.events) {
      const key = dedupKey(event);
      if (key !== event.id) this.seenMessages.add(key);
    }
  }

  append(input) {
    const event = normalizeEvent({ ...input, seq: ++this.seq });
    if (!event.zapId || this.seenIds.has(event.id)) {
      this.seq--;
      return null;
    }
    const key = dedupKey(event);
    if (key !== event.id && this.seenMessages.has(key)) {
      this.seq--;
      return null;
    }
    this.seenIds.add(event.id);
    if (key !== event.id) this.seenMessages.add(key);
    this.events.push(event);
    this.pending.push(JSON.stringify(event));
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
      this.rebuildIndexes();
      this.rewrite();
    } else {
      this.scheduleFlush();
    }
    return event;
  }

  scheduleFlush(delay = 250) {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, delay);
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
  }

  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.pending.length) return;
    const count = this.pending.length;
    const lines = this.pending.slice(0, count).join('\n') + '\n';
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, lines, 'utf8');
      try { fs.chmodSync(this.filePath, 0o600); } catch (_) {}
      this.pending.splice(0, count);
    } catch (_) {
      console.error('[ZAP-LOG] Falha ao persistir log dos Zaps');
      this.scheduleFlush(1000);
    }
  }

  rewrite() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, this.events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8');
      try { fs.chmodSync(tmp, 0o600); } catch (_) {}
      fs.renameSync(tmp, this.filePath);
      this.pending = [];
    } catch (_) {
      console.error('[ZAP-LOG] Falha ao compactar log dos Zaps');
      this.scheduleFlush(1000);
    }
  }

  list(zapId, limit) {
    const id = String(zapId);
    const max = Math.max(1, Math.min(5000, Number(limit) || 1000));
    return this.events.filter(event => event.zapId === id).slice(-max);
  }
}

module.exports = { ZapLogStore };
