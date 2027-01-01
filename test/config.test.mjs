import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { ConfigError, readConfig, readDatabaseTransport } from '../dist/config/config.js';
import { clientOptions } from '../dist/database/database.js';

/**
 * Configuration rules, without a database. Every deployment is configured the same way: no rule
 * depends on NODE_ENV or on any deployment's name, only on the addresses configured.
 */
const base = {
  APP_ORIGIN: 'https://app.acme.example',
  MONGODB_URI: 'mongodb+srv://user:synthetic-password@cluster0.acme.example/',
  MONGODB_DATABASE: 'acme',
  // A database elsewhere needs the safety ledger, and to know how old its backups can be.
  LEDGER_MONGODB_URI: 'mongodb+srv://ledger:synthetic-password@cluster1.acme.example/',
  LEDGER_MONGODB_DATABASE: 'acme_ledger',
  LEDGER_SECRET: 'ef'.repeat(32),
  LEDGER_OPT_OUTS: 'on',
  BACKUP_MAX_AGE_DAYS: '35',
};
const read = (overrides = {}) => readConfig({ ...base, ...overrides });
const refused = (overrides, pattern) => assert.throws(() => read(overrides), pattern);

test('NODE_ENV is never read: every value configures the same application', () => {
  const reference = JSON.stringify(read());
  for (const NODE_ENV of [
    undefined,
    'production',
    'development',
    'test',
    'staging',
    'qa',
    'demo',
  ]) {
    assert.equal(JSON.stringify(read({ NODE_ENV })), reference, String(NODE_ENV));
  }
  // The same holds for a local setup: allowances follow the addresses, not the label.
  const local = { APP_ORIGIN: 'http://localhost:5173', MONGODB_URI: 'mongodb://mongo:27017' };
  assert.equal(
    JSON.stringify(read({ ...local, NODE_ENV: 'production' })),
    JSON.stringify(read(local)),
  );
});

test('a new deployment is configuration only: any names, hosts and ports', () => {
  const config = read({
    APP_ORIGIN: 'https://dashboard.staging-7.acme.example',
    PUBLIC_ORIGIN: 'https://forms.staging-7.acme.example',
    FORMS_SECRET: 'a'.repeat(64),
    MONGODB_URI:
      'mongodb://db1.internal.acme.example:27018,db2.internal.acme.example:27018/?replicaSet=rs7',
    MONGODB_DATABASE: 'staging_7',
    HOST: '0.0.0.0',
    PORT: '8080',
  });
  assert.equal(config.database.name, 'staging_7');
  assert.deepEqual(config.database.hosts, [
    'db1.internal.acme.example',
    'db2.internal.acme.example',
  ]);
  assert.equal(config.http.port, 8080);
  assert.equal(config.surfaces.public?.hostname, 'forms.staging-7.acme.example');
  assert.equal(config.surfaces.localInstance, false);
});

test('plain HTTP origins only where traffic stays on this machine', () => {
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://[::1]:5173']) {
    assert.equal(read({ APP_ORIGIN: origin }).surfaces.localInstance, true, origin);
  }
  refused({ APP_ORIGIN: 'http://app.acme.example' }, /APP_ORIGIN must use HTTPS/);
  refused({ APP_ORIGIN: 'http://10.0.0.5:5173' }, /APP_ORIGIN must use HTTPS/);
  refused({ APP_ORIGIN: 'https://app.acme.example/path' }, /canonical/);
  const forms = { FORMS_SECRET: 'b'.repeat(64) };
  assert.ok(read({ ...forms, PUBLIC_ORIGIN: 'http://forms.localhost:3001' }).surfaces.public);
  refused({ ...forms, PUBLIC_ORIGIN: 'http://forms.acme.example' }, /PUBLIC_ORIGIN must use HTTPS/);
  // An HTTPS dashboard on localhost is still this machine only.
  assert.equal(read({ APP_ORIGIN: 'https://localhost:8443' }).surfaces.localInstance, true);
});

