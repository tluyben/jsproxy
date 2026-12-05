const acme = require('acme-client');
const forge = require('node-forge');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { createCertStore } = require('./CertStore');

const TRUSTED_UPGRADE_INTERVAL_MS = 60_000;

const DEFAULT_ACME_CONFIG = {
  maxAttempts: 5,
  backoffMs: [
    5  * 60 * 1000,  // attempt 1 → retry in 5 min
    30 * 60 * 1000,  // attempt 2 → 30 min
    2  * 60 * 60 * 1000,  // attempt 3 → 2 hr
    12 * 60 * 60 * 1000,  // attempt 4 → 12 hr
    24 * 60 * 60 * 1000,  // attempt 5 → 24 hr
  ],
  lockTtlMs: 5 * 60 * 1000,
};

class CertificateManager {
  constructor(logger, dbManager, options = {}) {
    this.logger = logger;
    this.db = dbManager;
    // entries: { cert, key, type: 'trusted' | 'selfsigned' }
    this.certificates = new Map();
    this.challenges = new Map();
    this.certsDir = process.env.CERTS_DIR || './certs';
    // Storage backend for all cert material. Default 'disk' is byte-for-byte the
    // original behaviour; 'db' keeps everything in the same SQLite DB as mappings.
    // getDir is a live closure so tests can repoint this.certsDir after construction.
    this.storageMode = String(options.storage || process.env.CERT_STORAGE || 'disk').toLowerCase();
    this.store = createCertStore(this.storageMode, logger, dbManager, () => this.certsDir);
    this.acmeClient = null;
    this.accountKey = null;
    this.processingDomains = new Set();
    this.pendingCerts = new Map();
    this.wildcardCerts = new Map();
    this.acmeCapable = new Map(); // domain -> { capable: bool, probedAt: number }
    this.reprobingDomains = new Set();
    this.upgradingDomains = new Set(); // domains with a pending trusted-cert upgrade check
    this.testChallenges = new Map();
    this.workerId = process.pid;

    const acmeCfg = options.acme || {};
    this.acmeConfig = {
      maxAttempts: acmeCfg.maxAttempts
        ?? (process.env.ACME_MAX_ATTEMPTS ? parseInt(process.env.ACME_MAX_ATTEMPTS) : DEFAULT_ACME_CONFIG.maxAttempts),
      backoffMs: acmeCfg.backoffMs
        ?? (process.env.ACME_BACKOFF_SCHEDULE
          ? process.env.ACME_BACKOFF_SCHEDULE.split(',').map(s => parseInt(s.trim()) * 1000)
          : DEFAULT_ACME_CONFIG.backoffMs),
      lockTtlMs: acmeCfg.lockTtlMs
        ?? (process.env.ACME_LOCK_TTL_MS ? parseInt(process.env.ACME_LOCK_TTL_MS) : DEFAULT_ACME_CONFIG.lockTtlMs),
    };
  }

  async initialize() {
    await this.store.init();
    await this.initializeAcmeClient();
    await this.loadExistingCertificates();
  }

  async initializeAcmeClient() {
    try {
      const accountKeyPem = await this.store.read('account-key.pem');
      if (accountKeyPem) {
        this.accountKey = accountKeyPem;
      } else {
        this.logger.info('Generating new ACME account key');
        this.accountKey = await acme.forge.createPrivateKey();
        await this.store.write('account-key.pem', this.accountKey);
      }

      const directoryUrl = acme.directory.letsencrypt.production;

      this.acmeClient = new acme.Client({
        directoryUrl,
        accountKey: this.accountKey
      });

      await this.acmeClient.createAccount({
        termsOfServiceAgreed: true,
        contact: []
      });
      this.logger.info('ACME account ready');
    } catch (error) {
      this.logger.error('Failed to initialize ACME client:', error);
      this.acmeClient = null;
    }
  }

  async loadExistingCertificates() {
    try {
      const files = await this.store.list();

      // Load trusted certs (.trusted.crt), migrating bare .crt files on the fly
      const trustedFiles = files.filter(f => f.endsWith('.trusted.crt') && !f.startsWith('wildcard.'));
      const legacyCrtFiles = files.filter(f =>
        f.endsWith('.crt') &&
        !f.endsWith('.trusted.crt') &&
        !f.endsWith('.selfsigned.crt') &&
        !f.startsWith('wildcard.') &&
        f !== 'default.crt'
      );

      for (const certFile of [...trustedFiles, ...legacyCrtFiles]) {
        const isTrustedExt = certFile.endsWith('.trusted.crt');
        const domain = certFile.replace('.trusted.crt', '').replace('.crt', '');
        if (this.certificates.has(domain)) continue; // already loaded via .trusted.crt
        const keyName = isTrustedExt ? `${domain}.trusted.key` : `${domain}.key`;
        try {
          const { cert, key } = await this._readPair(certFile, keyName);
          if (!cert || !key) throw new Error('missing cert or key');
          if (!await this.isCertificateValid(cert)) {
            this.logger.warn(`Certificate for ${domain} is expired or invalid`);
            continue;
          }
          const isReal = await this.isRealCertificate(cert);
          if (isReal) {
            if (!isTrustedExt) {
              // Migrate bare .crt/.key → .trusted.crt/.trusted.key
              await this.store.rename(certFile, `${domain}.trusted.crt`).catch(() => {});
              await this.store.rename(keyName,  `${domain}.trusted.key`).catch(() => {});
              this.logger.info(`Migrated trusted certificate for: ${domain}`);
            } else {
              this.logger.info(`Loaded trusted certificate for: ${domain}`);
            }
            this.certificates.set(domain, { cert, key, type: 'trusted' });
          } else {
            // Old self-signed .crt — migrate to .selfsigned.*
            await this.store.rename(certFile, `${domain}.selfsigned.crt`).catch(() => {});
            await this.store.rename(keyName,  `${domain}.selfsigned.key`).catch(() => {});
            this.certificates.set(domain, { cert, key, type: 'selfsigned' });
            this.logger.info(`Migrated self-signed certificate for: ${domain}`);
          }
        } catch (error) {
          this.logger.warn(`Failed to load certificate for ${domain}:`, error.message);
        }
      }

      // Load self-signed certs (.selfsigned.crt), skip domains already loaded as trusted
      const ssFiles = files.filter(f => f.endsWith('.selfsigned.crt'));
      for (const certFile of ssFiles) {
        const domain = certFile.replace('.selfsigned.crt', '');
        if (this.certificates.has(domain)) continue;
        try {
          const { cert, key } = await this._readPair(certFile, `${domain}.selfsigned.key`);
          if (!cert || !key) throw new Error('missing cert or key');
          if (!await this.isCertificateValid(cert)) {
            this.logger.warn(`Self-signed certificate for ${domain} is expired or invalid`);
            continue;
          }
          this.certificates.set(domain, { cert, key, type: 'selfsigned' });
          this.logger.info(`Loaded self-signed certificate for: ${domain}`);
        } catch (error) {
          this.logger.warn(`Failed to load self-signed certificate for ${domain}:`, error.message);
        }
      }
    } catch (error) {
      this.logger.error('Error loading existing certificates:', error);
    }
  }

