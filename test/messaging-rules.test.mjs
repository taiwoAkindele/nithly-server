import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostnamesIn } from '../dist/modules/messaging/email-content.js';
import {
  countsSince,
  platformProblem,
  workspaceProblem,
} from '../dist/modules/messaging/email-protection.js';
import { Recipients } from '../dist/modules/messaging/recipients.js';
import { signedBy } from '../dist/modules/messaging/webhook-signature.js';

test('the signature check agrees with Svix’s published example', () => {
  const secret = 'whsec_plJ3nmyCDGBKInavdOK15jsl';
  const body = Buffer.from('{"event_type":"ping","data":{"success":true}}');
  const headers = {
    id: 'msg_loFOjxBNrRLzqYUf',
    timestamp: '1731705121',
    signature: 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
  };
  const then = 1_731_705_121_000;
  assert.equal(signedBy([secret], headers, body, then), true);
  // While the secret is replaced, either one may have signed it.
  assert.equal(
    signedBy(['whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', secret], headers, body, then),
    true,
  );
  const several = { ...headers, signature: `v2,x v1,AAAA ${headers.signature}` };
  assert.equal(signedBy([secret], several, body, then), true);
  assert.equal(signedBy([secret], headers, Buffer.from(`${body} `), then), false);
  assert.equal(signedBy([secret], { ...headers, id: 'msg_other' }, body, then), false);
  assert.equal(signedBy([secret], headers, body, then + 6 * 60_000), false);
  assert.equal(signedBy([secret], headers, body, then - 6 * 60_000), false);
  assert.equal(signedBy([secret], { ...headers, signature: undefined }, body, then), false);
  assert.equal(signedBy([], headers, body, then), false);
});

test('protection acts at the volumes a small business sends', () => {
  const of = (emails, bounced = 0, complained = 0) => ({ emails, bounced, complained });
  assert.equal(workspaceProblem(of(5, 2, 1)), null);
  assert.equal(workspaceProblem(of(8, 0, 2)), 'complaints');
  assert.equal(workspaceProblem(of(10, 3)), 'bounces');
  assert.equal(workspaceProblem(of(30, 3)), 'bounces');
  assert.equal(workspaceProblem(of(100, 3)), null);
  assert.equal(workspaceProblem(of(250, 10)), 'bounces');
  assert.equal(workspaceProblem(of(1_000, 10)), null);
  assert.equal(platformProblem(of(500, 0, 1), 1), null);
  assert.equal(platformProblem(of(500, 0, 2), 1), null, 'one workspace’s, which is held instead');
  assert.equal(platformProblem(of(500, 0, 2), 2), 'complaints');
  assert.equal(platformProblem(of(100_000, 0, 2), 2), null);
  assert.equal(platformProblem(of(100_000, 0, 3), 1), 'complaints');
  assert.equal(platformProblem(of(60, 5), 0), 'bounces');
  assert.equal(platformProblem(of(1_000, 5), 0), null);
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