test('the database connection uses verified TLS unless every host is local', () => {
  const tls = (uri) => readDatabaseTransport(uri).tls;
  assert.equal(tls('mongodb://127.0.0.1:27027/?replicaSet=rs'), false);
  assert.equal(tls('mongodb://localhost:27017'), false);
  assert.equal(tls('mongodb://mongo:27017/?replicaSet=nithly-marketing'), false);
  assert.equal(tls('mongodb://mongo-e2e:27017,mongo-2:27017'), false);
  assert.equal(tls('mongodb://[::1]:27017'), false);
  assert.equal(tls('mongodb://db.acme.example:27017'), true);
  assert.equal(tls('mongodb://10.1.2.3:27017'), true);
  assert.equal(tls('mongodb://mongo:27017,db.acme.example:27017'), true);
  assert.equal(tls('mongodb+srv://u:p@cluster0.acme.example/'), true);
  for (const option of [
    'tls=false',
    'ssl=false',
    'tlsInsecure=true',
    'tlsAllowInvalidCertificates=true',
    'tlsAllowInvalidHostnames=true',
  ]) {
    refused({ MONGODB_URI: `mongodb://db.acme.example:27017/?${option}` }, /MONGODB_URI/);
  }
  // A local server may run without TLS, or with it.
  assert.equal(tls('mongodb://localhost:27017/?tls=true'), false);
  assert.equal(read({ MONGODB_URI: 'mongodb://mongo:27017/?tls=false' }).database.tls, false);
});

test('the driver accepts the connection options, with and without TLS', async () => {
  // The constructor validates options without connecting; local tests never take the TLS branch.
  for (const MONGODB_URI of [
    'mongodb+srv://user:synthetic-password@cluster0.acme.example/',
    'mongodb://db.acme.example:27017/?replicaSet=rs',
    'mongodb://mongo:27017/?replicaSet=nithly-marketing',
  ]) {
    const config = read({ MONGODB_URI });
    const options = clientOptions(config, 'config-test');
    assert.equal(options.tls, config.database.tls ? true : undefined);
    const client = new MongoClient(config.database.uri, options);
    await client.close();
  }
});

test('TRUST_PROXY accepts hop counts, addresses and ranges, never everyone', () => {
  assert.equal(read().http.trustProxy, false);
  assert.equal(read({ TRUST_PROXY: '2' }).http.trustProxy, 2);
  assert.deepEqual(read({ TRUST_PROXY: 'loopback' }).http.trustProxy, ['loopback']);
  assert.deepEqual(read({ TRUST_PROXY: '10.0.0.0/8, 192.168.1.10,fd00::/8' }).http.trustProxy, [
    '10.0.0.0/8',
    '192.168.1.10',
    'fd00::/8',
  ]);
  for (const value of ['true', 'everyone', '0.0.0.0/0', '::/0', '4', '10.0.0.0/33', 'a.b']) {
    refused({ TRUST_PROXY: value }, /TRUST_PROXY/);
  }
});

test('local conveniences rest on addresses: Mailpit and plain-HTTP issuers', () => {
  const mail = {
    AUTH_MAIL_TRANSPORT: 'mailpit',
    AUTH_CODE_SECRET: 'c'.repeat(64),
    AUTH_EMAIL_FROM: 'team@acme.example',
  };
  for (const url of ['http://mailpit:8025', 'http://127.0.0.1:8025', 'http://mail.localhost']) {
    assert.equal(read({ ...mail, AUTH_MAILPIT_URL: url }).mail.transport, 'mailpit');
  }
  refused({ ...mail, AUTH_MAILPIT_URL: 'https://mailpit.acme.example' }, /Mailpit/);

  const oidc = { OIDC_CLIENT_ID: 'client', OIDC_CLIENT_SECRET: 'synthetic' };
  assert.equal(
    read({ ...oidc, OIDC_ISSUER: 'http://127.0.0.1:4000' }).identity.oidc?.insecureLoopback,
    true,
  );
  assert.equal(
    read({ ...oidc, OIDC_ISSUER: 'https://id.acme.example' }).identity.oidc?.insecureLoopback,
    false,
  );
  refused({ ...oidc, OIDC_ISSUER: 'http://id.acme.example' }, /HTTPS OIDC issuer/);
  refused({ OIDC_ISSUER: 'https://id.acme.example' }, /Set all OIDC settings/);
  // Legal agreements are completed at business onboarding: their old settings are ignored.
  const legacy = read({ TERMS_VERSION: '1', DPA_URL: 'http://acme.example/d' });
  assert.equal('agreements' in legacy, false);
});

