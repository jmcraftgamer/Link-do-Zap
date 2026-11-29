'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const integrityCache = new Map();

function verifyArchive(file, passphrase) {
  const stat = fs.statSync(file);
  const secretHash = crypto.createHash('sha256').update(String(passphrase || '')).digest('hex');
  const cacheKey = `${file}|${stat.size}|${stat.mtimeMs}|${secretHash}`;
  const cached = integrityCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < 5 * 60 * 1000) return cached.result;

  let temporary = '';
  let archive = file;
  let result;
  try {
    if (file.endsWith('.enc')) {
      if (!passphrase) throw new Error('frase de backup indisponivel para verificar a integridade');
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-backup-health-'));
      archive = path.join(temporary, 'backup.tar.gz');
      const decrypted = spawnSync('openssl', [
        'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-in', file, '-out', archive, '-pass', 'env:BACKUP_PASSPHRASE'
      ], {
        env: { ...process.env, BACKUP_PASSPHRASE: String(passphrase) },
        encoding: 'utf8',
        timeout: 60000,
        maxBuffer: 1024 * 1024
      });
      if (decrypted.error || decrypted.status !== 0) throw new Error('nao foi possivel decifrar o backup');
    }
    const listed = spawnSync('tar', ['-tzf', archive], {
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024
    });
    if (listed.error || listed.status !== 0) throw new Error('arquivo de backup corrompido ou incompleto');
    result = { ok: true, verified: true, checkedAt: new Date().toISOString() };
  } catch (error) {
    result = { ok: false, verified: true, checkedAt: new Date().toISOString(), error: error.message };
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
  integrityCache.set(cacheKey, { checkedAt: Date.now(), result });
  if (integrityCache.size > 20) integrityCache.delete(integrityCache.keys().next().value);
  return result;
}

async function verifyArchiveAsync(file, passphrase) {
  const stat = fs.statSync(file);
  const secretHash = crypto.createHash('sha256').update(String(passphrase || '')).digest('hex');
  const cacheKey = `${file}|${stat.size}|${stat.mtimeMs}|${secretHash}`;
  const cached = integrityCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < 5 * 60 * 1000) return cached.result;

  let temporary = '';
  let archive = file;
  let result;
  try {
    if (file.endsWith('.enc')) {
      if (!passphrase) throw new Error('frase de backup indisponivel para verificar a integridade');
      temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'zap-backup-health-'));
      archive = path.join(temporary, 'backup.tar.gz');
      await execFileAsync('openssl', [
        'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-in', file, '-out', archive, '-pass', 'env:BACKUP_PASSPHRASE'
      ], {
        env: { ...process.env, BACKUP_PASSPHRASE: String(passphrase) },
        timeout: 60000,
        maxBuffer: 1024 * 1024
      });
    }
    await execFileAsync('tar', ['-tzf', archive], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    result = { ok: true, verified: true, checkedAt: new Date().toISOString() };
  } catch (error) {
    result = { ok: false, verified: true, checkedAt: new Date().toISOString(), error: error.message };
  } finally {
    if (temporary) await fs.promises.rm(temporary, { recursive: true, force: true });
  }
  integrityCache.set(cacheKey, { checkedAt: Date.now(), result });
  if (integrityCache.size > 20) integrityCache.delete(integrityCache.keys().next().value);
  return result;
}

async function readBackupHealthAsync(options = {}) {
  const base = readBackupHealth({ ...options, verifyIntegrity: false });
  if (!base.latest) return base;
  const integrity = await verifyArchiveAsync(path.join(base.dir, base.latest.name), options.passphrase || '');
  const warnings = base.warning ? [base.warning] : [];
  if (integrity.ok === false) warnings.push(`Falha de integridade: ${integrity.error}.`);
  return {
    ...base,
    ok: !base.stale && integrity.ok !== false,
    integrity,
    warning: warnings.length ? warnings.join(' ') : null
  };
}

function readBackupHealth(options = {}) {
  const dir = path.resolve(String(options.dir || ''));
  const now = options.now ? new Date(options.now) : new Date();
  const maxAgeHours = Math.max(1, Number(options.maxAgeHours) || 36);
  if (!dir) return { ok: false, error: 'Pasta de backups nao definida.' };
  try {
    if (!fs.existsSync(dir)) return { ok: false, error: 'Pasta de backups ainda nao existe.', dir };
    const files = fs.readdirSync(dir)
      .filter(name => /^assistente-zap_.*\.tar\.gz(?:\.enc)?$/.test(name))
      .map(name => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return {
          name,
          full,
          sizeMB: Math.round(stat.size / 1048576 * 10) / 10,
          modifiedAt: stat.mtime.toISOString(),
          encrypted: name.endsWith('.enc')
        };
      })
      .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
    if (!files.length) return { ok: false, error: 'Nenhum backup encontrado.', dir, files: [] };
    const latest = files[0];
    const ageHours = Math.max(0, (now.getTime() - Date.parse(latest.modifiedAt)) / 3600000);
    const stale = ageHours > maxAgeHours;
    const unencrypted = files.filter(file => !file.encrypted).length;
    const integrity = options.verifyIntegrity === false
      ? { ok: null, verified: false, checkedAt: null }
      : verifyArchive(latest.full, options.passphrase || '');
    delete latest.full;
    const warnings = [];
    if (stale) warnings.push(`O backup mais recente tem ${Math.round(ageHours)}h; o esperado e no maximo ${maxAgeHours}h.`);
    if (unencrypted) warnings.push('Existem backups sem criptografia; proteja-os e configure a frase de backup.');
    if (integrity.ok === false) warnings.push(`Falha de integridade: ${integrity.error}.`);
    return {
      ok: !stale && integrity.ok !== false,
      dir,
      count: files.length,
      latest,
      ageHours: Math.round(ageHours * 10) / 10,
      maxAgeHours,
      stale,
      integrity,
      encrypted: files.filter(file => file.encrypted).length,
      unencrypted,
      totalMB: files.reduce((total, file) => total + file.sizeMB, 0),
      passphraseConfigured: options.passphraseConfigured !== false,
      warning: warnings.length ? warnings.join(' ') : null
    };
  } catch (error) {
    return { ok: false, error: error.message, dir };
  }
}

module.exports = { readBackupHealth, readBackupHealthAsync };
