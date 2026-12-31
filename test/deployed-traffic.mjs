/**
 * Sends responses to a real deployment while it is being replaced, as an integration would, and
 * then checks that each was stored exactly once. For staging, with made-up addresses only:
 *
 *   NITHLY_ENDPOINT=<the form's API address, from its Integrate page> \
 *   NITHLY_API_KEY=<a key made for this> NITHLY_EMAIL_FIELD=<the email question's ID> \
 *     node test/deployed-traffic.mjs [minutes, 10 unless said otherwise]
 *
 * Start it before the deployment. Ctrl+C ends it early, and it still checks. One response goes
 * out every five seconds, so that a key's limit of 300 in ten minutes isn't reached. One that
 * isn't answered, or is answered with 503, is sent again with the same key until it is.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const {
  NITHLY_ENDPOINT: endpoint,
  NITHLY_API_KEY: secret,
  NITHLY_EMAIL_FIELD: field,
} = process.env;
const minutes = Number(process.argv[2] ?? 10);
if (!endpoint || !secret || !field || !(minutes > 0 && minutes <= 30)) {
  process.stderr.write('Set NITHLY_ENDPOINT, NITHLY_API_KEY and NITHLY_EMAIL_FIELD.\n');
  process.exit(2);
}
const run = randomUUID().slice(0, 8);
const print = (text) =>
  process.stdout.write(`${new Date().toISOString().slice(11, 19)}  ${text}\n`);

const post = async ({ key, email }) => {
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ answers: { [field]: email } }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, id: body.submissionId ?? body.id, code: body.code };
  } catch {
    return { status: 0 };
  }
};
const refusals = [];
/** Until it is stored. Anything but a refusal that says "later" ends the run. */
const deliver = async (entry) => {
  while (true) {
    const { status, id, code } = await post(entry);
    if (status >= 200 && status < 300 && id) {
      return id;
    }
    if (![0, 429, 502, 503, 504].includes(status)) {
      throw new Error(`Answered ${status} ${code ?? ''}`);
    }
    refusals.push(Date.now());
    entry.repeated = true;
    print(status === 0 ? 'no answer; trying again' : `answered ${status}; trying again`);
    await sleep(status === 429 ? 30_000 : 2_000);
  }
};

let stopped = false;
process.once('SIGINT', () => {
  stopped = true;
  print('Stopping. Checking what was sent…');
});
const end = Date.now() + minutes * 60_000;
const sent = [];
const waiting = [];
print(`Run ${run}. Search for ${run} in the form's responses to see them.`);
while (!stopped && Date.now() < end) {
  const entry = { key: randomUUID(), email: `deploy-${run}-${sent.length}@example.test` };
  sent.push(entry);
  waiting.push(
    deliver(entry).then(
      (id) => {
        entry.id = id;
      },
      (error) => {
        entry.failed = error.message;
        print(error.message);
        stopped = true;
      },
    ),
  );
  await sleep(5_000);
}
await Promise.all(waiting);

// Asked for again with the same key, each must be the very same response.
let different = 0;
for (const entry of sent.filter(({ id }) => id)) {
  different += (await deliver(entry)) === entry.id ? 0 : 1;
  await sleep(200);
}
const stored = new Set(sent.flatMap(({ id }) => id ?? []));
const seconds = refusals.length ? Math.round((refusals.at(-1) - refusals[0]) / 1_000) : 0;
print(`${sent.length} sent, ${stored.size} stored, ${different} stored twice.`);
print(`${sent.filter(({ repeated }) => repeated).length} had to be sent more than once.`);
print(`${refusals.length} refusals, over ${seconds} seconds.`);
const passed = stored.size === sent.length && different === 0;
print(
  passed ? `PASSED. The form must show exactly ${sent.length} responses for ${run}.` : 'FAILED.',
);
process.exitCode = passed ? 0 : 1;
