'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const clientPath = path.join(__dirname, '..', 'node_modules', 'wwebjs-electron', 'src', 'Client.js');
const source = fs.readFileSync(clientPath, 'utf8');
const managerSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'js', 'whatsapp-manager.js'), 'utf8');
assert.ok(!/pairWithPhoneNumber\s*:/.test(managerSource), 'manager nao pode delegar pareamento ao construtor sem tratamento');
const start = source.indexOf('    async requestPairingCode(');
const end = source.indexOf('\n    /**', start);
assert.ok(start >= 0 && end > start, 'metodo requestPairingCode nao encontrado');

let flowError = true;
let bindingError = false;
const warnings = [];
const window = {
  AuthStore: {
    PairingCodeLinkUtils: {
      setPairingType() {},
      async initializeAltDeviceLinking() {},
      async startAltLinkingFlow() {
        if (flowError) throw new Error('t');
        return 'ABCDEFGH';
      }
    }
  },
  require() {
    return { Socket: { state: 'UNPAIRED' } };
  },
  console: { warn: (...args) => warnings.push(args.map(String).join(' ')) }
};

async function exposeFunctionIfAbsent(page, name, fn) {
  page[name] = fn;
  window[name] = bindingError
    ? async () => { throw new Error('t'); }
    : async (code) => code;
}

const Client = vm.runInNewContext(`(class {\n${source.slice(start, end)}\n})`, {
  exposeFunctionIfAbsent,
  Events: { CODE_RECEIVED: 'code' },
  window,
  console: window.console,
  setInterval,
  clearInterval,
  setTimeout,
  clearTimeout
});

const client = new Client();
client.pupPage = {
  evaluate: async (fn, ...args) => fn(...args)
};

const unhandled = [];
const onUnhandled = (reason) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);

async function assertHandledRenewal() {
  warnings.length = 0;
  unhandled.length = 0;
  window.codeInterval = undefined;
  await assert.rejects(() => client.requestPairingCode('5511999999999', true, 5), /t/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.strictEqual(unhandled.length, 0, 'renovador deixou promessa rejeitada sem tratamento');
  assert.strictEqual(window.codeInterval, undefined, 'intervalo continuou ativo apos a falha');
  assert.ok(warnings.some((message) => message.includes('Falha ao renovar o codigo de pareamento')), 'falha da renovacao nao foi registrada');
}

(async () => {
  try {
    console.log('ok - pareamento: manager evita a chamada interna sem tratamento da biblioteca');
    await assertHandledRenewal();
    flowError = false;
    bindingError = true;
    await assertHandledRenewal();
    console.log('ok - pareamento: renovador captura falhas do fluxo e do callback');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    if (window.codeInterval) clearInterval(window.codeInterval);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