test('customer email is set up whole or not at all, apart from account email', () => {
  const base = {
    APP_ORIGIN: 'https://app.example.test',
    PUBLIC_ORIGIN: 'https://forms.example.test',
    FORMS_SECRET: 'cd'.repeat(32),
    MONGODB_URI: 'mongodb://127.0.0.1/',
    MONGODB_DATABASE: 'synthetic',
  };
  assert.equal(readConfig(base).customerEmail.transport, undefined);
  const resend = {
    ...base,
    CUSTOMER_EMAIL_TRANSPORT: 'resend',
    CUSTOMER_EMAIL_FROM: 'Ada <hello@mail.example.test>',
    CUSTOMER_EMAIL_SECRET: `${'ab'.repeat(32)}, ${'cd'.repeat(32)}`,
    CUSTOMER_RESEND_API_KEY: 'synthetic',
    CUSTOMER_RESEND_WEBHOOK_SECRET: `whsec_${'A'.repeat(32)}`,
    LEDGER_MONGODB_URI: 'mongodb://127.0.0.1/',
    LEDGER_MONGODB_DATABASE: 'synthetic_ledger',
  };
  const { customerEmail, mail, safety } = readConfig(resend);
  assert.deepEqual([safety.ledger.name, safety.retentionDays], ['synthetic_ledger', 90]);
  // The ledger outlives the database only if a restore of one can’t touch the other.
  for (const wrong of [
    { LEDGER_MONGODB_DATABASE: 'synthetic' },
    {
      MONGODB_URI: 'mongodb+srv://one.example.test/',
      LEDGER_MONGODB_URI: 'mongodb+srv://one.example.test/',
    },
    { LEDGER_MONGODB_URI: 'mongodb://ledger.example.test/?tls=false' },
  ]) {
    assert.throws(() => readConfig({ ...resend, ...wrong }), { name: 'ConfigError' });
  }
  assert.equal(customerEmail.secrets.length, 2);
  assert.equal(mail.transport, undefined);
  for (const key of [
    'CUSTOMER_EMAIL_FROM',
    'CUSTOMER_EMAIL_SECRET',
    'CUSTOMER_RESEND_API_KEY',
    'CUSTOMER_RESEND_WEBHOOK_SECRET',
    'PUBLIC_ORIGIN',
    'LEDGER_MONGODB_URI',
    'LEDGER_MONGODB_DATABASE',
  ]) {
    assert.throws(() => readConfig({ ...resend, [key]: undefined }), { name: 'ConfigError' }, key);
  }
  assert.throws(() => readConfig({ ...resend, CUSTOMER_EMAIL_SECRET: 'short' }), {
    name: 'ConfigError',
  });
  assert.throws(
    () =>
      readConfig({
        ...resend,
        CUSTOMER_EMAIL_TRANSPORT: 'mailpit',
        CUSTOMER_MAILPIT_URL: 'http://mail.example.test',
      }),
    /this machine/,
  );
});

test('a database elsewhere starts only with a safety ledger that outlives its backups', () => {
  const { safety } = read();
  assert.deepEqual(
    [safety.optOuts, safety.backupMaxAgeDays, safety.retentionDays, safety.secrets.length],
    [true, 35, 90, 1],
  );
  for (const key of [
    'LEDGER_MONGODB_URI',
    'LEDGER_MONGODB_DATABASE',
    'LEDGER_SECRET',
    'LEDGER_OPT_OUTS',
    'BACKUP_MAX_AGE_DAYS',
  ]) {
    assert.throws(
      () => read({ [key]: undefined }),
      (error) => error instanceof ConfigError && error.keys.includes(key),
      key,
    );
  }
  refused({ LEDGER_SECRET: 'short' }, /LEDGER_SECRET/);
  refused({ BACKUP_MAX_AGE_DAYS: '36' }, /BACKUP_MAX_AGE_DAYS/);
  refused({ LEDGER_RETENTION_DAYS: '48' }, /at least 14 days longer/);
  assert.equal(read({ LEDGER_RETENTION_DAYS: '49' }).safety.retentionDays, 49);
  assert.equal(read({ LEDGER_OPT_OUTS: 'off' }).safety.optOuts, false);
  assert.equal(
    read({ LEDGER_SECRET: `${'ab'.repeat(32)},${'cd'.repeat(32)}` }).safety.secrets.length,
    2,
  );

  // On a developer's machine none of it is needed.
  const local = {
    MONGODB_URI: 'mongodb://127.0.0.1/',
    LEDGER_MONGODB_URI: undefined,
    LEDGER_MONGODB_DATABASE: undefined,
    LEDGER_SECRET: undefined,
    LEDGER_OPT_OUTS: undefined,
    BACKUP_MAX_AGE_DAYS: undefined,
  };
  assert.equal(read(local).safety.ledger, undefined);
  assert.equal(read(local).safety.optOuts, false);
});

