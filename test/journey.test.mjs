import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { DomainLookup } from '../dist/modules/websites/domain-lookup.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { RetentionSweep } from '../dist/modules/retention/retention.service.js';
import { notifyJobKey } from '../dist/modules/notifications/notifications.service.js';
import { Logger } from '../dist/platform/logging/logger.js';

const appOrigin = 'http://127.0.0.1:5173';
const publicOrigin = 'http://forms.nithly.localhost:3001';
const publicHost = 'forms.nithly.localhost:3001';
const mailpit = process.env.NITHLY_TEST_MAILPIT_URL;

/**
 * The pilot's whole outcome, end to end, with synthetic data only: an owner verifies a website,
 * publishes a form, completes privacy and accepts the agreements; a person answers on the hosted page
 * without JavaScript; the owner sees, exports and deletes the response; the conversion stays
 * counted; the team is notified (through Mailpit, never a real provider); retention expires a
 * second response. Throughout, the person's address and answers must stay out of job data,
 * audit details, delivery records, error responses and the server's own output.
 */
test(
  'the pilot journey works end to end without leaking the respondent’s data',
  { skip: !mailpit && 'no Mailpit in this run' },
  async (context) => {
    assert.ok(process.env.MONGODB_URI);
    const run = randomUUID().slice(0, 8);
    // What the respondent types: none of it may appear anywhere but their own response.
    const respondent = {
      email: `journey-person-${run}@example.test`,
      name: `=HYPERLINK("https://example.test","Journey ${run}")`,
      message: `Synthetic enquiry ${run}`,
    };
    const secrets = [respondent.email, `Journey ${run}`, respondent.message];

    // Everything the server writes to the console during the journey, checked at the end.
    const output = [];
    for (const method of ['log', 'info', 'warn', 'error']) {
      const original = console[method];
      console[method] = (...args) => {
        output.push(args.map(String).join(' '));
      };
      context.after(() => {
        console[method] = original;
      });
    }

    // The structured log, at its most detailed, joins the console output under the same checks.
    const logLines = [];
    const app = await createApp(
      readConfig({
        LOG_LEVEL: 'silent',
        APP_ORIGIN: appOrigin,
        PUBLIC_ORIGIN: publicOrigin,
        FORMS_SECRET: randomBytes(32).toString('hex'),
        MONGODB_URI: process.env.MONGODB_URI,
        MONGODB_DATABASE: 'nithly_marketing_test',
        AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
        AUTH_MAIL_TRANSPORT: 'mailpit',
        AUTH_MAILPIT_URL: mailpit,
        AUTH_EMAIL_FROM: 'Nithly <notifications@example.test>',
        NOTIFICATION_EMAIL: 'on',
        JOB_RUNNER: 'off',
        TERMS_VERSION: 'terms-journey',
        TERMS_URL: 'https://journey.example.test/terms',
        DPA_VERSION: 'dpa-journey',
        DPA_URL: 'https://journey.example.test/dpa',
      }),
      { logger: new Logger('debug', (line) => logLines.push(line)) },
    );
    context.after(() => app.close());
    await app.listen(0, '127.0.0.1');
    const { port } = new URL(await app.getUrl());
    const db = databaseOf(app);
    const dns = new Map();
    app.get(DomainLookup).txt = async (name) =>
      dns.has(name) ? { kind: 'records', values: dns.get(name) } : { kind: 'missing' };

    /** Every refused dashboard answer, checked at the end for personal data. */
    const refusals = [];
    const send = (path, { method = 'GET', host, headers = {}, body } = {}) =>
      new Promise((resolve, reject) => {
        const outgoing = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path,
            method,
            headers: {
              Host: host,
              ...(body !== undefined && { 'Content-Length': Buffer.byteLength(body) }),
              ...headers,
            },
          },
          (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode,
                headers: response.headers,
                text: Buffer.concat(chunks).toString(),
              }),
            );
          },
        );
        outgoing.on('error', reject);
        outgoing.end(body);
      });

    // The owner signs in; the session is written directly so the shared sign-in limit is spared.
    const ownerId = randomUUID();
    const ownerEmail = `journey-owner-${run}@example.test`;
    await db.users.insertOne({
      _id: ownerId,
      issuer: 'synthetic',
      subject: ownerId,
      email: ownerEmail,
      firstName: 'Ada',
      lastName: 'Journey',
      emailVerifiedAt: new Date(),
    });
    const token = randomBytes(32).toString('base64url');
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId: ownerId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const dashboard = async (path, { body, method = body ? 'POST' : 'GET', status } = {}) => {
      const response = await send(path.startsWith('/api/') ? path : `/api/v1${path}`, {
        method,
        host: '127.0.0.1:5173',
        headers: {
          Origin: appOrigin,
          'Content-Type': 'application/json',
          Cookie: `nithly_session=${token}`,
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (response.status >= 400) {
        refusals.push(response.text);
      }
      if (status !== undefined) {
        assert.equal(response.status, status, `${method} ${path}: ${response.text}`);
      }
      const json = response.headers['content-type']?.includes('application/json');
      return { ...response, body: json && response.text ? JSON.parse(response.text) : undefined };
    };
    const hosted = (path, fields) => {
      const body = fields && new URLSearchParams(fields).toString();
      return send(path, {
        method: fields ? 'POST' : 'GET',
        host: publicHost,
        headers: fields
          ? { 'Content-Type': 'application/x-www-form-urlencoded', Origin: publicOrigin }
          : {},
        body,
      });
    };
    const tokenIn = (html) => /name="_token" value="([^"]+)"/.exec(html)?.[1];

    // 1. A workspace and a verified website.
    const workspace = await dashboard('/organizations', {
      body: { name: 'Journey Studio', operationId: randomUUID() },
      status: 201,
    });
    const orgId = workspace.body.id;
    const hostname = `journey-${run}.example.test`;
    const site = await dashboard(`/organizations/${orgId}/websites`, {
      body: { name: 'Journey Shop', domain: hostname, operationId: randomUUID() },
      status: 201,
    });
    const websiteId = site.body.id;
    const { record } = site.body.domains[0].verification;
    dns.set(record.name, [record.value]);
    const checked = await dashboard(
      `/organizations/${orgId}/websites/${websiteId}/verification/check`,
      { body: {}, status: 200 },
    );
    assert.equal(checked.body.website.readiness.productionEligible, true);

    // 2. A form, built and published.
    const forms = `/organizations/${orgId}/forms`;
    const created = await dashboard(forms, {
      body: { websiteId, name: 'Enquiries', operationId: randomUUID() },
      status: 201,
    });
    const formId = created.body.id;
    const saved = await dashboard(`${forms}/${formId}/draft`, {
      method: 'PUT',
      body: {
        draftRevision: created.body.draftRevision,
        draft: {
          ...created.body.draft,
          fields: [
            { id: 'new_name', type: 'short_text', label: 'Name', required: true, maxLength: 120 },
            ...created.body.draft.fields,
            {
              id: 'new_message',
              type: 'long_text',
              label: 'Message',
              required: false,
              maxLength: 2000,
            },
          ],
          privacy: {
            policyUrl: null,
            retentionDays: null,
            marketingConsent: { purpose: 'News', wording: 'Send me occasional news.' },
          },
        },
      },
      status: 200,
    });
    const published = await dashboard(`${forms}/${formId}/publish`, {
      body: { draftRevision: saved.body.draftRevision },
      status: 200,
    });
    assert.equal(published.body.status, 'live');
    const fieldIds = Object.fromEntries(
      published.body.draft.fields.map((field) => [field.label, field.id]),
    );
    const pagePath = new URL(published.body.links.page).pathname;

    // 3. Published on a verified website, but not yet allowed to take real responses.
    assert.deepEqual(published.body.collection.blockers, [
      'agreements_not_accepted',
      'retention_unconfirmed',
    ]);
    const closed = await hosted(pagePath);
    assert.equal(closed.status, 200);
    assert.match(closed.text, /This form isn’t accepting responses right now\./);
    assert.equal(tokenIn(closed.text), undefined);

    // 4. The owner completes privacy and accepts the agreements: collection turns on by itself.
    const privacy = `/organizations/${orgId}/privacy`;
    await dashboard(`${privacy}/details`, {
      method: 'PUT',
      body: {
        privacyPolicyUrl: 'https://journey.example.test/privacy',
        revision: 0,
      },
      status: 200,
    });
    await dashboard(`${privacy}/retention`, {
      method: 'PUT',
      body: { acceptedDays: 365, spamDays: 30, testDays: 30, revision: 1 },
      status: 200,
    });
    await dashboard(`${privacy}/agreements`, {
      method: 'PUT',
      body: {
        termsVersion: 'terms-journey',
        dpaVersion: 'dpa-journey',
        decision: 'accepted',
        revision: 2,
      },
      status: 200,
    });
    assert.deepEqual((await dashboard(`${forms}/${formId}`, { status: 200 })).body.collection, {
      ready: true,
      blockers: [],
    });

    // 5. A person answers on the hosted page, without JavaScript; a resend is not a second one.
    const page = await hosted(pagePath);
    assert.equal(page.status, 200);
    assert.match(page.text, />Journey Studio privacy policy</);
    const fields = {
      _token: tokenIn(page.text),
      _consent: 'yes',
      [fieldIds.Name]: respondent.name,
      [fieldIds['Email address']]: respondent.email,
      [fieldIds.Message]: respondent.message,
    };
    const sent = await hosted(pagePath, fields);
    assert.equal(sent.status, 200, sent.text);
    assert.match(sent.text, /role="status"/);
    assert.equal((await hosted(pagePath, fields)).status, 200);
    assert.equal(await db.submissions.countDocuments({ formId }), 1);

    // 6. The owner sees it, with its conversion counted.
    const responses = `${forms}/${formId}/submissions`;
    const listed = await dashboard(`${responses}?environment=production&status=accepted`, {
      status: 200,
    });
    assert.equal(listed.body.total, 1);
    const [row] = listed.body.items;
    assert.equal(row.email, respondent.email);
    assert.equal(row.conversion, 'counted');
    const responseId = row.id;

    // 7. The team is notified, by Mailpit only, with no answers in the message.
    const key = notifyJobKey(responseId);
    await db.jobs.updateOne({ key, status: 'pending' }, { $set: { nextRunAt: new Date(0) } });
    await app.get(JobRunner).runOnce({ keys: [key] });
    assert.equal((await db.jobs.findOne({ key })).status, 'succeeded');
    // Kept for the leak check below: deleting the response deletes these too.
    const deliveries = await db.notificationDeliveries.find({ orgId }).toArray();
    assert.equal(deliveries.length, 1);
    const search = new URL('/api/v1/search', mailpit);
    search.searchParams.set('query', `to:"${ownerEmail}"`);
    const { messages } = await (await fetch(search)).json();
    assert.equal(messages.length, 1);
    const message = await (
      await fetch(new URL(`/api/v1/message/${messages[0].ID}`, mailpit))
    ).json();
    for (const secret of secrets) {
      assert.ok(!message.Text.includes(secret), `the email contains ${secret}`);
      assert.ok(!message.HTML.includes(secret), `the email contains ${secret}`);
    }

    // 8. The CSV export neutralises a formula in an answer.
    const ticket = await dashboard(`${responses}/exports`, { body: {}, status: 201 });
    const csv = await dashboard('/exports/download', {
      body: { ticket: ticket.body.ticket },
      status: 200,
    });
    assert.ok(csv.text.startsWith('\uFEFF'));
    assert.ok(csv.text.includes(`"'=HYPERLINK(""https://example.test"",""Journey ${run}"")"`));

    // 9. Found by the person's address (sent in a body) and deleted; the conversion stays.
    const found = await dashboard(`/organizations/${orgId}/personal-data/search`, {
      body: { email: respondent.email },
      status: 200,
    });
    assert.equal(found.body.total, 1);
    await dashboard(`${responses}/${responseId}`, { method: 'DELETE', status: 200 });
    assert.equal(await db.submissions.countDocuments({ _id: responseId }), 0);
    assert.equal(await db.consentRecords.countDocuments({ submissionId: responseId }), 0);
    assert.equal(await db.notificationDeliveries.countDocuments({ submissionId: responseId }), 0);
    const conversion = await db.conversions.findOne({ submissionId: responseId });
    assert.equal(conversion.status, 'counted');
    assert.ok(conversion.responseDeletedAt instanceof Date);

    // 10. An API response follows the same acceptance and retention path.
    const apiKey = await dashboard(`/organizations/${orgId}/websites/${websiteId}/api-keys`, {
      body: { name: 'Journey integration', environment: 'production' },
      status: 201,
    });
    secrets.push(apiKey.body.secret);
    const kept = await send(
      `/api/v1/public/integrations/forms/${created.body.publicId}/submissions`,
      {
        method: 'POST',
        host: publicHost,
        headers: {
          Authorization: `Bearer ${apiKey.body.secret}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify({
          answers: {
            [fieldIds.Name]: respondent.name,
            [fieldIds['Email address']]: respondent.email,
          },
        }),
      },
    );
    assert.equal(kept.status, 201, kept.text);
    const apiResponse = await db.submissions.findOne({ _id: JSON.parse(kept.text).id });
    assert.equal(apiResponse.source, 'api');
    await db.submissions.updateOne(
      { formId },
      { $set: { retainUntil: new Date(Date.now() - 1_000) } },
    );
    assert.deepEqual(await app.get(RetentionSweep).sweep(new Date(), { orgId }), { erased: 1 });
    assert.equal(await db.submissions.countDocuments({ formId }), 0);

    // 10b. The report still counts both conversions, by entry point, with nothing personal.
    const report = await dashboard(`/organizations/${orgId}/reports/conversions`, { status: 200 });
    assert.equal(report.body.total, 2);
    assert.deepEqual(report.body.bySource, [
      { source: 'hosted', count: 1 },
      { source: 'api', count: 1 },
    ]);
    assert.deepEqual(
      report.body.byForm.map(({ id, count }) => [id, count]),
      [[formId, 2]],
    );

    // 11. Nothing personal anywhere it doesn't belong.
    const jobs = await db.jobs.find({ orgId }).toArray();
    const places = {
      jobs,
      jobAttempts: await db.jobAttempts
        .find({ jobId: { $in: jobs.map(({ _id }) => _id) } })
        .toArray(),
      audit: await db.auditEvents.find({ orgId }).toArray(),
      deliveries,
      conversions: await db.conversions.find({ orgId }).toArray(),
      report: report.body,
      events: await db.submissionEvents.find({ orgId }).toArray(),
      apiKeys: await db.apiKeys.find({ orgId }).toArray(),
      refusals,
      output,
      logLines,
    };
    // Every request was logged by its route's template: no identifiers, no query strings.
    const logged = logLines.map((line) => JSON.parse(line));
    const requests = logged.filter(({ event }) => event === 'request');
    assert.ok(requests.length > 10);
    for (const { route } of requests) {
      assert.ok(!route.includes('?') && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(route), route);
    }
    assert.ok(requests.some(({ route }) => route === '/f/:publicId'));
    assert.ok(requests.some(({ route }) => route.includes('/organizations/:orgId/')));
    // The session and the owner's address never reach the log either.
    for (const value of [token, ownerEmail]) {
      assert.ok(!logLines.join('\n').includes(value), 'the log contains a session or address');
    }
    assert.ok(places.jobs.length > 0 && places.audit.length > 0 && places.deliveries.length > 0);
    for (const [where, value] of Object.entries(places)) {
      const text = JSON.stringify(value);
      for (const secret of secrets) {
        assert.ok(!text.includes(secret), `${where} contains ${secret}`);
      }
    }
  },
);
