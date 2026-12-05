// INCIDENT 2026-12-02 (saaspilot.app on fluxwall h4): one cluster worker cached a
// renewed certificate with the PREVIOUS private key (torn read between the two
// store writes of a concurrent renewal) and failed 1 in 4 TLS handshakes for
// three days with ERR_OSSL_X509_KEY_VALUES_MISMATCH.
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const { DiskCertStore, DbCertStore } = require('../src/CertStore');
const DatabaseManager = require('../src/DatabaseManager');
const CertificateManager = require('../src/CertificateManager');

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

let tmpDir;
let db;
let pairA;
let pairB;

beforeAll(async () => {
  const gen = new CertificateManager(logger);
  pairA = await gen.generateSelfSignedCertificate('pair.example.com');
  pairB = await gen.generateSelfSignedCertificate('pair.example.com');
});

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'certpair-'));
  db = new DatabaseManager(logger);
  db.dbPath = path.join(tmpDir, 'test.db');
  await db.initialize();
});

const spies = [];
const spy = (...a) => { const s = jest.spyOn(...a); spies.push(s); return s; };

afterEach(async () => {
  while (spies.length) spies.pop().mockRestore();
  await db.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function managerWith(store) {
  const m = new CertificateManager(logger);
  m.store = store;
  return m;
}

describe('pairMatches', () => {
  test('true for a cert with its own key, false for a foreign key or garbage', () => {
    expect(CertificateManager.pairMatches(pairA.cert, pairA.key)).toBe(true);
    expect(CertificateManager.pairMatches(pairB.cert, pairA.key)).toBe(false);
    expect(CertificateManager.pairMatches('not a cert', pairA.key)).toBe(false);
  });
});

describe.each([
  ['DbCertStore', () => new DbCertStore(logger, db)],
  ['DiskCertStore', () => new DiskCertStore(logger, () => path.join(tmpDir, 'certs'))],
])('%s pairs', (_name, makeStore) => {
  test('writePair + readPair round-trip one consistent pair', async () => {
    const store = makeStore();
    await store.init();
    await store.writePair('x.trusted.crt', pairA.cert, 'x.trusted.key', pairA.key);
    await store.writePair('x.trusted.crt', pairB.cert, 'x.trusted.key', pairB.key);
    const { cert, key } = await store.readPair('x.trusted.crt', 'x.trusted.key');
    expect(cert.toString()).toBe(pairB.cert.toString());
    expect(key.toString()).toBe(pairB.key.toString());
    const none = await store.readPair('missing.crt', 'missing.key');
    expect(none).toEqual({ cert: null, key: null });
  });

  test('a torn pair in the store (new cert, old key) is never returned or cached', async () => {
    const store = makeStore();
    await store.init();
    await store.write('torn.example.com.trusted.crt', pairB.cert);
    await store.write('torn.example.com.trusted.key', pairA.key);
    const m = managerWith(store);
    expect(await m._readPair('torn.example.com.trusted.crt', 'torn.example.com.trusted.key')).toEqual({ cert: null, key: null });
    // _waitForTrustedCert (the path the incident worker took) must not cache it
    spy(m, '_loadAcmeState').mockResolvedValue({ gaveUp: true });
    expect(await m._waitForTrustedCert('torn.example.com', 1000)).toBeNull();
    expect(m.certificates.has('torn.example.com')).toBe(false);
  });
});

test('DbCertStore.writePair is one statement: a concurrent readPair never sees half of it', async () => {
  const store = new DbCertStore(logger, db);
  await store.init();
  await store.writePair('r.trusted.crt', pairA.cert, 'r.trusted.key', pairA.key);
  const reads = [];
  const writes = [];
  for (let i = 0; i < 200; i++) {
    const p = i % 2 ? pairA : pairB;
    writes.push(store.writePair('r.trusted.crt', p.cert, 'r.trusted.key', p.key));
    reads.push(store.readPair('r.trusted.crt', 'r.trusted.key'));
  }
  await Promise.all(writes);
  for (const { cert, key } of await Promise.all(reads)) {
    expect(CertificateManager.pairMatches(cert, key)).toBe(true);
  }
});

describe('SNI callback self-heal', () => {
  test('a cached mismatched pair is evicted and reloaded from the store, so the handshake succeeds', async () => {
    const store = new DbCertStore(logger, db);
    await store.init();
    await store.writePair('heal.example.com.trusted.crt', pairB.cert, 'heal.example.com.trusted.key', pairB.key);
    const m = managerWith(store);
    m.db = { getMapping: async () => ({ domain: 'heal.example.com' }) };
    spy(m, 'isCertificateValid').mockResolvedValue(true);
    // what the incident worker held: renewed cert + previous key
    m.certificates.set('heal.example.com', { cert: pairB.cert, key: pairA.key, type: 'trusted' });

    const sni = await m.getSNICallback();
    const [err, ctx] = await new Promise((r) => sni('heal.example.com', (e, c) => r([e, c])));
    expect(err).toBeNull();
    expect(ctx).toBeTruthy();
    expect(typeof ctx.context).toBe('object');
    expect(CertificateManager.pairMatches(m.certificates.get('heal.example.com').cert, m.certificates.get('heal.example.com').key)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('evicting and reloading'));
  });
});
