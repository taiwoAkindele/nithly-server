import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Webhook } from 'svix';
import {
  emailLimits,
  limitProblem,
  limitsOf,
  withLimits,
  withMailLimits,
} from '../dist/modules/messaging/email-limits.js';
import { hostnamesIn, misleading } from '../dist/modules/messaging/email-content.js';
import { MailDeliveryError } from '../dist/platform/mail/mail.js';
import { mailLimitsOf } from '../dist/platform/mail/mail-limits.js';
import {
  countsSince,
  platformProblem,
  sourceProblem,
  workspaceProblem,
} from '../dist/modules/messaging/email-protection.js';
import { Recipients } from '../dist/modules/messaging/recipients.js';
import { signedBy } from '../dist/modules/messaging/webhook-signature.js';

test('the signature check agrees with Svix’s published example', (context) => {
  const secret = 'whsec_plJ3nmyCDGBKInavdOK15jsl';
  const body = Buffer.from('{"event_type":"ping","data":{"success":true}}');
  const headers = {
    id: 'msg_loFOjxBNrRLzqYUf',
    timestamp: '1731705121',
    signature: 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
  };
  const then = 1_731_705_121_000;
  context.mock.timers.enable({ apis: ['Date'], now: then });
  const at = (ms, ...given) => {
    context.mock.timers.setTime(ms);
    return signedBy(...given);
  };
  assert.equal(at(then, [secret], headers, body), true);
  // While the secret is replaced, either one may have signed it.
  assert.equal(at(then, ['whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', secret], headers, body), true);
  const several = { ...headers, signature: `v2,x v1,AAAA ${headers.signature}` };
  assert.equal(at(then, [secret], several, body), true);
  assert.equal(at(then, [secret], headers, Buffer.from(`${body} `)), false);
  assert.equal(at(then, [secret], { ...headers, id: 'msg_other' }, body), false);
  assert.equal(at(then + 6 * 60_000, [secret], headers, body), false);
  assert.equal(at(then - 6 * 60_000, [secret], headers, body), false);
  assert.equal(at(then, [secret], { ...headers, signature: undefined }, body), false);
  assert.equal(at(then, [secret], { ...headers, timestamp: '1731705121x' }, body), false);
  assert.equal(at(then, [], headers, body), false);
  // Bytes, not text: a body that isn’t valid UTF-8 is checked as it came.
  const bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
  const signature = new Webhook(secret).sign('msg_1', new Date(then), bytes);
  const odd = { id: 'msg_1', timestamp: headers.timestamp, signature };
  assert.equal(at(then, [secret], odd, bytes), true);
  assert.equal(at(then, [secret], odd, Buffer.from(bytes.toString('utf8'))), false);
});

test('protection acts at the volumes a small business sends', () => {
  const of = (emails, bounced = 0, complained = 0) => ({ emails, bounced, complained });
  assert.equal(sourceProblem(of(5, 2, 1)), null);
  assert.equal(sourceProblem(of(8, 0, 2)), 'complaints');
  assert.equal(sourceProblem(of(10, 3)), 'bounces');
  assert.equal(sourceProblem(of(30, 3)), 'bounces');
  assert.equal(sourceProblem(of(100, 3)), null);
  assert.equal(sourceProblem(of(250, 10)), 'bounces');
  assert.equal(sourceProblem(of(1_000, 10)), null);

  // The workflow is stopped first: its workspace only when that isn’t the end of it.
  assert.equal(workspaceProblem(of(10, 3), 1), null);
  assert.equal(workspaceProblem(of(8, 0, 2), 1), null);
  assert.equal(workspaceProblem(of(8, 0, 3), 1), 'complaints');
  assert.equal(workspaceProblem(of(30, 6), 1), 'bounces');
  assert.equal(workspaceProblem(of(1_000, 6), 0), null);
  assert.equal(workspaceProblem(of(1_000, 0, 1), 2), 'several_workflows');
});

