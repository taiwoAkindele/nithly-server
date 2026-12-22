import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { test } from 'node:test';
import { lookupTxt } from '../dist/modules/websites/domain-lookup.js';

/**
 * A local DNS server over UDP, so the real resolver path runs without the network. `answers`
 * maps a name to TXT records (each an array of chunks), 'nxdomain', 'servfail' or 'silent'.
 */
const nameServer = async (context, answers) => {
  const socket = createSocket('udp4');
  socket.on('message', (query, peer) => {
    let offset = 12;
    const labels = [];
    while (query[offset] !== 0) {
      labels.push(query.subarray(offset + 1, offset + 1 + query[offset]).toString());
      offset += query[offset] + 1;
    }
    const question = query.subarray(12, offset + 5);
    const answer = answers[labels.join('.').toLowerCase()] ?? 'nxdomain';
    if (answer === 'silent') {
      return;
    }
    const records = Array.isArray(answer) ? answer : [];
    const rcode = answer === 'nxdomain' ? 3 : answer === 'servfail' ? 2 : 0;
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180 | rcode, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(records.length, 6);
    const body = records.map((chunks) => {
      const data = Buffer.concat(
        chunks.map((chunk) => Buffer.concat([Buffer.from([chunk.length]), Buffer.from(chunk)])),
      );
      const fixed = Buffer.alloc(12);
      fixed.writeUInt16BE(0xc00c, 0);
      fixed.writeUInt16BE(16, 2);
      fixed.writeUInt16BE(1, 4);
      fixed.writeUInt32BE(60, 6);
      fixed.writeUInt16BE(data.length, 10);
      return Buffer.concat([fixed, data]);
    });
    socket.send(Buffer.concat([header, question, ...body]), peer.port, peer.address);
  });
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  context.after(() => socket.close());
  return [`127.0.0.1:${socket.address().port}`];
};

const quick = (servers) => ({ servers, timeout: 200, tries: 1, deadline: 1_000 });

test('TXT lookups report records, absence and failure without throwing', async (context) => {
  const servers = await nameServer(context, {
    '_nithly-verification.shop.test': [['nithly-verification=', 'abc'], ['other=1']],
    'empty.test': [],
    'broken.test': 'servfail',
    'slow.test': 'silent',
  });

  assert.deepEqual(await lookupTxt('_nithly-verification.shop.test', quick(servers)), {
    kind: 'records',
    values: ['nithly-verification=abc', 'other=1'],
  });
  assert.deepEqual(await lookupTxt('missing.test', quick(servers)), { kind: 'missing' });
  assert.deepEqual(await lookupTxt('empty.test', quick(servers)), { kind: 'missing' });
  assert.deepEqual(await lookupTxt('broken.test', quick(servers)), { kind: 'failed' });

  const started = Date.now();
  assert.deepEqual(await lookupTxt('slow.test', quick(servers)), { kind: 'failed' });
  assert.ok(Date.now() - started < 1_500, 'a silent server is given up on within the deadline');

  const deadline = { ...quick(servers), timeout: 5_000, tries: 3, deadline: 300 };
  const capped = Date.now();
  assert.deepEqual(await lookupTxt('slow.test', deadline), { kind: 'failed' });
  assert.ok(Date.now() - capped < 1_000, 'the overall deadline wins over slow retries');
});