  async isCertificateValid(certPem) {
    try {
      const certString = certPem.toString();
      const cert = forge.pki.certificateFromPem(certString);

      const now = new Date();
      const notAfter = new Date(cert.validity.notAfter);
      const notBefore = new Date(cert.validity.notBefore);

      if (now < notBefore || now > notAfter) {
        this.logger.warn(`Certificate expired or not yet valid. Valid from ${notBefore} to ${notAfter}`);
        return false;
      }

      const thirtyDaysFromNow = new Date(now.getTime() + (30 * 24 * 60 * 60 * 1000));
      if (notAfter < thirtyDaysFromNow) {
        this.logger.info(`Certificate expiring soon (${notAfter}), will renew`);
        return false;
      }

      return true;
    } catch (error) {
      this.logger.error('Error checking certificate validity:', error);
      return false;
    }
  }

  async isRealCertificate(certPem) {
    try {
      const certString = certPem.toString();
      const cert = forge.pki.certificateFromPem(certString);

      const subject = cert.subject.attributes;
      const issuer = cert.issuer.attributes;

      const subjectStr = subject.map(attr => `${attr.name}=${attr.value}`).sort().join(',');
      const issuerStr = issuer.map(attr => `${attr.name}=${attr.value}`).sort().join(',');

      if (subjectStr === issuerStr) return false;

      const orgName = subject.find(attr => attr.name === 'organizationName');
      if (orgName && orgName.value === 'Test') return false;

      return true;
    } catch (error) {
      this.logger.error('Error checking if certificate is real:', error);
      return false;
    }
  }

  async getDefaultCertificate() {
    const { cert, key } = await this._readPair('default.crt', 'default.key');
    if (cert && key) return { cert, key };

    this.logger.info('Generating self-signed default certificate');
    const generated = await this.generateSelfSignedCertificate('localhost');
    await this.store.writePair('default.crt', generated.cert, 'default.key', generated.key);
    return generated;
  }