test('everyone is stopped for harm still being done, or enough to endanger the account', () => {
  const of = (emails, bounced = 0, complained = 0) => ({ emails, bounced, complained });
  const nothing = of(0);
  assert.equal(platformProblem(of(500, 0, 1), nothing, 1), null);
  assert.equal(platformProblem(of(500, 0, 2), nothing, 1), null, 'one workspace’s');
  assert.equal(platformProblem(of(500, 0, 2), nothing, 2), 'complaints');
  assert.equal(platformProblem(of(100_000, 0, 2), nothing, 2), null);
  assert.equal(platformProblem(of(100_000, 0, 3), nothing, 1), 'complaints');
  assert.equal(platformProblem(of(60, 5), nothing, 0), 'bounces');
  assert.equal(platformProblem(of(1_000, 5), nothing, 0), null);

  // One workspace did it and is held: the others go on, until the account is in danger.
  assert.equal(platformProblem(of(500, 0, 3), of(20, 0, 3), 1), null);
  assert.equal(platformProblem(of(500, 0, 4), of(20, 0, 3), 2), null);
  assert.equal(platformProblem(of(500, 0, 5), of(20, 0, 5), 1), 'complaints');
  assert.equal(platformProblem(of(60, 8), of(20, 8), 0), null);
  assert.equal(platformProblem(of(300, 15), of(20, 15), 0), 'bounces');
});

test('every limit has a usual value within its bounds, and changes keep them in order', () => {
  const configured = {
    daily: 45,
    monthly: 1_350,
    workspaceDaily: 200,
    newWorkspaceDaily: 50,
    perSecond: 4,
  };
  const settings = { _id: 'customer-2', access: 'everyone' };
  const usual = { ...mailLimitsOf({}), ...limitsOf(settings, configured) };
  for (const [name, { min, max }] of Object.entries(emailLimits)) {
    assert.ok(usual[name] >= min && usual[name] <= max, name);
  }
  assert.equal(limitProblem({}, usual, usual), null);
  // On the free plan what is kept for each kind of email makes up the whole.
  for (const period of ['daily', 'monthly']) {
    assert.equal(
      usual[`reserve-${period}`] + usual[`notifications-${period}`] + usual[period],
      usual[`provider-${period}`],
    );
  }

  const change = (set) => {
    const next = withLimits(settings, set);
    const ofAccount = mailLimitsOf(withMailLimits({}, set));
    return { next, problem: limitProblem(set, limitsOf(next, configured), ofAccount) };
  };
  const { next, problem } = change({ daily: 10, 'recipient-form': 3 });
  assert.equal(problem, null);
  assert.equal(next.dailyLimit, 10, 'where an earlier server reads it');
  assert.equal(limitsOf(next, configured)['recipient-form'], 3);
  const back = withLimits(next, { daily: null, 'recipient-form': null });
  assert.deepEqual({ ...mailLimitsOf({}), ...limitsOf(back, configured) }, usual);
  assert.match(change({ 'finish-hours': 24 }).problem, /from 2 to 23/);
  assert.match(change({ 'finish-hours': 12 }).problem, /above start-hours/);
  assert.match(change({ 'burst-count': 1.5 }).problem, /whole number/);
  assert.match(change({ 'reserve-daily': 100 }).problem, /must fit/);
  assert.match(change({ 'reserve-daily': 10 }).problem, /no higher than/);
  assert.equal(change({ 'provider-daily': 1_000, 'reserve-daily': 100 }).problem, null);
});