test('API_ORIGIN: an origin of its own, or the dashboard’s when unset', () => {
  const same = read();
  assert.equal(same.surfaces.api.origin, 'https://app.acme.example');
  assert.equal(same.surfaces.crossOrigin, false);

  const direct = read({ API_ORIGIN: 'https://api.acme.example' });
  assert.equal(direct.surfaces.api.origin, 'https://api.acme.example');
  assert.equal(direct.surfaces.app.origin, 'https://app.acme.example');
  assert.equal(direct.surfaces.crossOrigin, true);
  // A developer's machine: the dashboard and the API on two ports of one host.
  const local = read({ APP_ORIGIN: 'http://localhost:5173', API_ORIGIN: 'http://localhost:3000' });
  assert.equal(local.surfaces.crossOrigin, true);

  refused({ API_ORIGIN: 'https://api.acme.example/api' }, /canonical/);
  refused({ API_ORIGIN: 'ftp://api.acme.example' }, /canonical/);
  refused({ API_ORIGIN: 'not a url' }, /API_ORIGIN/);
  refused({ API_ORIGIN: 'http://api.acme.example' }, /API_ORIGIN must use HTTPS/);
  // The session cookie is Secure on an HTTPS dashboard, so the API that sets it is HTTPS too.
  refused(
    { APP_ORIGIN: 'https://localhost:8443', API_ORIGIN: 'http://localhost:3000' },
    /same protocol/,
  );
  // Forms never share a host name with the API, which holds the session cookie.
  refused(
    {
      API_ORIGIN: 'https://api.acme.example',
      PUBLIC_ORIGIN: 'https://api.acme.example:8443',
      FORMS_SECRET: 'c'.repeat(64),
    },
    /PUBLIC_ORIGIN must use a different host name from API_ORIGIN/,
  );
});

test('visits are counted only where VISIT_ANALYTICS says so, whatever the former setting says', () => {
  const problem = (values) => read(values).analytics.problem;
  for (const values of [{}, { ANALYTICS: 'on' }, { VISIT_ANALYTICS: 'off', ANALYTICS: 'on' }]) {
    assert.equal(problem(values), 'switched_off');
  }
  assert.equal(problem({ VISIT_ANALYTICS: 'on', ANALYTICS: 'off' }), 'no_public_host');
  refused({ VISIT_ANALYTICS: 'yes' }, /VISIT_ANALYTICS/);
});

test('HSTS and secure cookies follow the origin’s protocol, not a label', () => {
  // Cookie security and HSTS read the origin itself; the configuration keeps it whole.
  assert.equal(read().surfaces.app.protocol, 'https:');
  assert.equal(read({ APP_ORIGIN: 'http://localhost:5173' }).surfaces.app.protocol, 'http:');
});

test('invalid configuration names the variables, never their values', () => {
  const password = 'synthetic-password-value';
  const attempts = [
    { MONGODB_URI: `mongodb://admin:${password}@db.acme.example/?tls=false` },
    { MONGODB_URI: `postgres://admin:${password}@db.acme.example` },
    { FORMS_SECRET: password, PUBLIC_ORIGIN: 'https://forms.acme.example' },
    { AUTH_EMAIL_FROM: `Someone <${password}>`, AUTH_MAIL_TRANSPORT: 'resend' },
    { TRUST_PROXY: password },
  ];
  for (const overrides of attempts) {
    try {
      read(overrides);
      assert.fail('expected a configuration error');
    } catch (error) {
      assert.ok(error instanceof ConfigError, String(error));
      assert.ok(error.keys.length > 0);
      assert.ok(!error.message.includes(password), error.message);
      assert.ok(!error.message.includes('admin'), error.message);
    }
  }
});