  async generateSelfSignedCertificate(commonName) {
    try {
      const keys = forge.pki.rsa.generateKeyPair(2048);

      const cert = forge.pki.createCertificate();
      cert.publicKey = keys.publicKey;
      cert.serialNumber = '01';
      cert.validity.notBefore = new Date();
      cert.validity.notAfter = new Date();
      cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 1);

      const attrs = [{
        name: 'commonName',
        value: commonName || 'localhost'
      }, {
        name: 'countryName',
        value: 'US'
      }, {
        shortName: 'ST',
        value: 'California'
      }, {
        name: 'localityName',
        value: 'San Francisco'
      }, {
        name: 'organizationName',
        value: 'Test'
      }, {
        shortName: 'OU',
        value: 'Test'
      }];

      cert.setSubject(attrs);
      cert.setIssuer(attrs);
      cert.setExtensions([{
        name: 'basicConstraints',
        cA: true
      }, {
        name: 'keyUsage',
        keyCertSign: true,
        digitalSignature: true,
        nonRepudiation: true,
        keyEncipherment: true,
        dataEncipherment: true
      }, {
        name: 'extKeyUsage',
        serverAuth: true,
        clientAuth: true,
        codeSigning: true,
        emailProtection: true,
        timeStamping: true
      }, {
        name: 'nsCertType',
        client: true,
        server: true,
        email: true,
        objsign: true,
        sslCA: true,
        emailCA: true,
        objCA: true
      }, {
        name: 'subjectAltName',
        altNames: [{
          type: 2, // DNS
          value: commonName || 'localhost'
        }]
      }, {
        name: 'subjectKeyIdentifier'
      }]);

      cert.sign(keys.privateKey, forge.md.sha256.create());

      const certPem = forge.pki.certificateToPem(cert);
      const keyPem = forge.pki.privateKeyToPem(keys.privateKey);

      return {
        cert: Buffer.from(certPem),
        key: Buffer.from(keyPem)
      };
    } catch (error) {
      this.logger.error('Failed to generate self-signed certificate:', error);

      const key = await acme.forge.createPrivateKey();
      const cert = `-----BEGIN CERTIFICATE-----
MIICljCCAX4CCQCKvJPJ9VJd8TANBgkqhkiG9w0BAQsFADA1MQswCQYDVQQGEwJV
UzELMAkGA1UECAwCQ0ExEzARBgNVBAcMCkxvcyBBbmdlbGVzMQswCQYDVQQKDAJJ
VDEQMBAGA1UEAwwJbG9jYWxob3N0MB4XDTE4MTEwNTE5MDUwNFoXDTI4MTEwMjE5
MDUwNFowNTELMAkGA1UEBhMCVVMxCzAJBgNVBAgMAkNBMRMwEQYDVQQHDApMb3Mg
QW5nZWxlczELMAkDA1UECgwCSVQxEDAOBgNVBAMMB2xvY2FsaG9zdDBcMA0GCSqG
SIb3DQEBAQUAA0sAMEgCQQC7VJTUt9Us8cKjMzEfYyjiWA4R4npB9c20HlsIuM5W
QWVT47ubqyP6L0NmuXtBDTyY1j8N6yibDcalB3Nc8wKdAgMBAAEwDQYJKoZIhvcN
AQELBQADQQAGo8h5J9l8QO2s0/7RGYQwV5o4Yb0w9fX/b8d0+X9sR2Y6NJkPLYy4
3cIIj+oQ/q9VoRkQ2i0XJE8R1Kw9v4JJhQ==
-----END CERTIFICATE-----`;

      return {
        cert: Buffer.from(cert),
        key: Buffer.from(key)
      };
    }
  }

  // Persist a self-signed cert pair under the .selfsigned.* keys
  async _writeSelfSigned(domain, cert, key) {
    await this.store.writePair(`${domain}.selfsigned.crt`, cert, `${domain}.selfsigned.key`, key);
  }

  // Generate, persist, and cache a self-signed cert; schedule upgrade check for public domains
  async _generateAndCacheSelfSigned(domain) {
    const { cert, key } = await this.generateSelfSignedCertificate(domain);
    await this._writeSelfSigned(domain, cert, key).catch(err =>
      this.logger.warn(`Failed to persist self-signed cert for ${domain}:`, err)
    );
    const entry = { cert, key, type: 'selfsigned' };
    this.certificates.set(domain, entry);
    if (this.isPublicDomain(domain)) this._checkForTrustedUpgrade(domain);
    return entry;
  }

  // Schedule a one-shot disk check 60s from now; re-arms itself until trusted cert appears
  _checkForTrustedUpgrade(domain) {
    if (this.upgradingDomains.has(domain)) return;
    this.upgradingDomains.add(domain);
    setTimeout(async () => {
      this.upgradingDomains.delete(domain);
      try {
        const { cert, key } = await this._readPair(`${domain}.trusted.crt`, `${domain}.trusted.key`);
        if (cert && key && await this.isCertificateValid(cert)) {
          this.certificates.set(domain, { cert, key, type: 'trusted' });
          this.logger.info(`Upgraded ${domain} from self-signed to trusted cert`);
        }
        // If not valid yet, next request with selfsigned in cache will re-arm the check
      } catch (_) {
        // No trusted cert stored yet — next request re-arms
      }
    }, TRUSTED_UPGRADE_INTERVAL_MS);
  }

  // --- Persistent ACME state helpers ---

  _acmeStateKey(domain) {
    return `${domain}.acme-state.json`;
  }

  _acmeLockKey(domain) {
    return `${domain}.acme-lock.json`;
  }

  async _loadAcmeState(domain) {
    try {
      const data = await this.store.readText(this._acmeStateKey(domain));
      if (data == null) throw new Error('no state');
      return JSON.parse(data);
    } catch {
      return { attempts: 0, lastAttemptAt: 0, nextRetryAt: 0, gaveUp: false, lastError: null };
    }
  }

  async _saveAcmeState(domain, state) {
    // store.write is atomic on the disk backend (temp-file + rename)
    await this.store.write(this._acmeStateKey(domain), JSON.stringify(state, null, 2));
  }

  async _clearAcmeState(domain) {
    await this.store.delete(this._acmeStateKey(domain));
  }

  // Returns true if this worker acquired the lock, false if another holds it.
  async _acquireLock(domain) {
    const lockKey = this._acmeLockKey(domain);
    const now = Date.now();
    try {
      const data = await this.store.readText(lockKey);
      if (data != null) {
        const lock = JSON.parse(data);
        if (lock.workerId !== this.workerId && now - lock.acquiredAt < this.acmeConfig.lockTtlMs) {
          return false;
        }
      }
    } catch {
      // No/invalid lock — proceed to write
    }
    await this.store.write(lockKey, JSON.stringify({ workerId: this.workerId, acquiredAt: now }));
    // Read back to detect a simultaneous write from another worker
    try {
      const data = await this.store.readText(lockKey);
      return data != null && JSON.parse(data).workerId === this.workerId;
    } catch {
      return false;
    }
  }

  async _releaseLock(domain) {
    const lockKey = this._acmeLockKey(domain);
    try {
      const data = await this.store.readText(lockKey);
      if (data != null && JSON.parse(data).workerId === this.workerId) await this.store.delete(lockKey);
    } catch {
      // Already gone
    }
  }

  _sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

  // True when `key` is the private key of `cert` (PEM strings or Buffers).
  // A mismatched pair makes tls.createSecureContext throw on EVERY handshake.
  static pairMatches(cert, key) {
    try {
      return new crypto.X509Certificate(cert).checkPrivateKey(crypto.createPrivateKey(key));
    } catch (_) {
      return false;
    }
  }

  // Read a cert + its key as ONE consistent pair. Returns { cert, key }, or
  // { cert: null, key: null } when either is missing or the key does not belong
  // to the cert. INCIDENT 2026-12-02 (saaspilot.app, fluxwall h4): two workers
  // renewed the same name minutes apart; a third read the new .crt with the
  // previous .key between the two writes, cached that pair as trusted, and
  // failed 1 in 4 TLS handshakes for 3 days (ERR_OSSL_X509_KEY_VALUES_MISMATCH).
  async _readPair(certKey, keyKey) {
    const { cert, key } = await this.store.readPair(certKey, keyKey);
    if (!cert || !key) return { cert: null, key: null };
    if (!CertificateManager.pairMatches(cert, key)) {
      this.logger.warn(`Certificate/key mismatch in store for ${certKey} — ignoring this pair`);
      return { cert: null, key: null };
    }
    return { cert, key };
  }

  // How long a TLS handshake may block waiting for a real cert before falling
  // back to self-signed (the ACME order keeps running in the background).
  _handshakeWaitMs() {
    const v = parseInt(process.env.ACME_HANDSHAKE_WAIT_MS || '', 10);
    return Number.isFinite(v) && v > 0 ? v : 20000;
  }

  // Poll the SHARED store for a trusted cert another worker is obtaining, so we
  // block-and-wait (on-demand TLS) instead of serving self-signed. Returns the
  // cert entry once it lands, or null on timeout / if that worker gave up.
  async _waitForTrustedCert(domain, maxWaitMs) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      await this._sleep(300);
      try {
        const { cert, key } = await this._readPair(`${domain}.trusted.crt`, `${domain}.trusted.key`);
        if (cert && key && await this.isCertificateValid(cert)) {
          const entry = { cert, key, type: 'trusted' };
          this.certificates.set(domain, entry);
          return entry;
        }
      } catch (_) {}
      const st = await this._loadAcmeState(domain);
      if (st.gaveUp) return null;
    }
    return null;
  }

  // Core ACME attempt with persistent state + cross-worker locking.
  // Returns a trusted cert entry on success, null otherwise.
  async _attemptAcme(domain) {
    if (!this.acmeClient) return null;

    const state = await this._loadAcmeState(domain);
    if (state.gaveUp) return null;

    const now = Date.now();
    if (now < state.nextRetryAt) return null;

    const locked = await this._acquireLock(domain);
    if (!locked) {
      // Another worker is already obtaining this cert. Wait for the trusted cert
      // to appear in the shared store (blocking on-demand TLS) instead of serving
      // self-signed. Bounded by the handshake wait window.
      return await this._waitForTrustedCert(domain, this._handshakeWaitMs());
    }

    // Re-read after acquiring — another worker may have just finished
    const fresh = await this._loadAcmeState(domain);
    if (fresh.gaveUp || now < fresh.nextRetryAt) {
      await this._releaseLock(domain);
      return null;
    }

    try {
      // Obtain directly — no cheap self-probe. That probe used a per-worker
      // in-memory token (testChallenges) that is unreliable under a cluster +
      // container/NAT hairpin, and it is redundant with the backoff state below.
      // The real HTTP-01 challenge IS shared across workers via the store, so ACME
      // validation works cluster-wide.
      const certificate = await this.obtainCertificate(domain);
      await this._clearAcmeState(domain);
      const entry = { ...certificate, type: 'trusted' };
      this.certificates.set(domain, entry);
      return entry;
    } catch (err) {
      const { maxAttempts, backoffMs } = this.acmeConfig;
      const attempts = fresh.attempts + 1;
      const gaveUp = attempts >= maxAttempts;
      const backoffIndex = Math.min(attempts - 1, backoffMs.length - 1);
      const backoff = backoffMs[backoffIndex];

      await this._saveAcmeState(domain, {
        attempts,
        lastAttemptAt: now,
        nextRetryAt: gaveUp ? Number.MAX_SAFE_INTEGER : now + backoff,
        gaveUp,
        lastError: err.message || String(err),
      });

      if (gaveUp) {
        this.logger.error(`Giving up on ACME for ${domain} after ${attempts} failed attempts — serving self-signed permanently`, { domain });
      } else {
        this.logger.warn(`ACME attempt ${attempts}/${maxAttempts} failed for ${domain}, next retry in ${Math.round(backoff / 60000)}min: ${err.message}`);
      }
      return null;
    } finally {
      await this._releaseLock(domain);
    }
  }

  // Fire-and-forget ACME for domains that already have a selfsigned cert.
  _startAcmeBackground(domain) {
    if (this.pendingCerts.has(domain)) return;

    const certPromise = this._attemptAcme(domain)
      .catch(err => {
        this.logger.error(`Background ACME error for ${domain}:`, err);
        return null;
      })
      .finally(() => this.pendingCerts.delete(domain));

    this.pendingCerts.set(domain, certPromise);
    // intentionally not awaited — caller keeps running with the selfsigned
  }

  async getSNICallback() {
    return async (domain, callback) => {
      try {
        const tls = require('tls');
        const domainMapping = await this.db.getMapping(domain, '/');

        if (!domainMapping) {
          // Not in DB — serve the shared default cert, generate nothing
          const defaultCert = await this.getDefaultCertificate();
          callback(null, tls.createSecureContext({ cert: defaultCert.cert, key: defaultCert.key }));
          return;
        }

        const isDomainValidated = true;
        let certDomain = domain;
        // A wildcard certificate matches exactly ONE label, so the mapping's
        // wildcard cert is only the right answer when the wildcard is the
        // name's direct parent (`a.example.com` under `*.example.com`). A name
        // routed by a deeper walk-up (`a.b.example.com` under `*.example.com`)
        // or by the global `*` gets its own per-host certificate instead —
        // the mapping match validates it, so on-demand issuance may run.
        if (domainMapping.domain.startsWith('*.') && !domain.startsWith('*')
            && this.wildcardCovers(domainMapping.domain, domain)) {
          certDomain = domainMapping.domain;
        }

        let certificate = await this.ensureCertificate(certDomain, isDomainValidated);
        let context;
        try {
          context = tls.createSecureContext({ cert: certificate.cert, key: certificate.key });
        } catch (ctxErr) {
          // A cached pair that cannot make a context (e.g. key values mismatch)
          // would otherwise fail every handshake until the cert expires. Drop
          // it from the caches and load once more from the store.
          this.logger.warn(`Unusable cached certificate for ${certDomain} (${ctxErr.code || ctxErr.message}) — evicting and reloading`);
          this._evictCached(certDomain);
          certificate = await this.ensureCertificate(certDomain, isDomainValidated);
          context = tls.createSecureContext({ cert: certificate.cert, key: certificate.key });
        }

        callback(null, context);
      } catch (error) {
        this.logger.error(`SNI callback error for ${domain}:`, error);
        callback(error);
      }
    };
  }

  // Forget a name in every in-memory cache (per-host and wildcard).
  _evictCached(certDomain) {
    if (certDomain.startsWith('*.')) this.wildcardCerts.delete(certDomain.slice(2));
    else this.certificates.delete(certDomain);
  }

  async ensureCertificate(domain, isDomainValidated = false) {
    if (domain.startsWith('*.')) {
      return await this.ensureWildcardCertificate(domain.replace('*.', ''), isDomainValidated);
    }

    // Memory cache
    if (this.certificates.has(domain)) {
      const cached = this.certificates.get(domain);
      if (await this.isCertificateValid(cached.cert)) {
        if (cached.type === 'trusted') return cached;
        // selfsigned: serve immediately, re-arm upgrade check in background
        this._checkForTrustedUpgrade(domain);
        if (isDomainValidated && this.isPublicDomain(domain)) this._startAcmeBackground(domain);
        return cached;
      }
      this.certificates.delete(domain);
    }

    // Wildcard fallback — keyed on the name's DIRECT parent, because that is
    // the only wildcard that can cover it. Keying on the registrable domain
    // (as this once did) handed `a.b.example.com` the `*.example.com`
    // certificate, which does not match it: every nested name under a zone
    // holding a wildcard failed its handshake, and this branch runs BEFORE the
    // per-host store, so a valid per-host certificate could never win either.
    const wildcardParent = this.wildcardParentOf(domain);
    if (wildcardParent) {
      const wildcardCert = await this.getWildcardCertificate(wildcardParent);
      if (wildcardCert) {
        this.logger.info(`Using wildcard certificate for ${domain} from *.${wildcardParent}`);
        // Tag as trusted so it stays cached without upgrade checks (wildcard has its own path)
        this.certificates.set(domain, { ...wildcardCert, type: 'trusted' });
        return wildcardCert;
      }
    }

    // Store: trusted first (.trusted.crt / .trusted.key)
    try {
      const { cert, key } = await this._readPair(`${domain}.trusted.crt`, `${domain}.trusted.key`);
      if (cert && key && await this.isCertificateValid(cert)) {
        const entry = { cert, key, type: 'trusted' };
        this.certificates.set(domain, entry);
        return entry;
      }
    } catch (_) {}

    // Store: self-signed (.selfsigned.crt / .selfsigned.key)
    try {
      const { cert, key } = await this._readPair(`${domain}.selfsigned.crt`, `${domain}.selfsigned.key`);
      if (cert && key && await this.isCertificateValid(cert)) {
        const entry = { cert, key, type: 'selfsigned' };
        this.certificates.set(domain, entry);
        if (this.isPublicDomain(domain)) this._checkForTrustedUpgrade(domain);
        // Validated public domains also get a live ACME attempt in the background;
        // _checkForTrustedUpgrade picks up the result when it lands.
        if (isDomainValidated && this.isPublicDomain(domain)) this._startAcmeBackground(domain);
        return entry;
      }
    } catch (_) {}

    // Domain not in DB — generate self-signed, no upgrade check
    if (!isDomainValidated) {
      this.logger.warn(`Domain ${domain} not validated - using self-signed certificate`);
      const { cert, key } = await this.generateSelfSignedCertificate(domain);
      await this._writeSelfSigned(domain, cert, key).catch(() => {});
      const entry = { cert, key, type: 'selfsigned' };
      this.certificates.set(domain, entry);
      return entry;
    }

    // Non-public domain — self-signed forever, no upgrade check needed
    if (!this.isPublicDomain(domain)) {
      this.logger.info(`Domain ${domain} is not a public FQDN — using self-signed certificate`);
      const { cert, key } = await this.generateSelfSignedCertificate(domain);
      await this._writeSelfSigned(domain, cert, key).catch(() => {});
      const entry = { cert, key, type: 'selfsigned' };
      this.certificates.set(domain, entry);
      return entry;
    }

    const waitMs = this._handshakeWaitMs();

    // Join an in-flight request already running on THIS worker.
    if (this.pendingCerts.has(domain)) {
      this.logger.info(`Joining in-flight certificate request for ${domain}`);
      const cert = await Promise.race([this.pendingCerts.get(domain), this._sleep(waitMs).then(() => null)]);
      if (cert) return cert;
      this.logger.warn(`ACME not ready for ${domain} within ${Math.round(waitMs / 1000)}s — self-signed for now (order continues in background)`);
      return await this._generateAndCacheSelfSigned(domain);
    }

    // Blocking on-demand TLS: obtain the REAL cert and HOLD the handshake for up
    // to waitMs. If it lands, the client gets the trusted cert with NO self-signed.
    // If ACME is slower, serve self-signed for THIS handshake while the order keeps
    // running in the background; later handshakes pick up the trusted cert.
    // (Non-signable and backoff/gaveUp domains were already handled above.)
    const certPromise = this._attemptAcme(domain).finally(() => this.pendingCerts.delete(domain));
    this.pendingCerts.set(domain, certPromise);
    const trusted = await Promise.race([certPromise, this._sleep(waitMs).then(() => null)]);
    if (trusted) return trusted;
    this.logger.warn(`ACME not ready for ${domain} within ${Math.round(waitMs / 1000)}s — self-signed for now (order continues in background)`);
    return await this._generateAndCacheSelfSigned(domain);
  }

  async ensureWildcardCertificate(mainDomain, isDomainValidated = false) {
    const wildcardDomain = `*.${mainDomain}`;

    if (this.wildcardCerts.has(mainDomain)) {
      const cached = this.wildcardCerts.get(mainDomain);
      if (await this.isCertificateValid(cached.cert)) {
        return cached;
      }
      this.wildcardCerts.delete(mainDomain);
    }

    try {
      const { cert, key } = await this._readPair(`wildcard.${mainDomain}.crt`, `wildcard.${mainDomain}.key`);

      if (cert && key && await this.isCertificateValid(cert)) {
        const certificate = { cert, key };
        this.wildcardCerts.set(mainDomain, certificate);
        this.logger.info(`Using cached wildcard certificate for ${wildcardDomain}`);
        return certificate;
      }
    } catch (error) {
    }

    if (!isDomainValidated) {
      this.logger.warn(`Wildcard domain ${wildcardDomain} not validated - using self-signed certificate`);
      const cert = await this.generateSelfSignedCertificate(wildcardDomain);
      this.wildcardCerts.set(mainDomain, cert);
      return cert;
    }

    if (!this.isPublicDomain(mainDomain)) {
      this.logger.info(`Domain ${wildcardDomain} is not a public FQDN — using self-signed certificate`);
      const cert = await this.generateSelfSignedCertificate(wildcardDomain);
      this.wildcardCerts.set(mainDomain, cert);
      return cert;
    }

    if (!this.acmeClient) {
      this.logger.warn(`ACME client not available for ${wildcardDomain} - using self-signed`);
      return await this.generateSelfSignedCertificate(wildcardDomain);
    }

    const pendingKey = `wildcard.${mainDomain}.pending.json`;
    let pending = null;

    try {
      const data = await this.store.readText(pendingKey);
      if (data == null) throw new Error('no pending order');
      pending = JSON.parse(data);
      if (new Date(pending.expiresAt) < new Date()) {
        this.logger.info(`Pending wildcard order for ${wildcardDomain} expired, creating new one`);
        pending = null;
        await this.store.delete(pendingKey);
      }
    } catch (e) {
    }

    if (!pending) {
      if (this.processingDomains.has(wildcardDomain)) {
        await this.waitForCertificateProcessing(wildcardDomain);
        return this.wildcardCerts.get(mainDomain) || await this.generateSelfSignedCertificate(wildcardDomain);
      }
      this.processingDomains.add(wildcardDomain);
      try {
        pending = await this.createWildcardOrder(mainDomain);
        await this.store.write(pendingKey, JSON.stringify(pending, null, 2));
      } catch (e) {
        this.logger.error(`Failed to create wildcard ACME order for ${wildcardDomain}:`, e);
        return await this.generateSelfSignedCertificate(wildcardDomain);
      } finally {
        this.processingDomains.delete(wildcardDomain);
      }
    }

    const isReady = await this.checkDnsTxtRecord(pending.txtRecordName, pending.txtRecordValue);

    if (!isReady) {
      this.logger.error(`[ACTION REQUIRED] Add this DNS TXT record to issue a wildcard certificate for ${wildcardDomain}:`);
      this.logger.error(`  Type:  TXT`);
      this.logger.error(`  Name:  _acme-challenge`);
      this.logger.error(`  Value: ${pending.txtRecordValue}`);
      return await this.generateSelfSignedCertificate(wildcardDomain);
    }

    if (this.processingDomains.has(wildcardDomain)) {
      await this.waitForCertificateProcessing(wildcardDomain);
      return this.wildcardCerts.get(mainDomain) || await this.generateSelfSignedCertificate(wildcardDomain);
    }

    this.processingDomains.add(wildcardDomain);
    try {
      const certificate = await this.completePendingWildcardOrder(mainDomain, pending);
      this.wildcardCerts.set(mainDomain, certificate);
      await this.store.delete(pendingKey);
      return certificate;
    } catch (e) {
      this.logger.error(`Failed to complete wildcard order for ${wildcardDomain}:`, e);
      await this.store.delete(pendingKey);
      return await this.generateSelfSignedCertificate(wildcardDomain);
    } finally {
      this.processingDomains.delete(wildcardDomain);
    }
  }

  getMainDomain(domain) {
    const parts = domain.split('.');
    if (parts.length <= 2) return domain;

    const tldPatterns = [
      /\.(co|ac|gov|org|net|edu|mil)\.\w+$/,
      /\.\w+$/
    ];

    for (const pattern of tldPatterns) {
      const match = domain.match(pattern);
      if (match) {
        const tld = match[0];
        const domainWithoutTld = domain.slice(0, -tld.length);
        const domainParts = domainWithoutTld.split('.');
        return domainParts[domainParts.length - 1] + tld;
      }
    }

    return parts.slice(-2).join('.');
  }

  isSubdomain(domain) {
    const mainDomain = this.getMainDomain(domain);
    return domain !== mainDomain && domain !== `www.${mainDomain}`;
  }

  /**
   * The name whose `*.<name>` certificate would cover `domain`: its direct
   * parent, one label up. A wildcard matches exactly one label, so this is the
   * ONLY candidate — `*.example.com` covers `a.example.com` and nothing deeper.
   * Null when the parent would be a bare TLD (no public wildcard exists there).
   */
  wildcardParentOf(domain) {
    const idx = domain.indexOf('.');
    if (idx <= 0) return null;
    const parent = domain.slice(idx + 1);
    return parent.includes('.') ? parent : null;
  }

  /** Does the wildcard `*.<x>` cover `domain` (exactly one label below x)? */
  wildcardCovers(wildcard, domain) {
    if (!wildcard.startsWith('*.')) return false;
    return this.wildcardParentOf(domain) === wildcard.slice(2);
  }

  isPublicDomain(domain) {
    if (!domain.includes('.')) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(domain)) return false;

    const privateSuffixes = [
      '.local', '.localhost', '.internal', '.lan', '.test',
      '.example', '.invalid', '.home', '.corp', '.localdomain',
      '.intranet', '.private',
    ];
    const lower = domain.toLowerCase();
    if (privateSuffixes.some(s => lower.endsWith(s))) return false;

    return true;
  }

  async getWildcardCertificate(mainDomain) {
    if (this.wildcardCerts.has(mainDomain)) {
      return this.wildcardCerts.get(mainDomain);
    }

    try {
      const { cert, key } = await this._readPair(`wildcard.${mainDomain}.crt`, `wildcard.${mainDomain}.key`);

      if (cert && key && await this.isCertificateValid(cert)) {
        const certificate = { cert, key };
        this.wildcardCerts.set(mainDomain, certificate);
        this.logger.info(`Loaded wildcard certificate for *.${mainDomain}`);
        return certificate;
      }
    } catch (error) {
    }

    return null;
  }

  /**
   * Does this domain already have a usable certificate we can serve over TLS,
   * WITHOUT generating, ordering, or upgrading anything? Used by the proxy to
   * decide whether a plain-HTTP request may be permanently redirected to HTTPS.
   *
   * Checks the cheap in-memory caches first (exact domain, then a covering
   * wildcard for subdomains), then the persistent store (trusted → self-signed
   * → wildcard). Any store error resolves to false rather than throwing, so a
   * storage hiccup can never turn into a redirect loop — the request just stays
   * on HTTP. Existence is enough here; even a soon-to-expire cert still serves,
   * and validity/renewal is handled on the actual TLS path.
   */
  async hasCertificateFor(domain) {
    if (!domain) return false;

    // In-memory: exact domain, or a cached wildcard that actually covers it
    // (the direct parent's — a wildcard matches one label only).
    if (this.certificates.has(domain)) return true;
    const wildcardParent = this.wildcardParentOf(domain);
    if (wildcardParent && this.wildcardCerts.has(wildcardParent)) return true;

    // Persistent store: trusted, then self-signed, then a covering wildcard.
    const keys = [`${domain}.trusted.crt`, `${domain}.selfsigned.crt`];
    if (wildcardParent) keys.push(`wildcard.${wildcardParent}.crt`);
    try {
      for (const key of keys) {
        const cert = await this.store.read(key);
        if (cert) return true;
      }
    } catch (_) { /* fall through → false */ }

    return false;
  }

  getTestChallenge(token) {
    return this.testChallenges.get(token) || null;
  }

  async testAcmeCapability(domain) {
    const FAILURE_TTL = 15 * 60 * 1000;

    if (this.acmeCapable.has(domain)) {
      const { capable, probedAt } = this.acmeCapable.get(domain);
      if (capable) return true;
      if (Date.now() - probedAt < FAILURE_TTL) return false;
      this._reprobeAcmeCapabilityBackground(domain);
      return false;
    }

    return await this._runProbe(domain);
  }

  _reprobeAcmeCapabilityBackground(domain) {
    if (this.reprobingDomains.has(domain)) return;
    this.reprobingDomains.add(domain);
    this._runProbe(domain)
      .then(async (capable) => {
        if (!capable) return;
        // ACME now reachable — evict selfsigned from memory so next handshake goes to ACME
        if (this.certificates.has(domain)) {
          const cached = this.certificates.get(domain);
          if (cached.type === 'selfsigned') {
            this.certificates.delete(domain);
            this.logger.info(`ACME capability restored for ${domain} — cleared self-signed cache`);
          }
        }
      })
      .catch(err => this.logger.warn(`Background ACME re-probe error for ${domain}:`, err))
      .finally(() => this.reprobingDomains.delete(domain));
  }

  async _runProbe(domain) {
    const token = crypto.randomBytes(16).toString('hex');
    const value = crypto.randomBytes(16).toString('hex');
    this.testChallenges.set(token, value);

    let capable = false;
    try {
      const http = require('http');
      const result = await new Promise((resolve) => {
        const req = http.get(
          `http://${domain}/.well-known/test-challenge/${token}`,
          { timeout: 5000 },
          (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => resolve({ status: res.statusCode, body }));
          }
        );
        req.on('error', () => resolve({ status: 0, body: '' }));
        req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }); });
      });

      capable = result.status === 200 && result.body === value;
    } catch (e) {
      capable = false;
    } finally {
      this.testChallenges.delete(token);
    }

    if (capable) {
      this.logger.info(`ACME HTTP-01 reachability confirmed for ${domain}`);
    } else {
      this.logger.warn(`ACME HTTP-01 not reachable for ${domain}`);
    }

    this.acmeCapable.set(domain, { capable, probedAt: Date.now() });
    return capable;
  }

  async waitForCertificateProcessing(domain, maxWait = 30000) {
    const startTime = Date.now();
    while (this.processingDomains.has(domain) && (Date.now() - startTime) < maxWait) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  async obtainCertificate(domain) {
    this.logger.info(`Obtaining certificate for domain: ${domain}`);

    if (!this.acmeClient) {
      // Let the caller's .catch handle fallback to self-signed
      throw new Error(`ACME client not available for ${domain}`);
    }

    try {
      const privateKey = await acme.forge.createPrivateKey();

      const [key, csr] = await acme.forge.createCsr({
        commonName: domain,
        altNames: [domain]
      }, privateKey);

      const cert = await this.acmeClient.auto({
        csr,
        email: null,
        termsOfServiceAgreed: true,
        challengeCreateFn: this.challengeCreateFn.bind(this),
        challengeRemoveFn: this.challengeRemoveFn.bind(this)
      });

      await this.store.writePair(`${domain}.trusted.crt`, cert, `${domain}.trusted.key`, key);

      this.logger.info(`Certificate obtained and saved for: ${domain}`);

      return { cert: Buffer.from(cert), key: Buffer.from(key) };
    } catch (error) {
      this.logger.error(`Failed to obtain certificate for ${domain}:`, error);
      throw error;
    }
  }

  async createWildcardOrder(mainDomain) {
    this.logger.info(`Creating wildcard ACME order for *.${mainDomain}`);

    const order = await this.acmeClient.createOrder({
      identifiers: [{ type: 'dns', value: `*.${mainDomain}` }]
    });

    const authorizations = await this.acmeClient.getAuthorizations(order);

    for (const authz of authorizations) {
      const challenge = authz.challenges.find(c => c.type === 'dns-01');
      if (challenge) {
        const txtValue = await this.acmeClient.getChallengeKeyAuthorization(challenge);
        return {
          mainDomain,
          txtRecordName: `_acme-challenge.${mainDomain}`,
          txtRecordValue: txtValue,
          createdAt: new Date().toISOString(),
          expiresAt: order.expires || new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString(),
          order: { url: order.url, finalize: order.finalize },
          authz: { url: authz.url, identifier: authz.identifier },
          challenge: { type: challenge.type, url: challenge.url, token: challenge.token, status: challenge.status }
        };
      }
    }

    throw new Error(`No dns-01 challenge found for *.${mainDomain}`);
  }

  async checkDnsTxtRecord(recordName, expectedValue) {
    try {
      const output = execSync(`dig +short TXT ${recordName}`, { timeout: 5000 }).toString();
      return output.includes(`"${expectedValue}"`);
    } catch (e) {
      return false;
    }
  }

  async completePendingWildcardOrder(mainDomain, pending) {
    this.logger.info(`DNS record verified — completing wildcard ACME order for *.${mainDomain}`);

    const privateKey = await acme.forge.createPrivateKey();
    const [key, csr] = await acme.forge.createCsr({
      commonName: `*.${mainDomain}`,
      altNames: [`*.${mainDomain}`]
    }, privateKey);

    await this.acmeClient.completeChallenge(pending.challenge);
    await this.acmeClient.waitForValidStatus(pending.authz);

    const finalizedOrder = await this.acmeClient.finalizeOrder(pending.order, csr);
    const cert = await this.acmeClient.getCertificate(finalizedOrder);

    await this.store.writePair(`wildcard.${mainDomain}.crt`, cert, `wildcard.${mainDomain}.key`, key);

    this.logger.info(`Wildcard certificate obtained and saved for *.${mainDomain}`);
    return { cert: Buffer.from(cert), key: Buffer.from(key) };
  }

  _challengeKey(token) {
    return `.well-known/acme-challenge/${token}`;
  }

  async getChallenge(token) {
    if (this.challenges.has(token)) {
      return this.challenges.get(token);
    }

    return await this.store.readText(this._challengeKey(token));
  }

  async challengeCreateFn(authz, challenge, keyAuthorization) {
    this.logger.info(`Creating challenge for ${authz.identifier.value}: ${challenge.type}`);

    if (challenge.type === 'http-01') {
      this.challenges.set(challenge.token, keyAuthorization);
      await this.store.write(this._challengeKey(challenge.token), keyAuthorization);
      this.logger.info(`HTTP challenge created: token=${challenge.token}`);
    }
  }

  async challengeRemoveFn(authz, challenge, keyAuthorization) {
    this.logger.info(`Removing challenge for ${authz.identifier.value}: ${challenge.type}`);

    if (challenge.type === 'http-01') {
      this.challenges.delete(challenge.token);
      await this.store.delete(this._challengeKey(challenge.token));
      this.logger.info(`HTTP challenge removed: token=${challenge.token}`);
    }
  }

  async renewCertificates() {
    this.logger.info('Starting certificate renewal process');

    for (const [domain, certificate] of this.certificates.entries()) {
      try {
        if (await this.shouldRenewCertificate(certificate.cert)) {
          this.logger.info(`Renewing certificate for ${domain}`);
          const newCertificate = await this.obtainCertificate(domain);
          this.certificates.set(domain, { ...newCertificate, type: 'trusted' });
        }
      } catch (error) {
        this.logger.error(`Failed to renew certificate for ${domain}:`, error);
      }
    }
  }

  async shouldRenewCertificate(certPem) {
    return false;
  }
}

module.exports = CertificateManager;