test('a refusal blames an address only when the provider says so', () => {
  const scope = (status, code, reason = 'rejected') =>
    new MailDeliveryError({ transport: 'resend', reason, status, ...(code && { code }) }).scope;
  for (const [status, code] of [
    [422, 'validation_error'],
    [400, 'validation_error'],
    [422, 'invalid_parameter'],
    [409, 'invalid_idempotent_request'],
  ]) {
    assert.equal(scope(status, code), 'email', code);
  }
  for (const [status, code] of [
    [403, 'validation_error'],
    [401, 'restricted_api_key'],
    [403, 'suspended_api_key'],
    [403, 'invalid_permission'],
    [422, 'invalid_from_address'],
    [404, 'not_found'],
    // Nothing anyone has documented yet.
    [403, undefined],
    [422, undefined],
    [451, 'account_restricted'],
  ]) {
    assert.equal(scope(status, code), 'account', String(code));
  }
  assert.equal(scope(429, 'daily_quota_exceeded'), 'quota');
  assert.equal(scope(429, 'monthly_quota_exceeded'), 'quota');
  assert.equal(scope(403, 'email_above_quota'), 'quota');
  assert.equal(scope(429, 'rate_limit_exceeded'), 'rate');
  assert.equal(scope(429), 'rate');
  assert.equal(scope(503), 'service');
  assert.equal(scope(409, 'concurrent_idempotent_requests'), 'service');
  assert.equal(scope(undefined, undefined, 'timeout'), 'service');
});

test('a sender’s name belongs to the business it says', () => {
  const sites = new Set(['shop.adunni-fabrics.ng', 'zurifoods.com']);
  const bad = (chosen, workspace = 'Zuri Foods Ltd') => misleading(chosen, workspace, sites);
  for (const name of [null, 'Zuri', 'ZURI FOODS', 'Zuri Foods – Lagos'.replace('–', '-'), 'Zurí']) {
    assert.equal(bad(name), false, String(name));
  }
  for (const name of [
    'GTBank',
    'The Support Team',
    'Zuri <admin>',
    'Zuri\u202e',
    'Ｎｉｔｈｌｙ Zuri',
    'Zuri at bank.com',
  ]) {
    assert.equal(bad(name), true, name);
  }
  assert.equal(bad('zurifoods.com'), false, 'a website it has verified');
  assert.equal(bad(null, 'paypal.com'), true);
  assert.equal(bad(null, 'Nithly'), true);
  assert.equal(bad('The Company', 'The Company'), false);
});

test('what support reviewed isn’t counted again, and what came after it is', () => {
  const days = [
    { day: '2026-12-01', emails: 10, complained: 1 },
    { day: '2026-12-10', emails: 5, complained: 3 },
    { day: '2026-12-11', emails: 2, bounced: 1 },
  ];
  const since = (reviewed) => countsSince(days, '2026-11-20', reviewed);
  assert.deepEqual(since(undefined), { emails: 17, bounced: 1, complained: 4 });
  assert.deepEqual(since({ day: '2026-12-10', emails: 4, bounced: 0, complained: 2 }), {
    emails: 3,
    bounced: 1,
    complained: 1,
  });
});

test('recipients are keyed, and still found after the key is replaced', () => {
  const [first, second] = ['ab'.repeat(32), 'cd'.repeat(32)];
  const using = (...secrets) => new Recipients({ customerEmail: { secrets } });
  const email = 'Ada@Example.test ';
  const old = using(first).id(email);
  assert.match(old, /^[0-9a-f]{64}$/);
  assert.equal(using(first).id('ada@example.test'), old);
  assert.notEqual(using(second).id(email), old);
  assert.equal(using(second, first).same(old, email), true);
  assert.equal(using(second).same(old, email), false);
  const orgId = '0b0e6c3e-7a1f-4c49-8a55-0e4b1d1c2f3a';
  const token = using(first).stopToken(orgId, email);
  assert.deepEqual(using(second, first).readStopToken(token), { orgId, recipient: old });
  assert.equal(using(second).readStopToken(token), null);
  assert.equal(using(first).readStopToken(`A${token.slice(1)}`), null);
  assert.equal(using(first).readStopToken(''), null);
});

test('host names are found however a link is written', () => {
  assert.deepEqual(hostnamesIn('See https://Shop.example.com/a?b, or shop.ng.'), [
    'shop.example.com',
    'shop.ng',
  ]);
  assert.deepEqual(hostnamesIn('ftp://files.test www.a.test:8080/x'), ['files.test', 'a.test']);
  assert.deepEqual(hostnamesIn('Mail ada@shop.com. Thanks.We reply by 5.30pm e.g. today'), []);
});
