import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { systemScope } from '../../platform/access/scopes.js';
import { WebsiteCatalog } from '../websites/index.js';
import { AnalyticsRepository } from './analytics.repository.js';
import { noteEveryMs } from './counting-record.js';
import { trackerPath } from './tracker.js';

export class CheckRefused extends Error {}

const trackingBase = '/api/v1/public/analytics';
/** Long enough for every server that counts to say so once more. */
export const watchForMs = noteEveryMs + 60_000;
const askEveryMs = 5_000;
const reference = (bytes: number) => randomBytes(bytes).toString('base64url');

type Answer = { status: number; allowed: string | null; text: string };
const none: Answer = { status: 0, allowed: null, text: '' };

/**
 * Whether the deployment takes in visits, asked as a visitor's browser would ask: for a website
 * that exists, from its own verified address, with a message that would be taken. A wrong address
 * answers 404 too, so a 404 counts only beside an answer that the same server gives for the same
 * website while analytics is off.
 *
 * One answer comes from one server. So it asks again and again on new connections, and watches the
 * record that every server writes to while it counts: see CountingRecord.
 */
@Injectable()
export class CollectionCheck {
  constructor(
    private readonly websites: WebsiteCatalog,
    private readonly analytics: AnalyticsRepository,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private async website(orgId: string, websiteId: string) {
    const scope = systemScope(orgId, 'support_tool');
    const [trackingId] = await this.websites.trackingIds(scope, websiteId);
    const target = trackingId ? await this.websites.trackingTarget(trackingId) : null;
    const origin = this.config.surfaces.public?.origin;
    const [hostname] = target?.hostnames ?? [];
    if (!trackingId || !target) {
      throw new CheckRefused('This workspace has no website with this ID.');
    }
    if (!origin) {
      throw new CheckRefused('Set PUBLIC_ORIGIN to the deployment’s public address.');
    }
    if (!hostname || target.archived || !target.settings.enabled) {
      throw new CheckRefused(
        'Choose a website that is verified, not archived, and has “Count visits” on. Another one proves nothing.',
      );
    }
    return { trackingId, origin, from: `https://${hostname}` };
  }

  /** `off`: watches until it can say so, or finds that visits are taken. `on`: asks once. */
  async run({
    orgId,
    websiteId,
    expect,
    watchMs = watchForMs,
    everyMs = askEveryMs,
    send = fetch,
  }: {
    orgId: string;
    websiteId: string;
    expect: 'on' | 'off';
    watchMs?: number;
    everyMs?: number;
    send?: typeof fetch;
  }) {
    const { trackingId, origin, from } = await this.website(orgId, websiteId);
    const ask = async (path: string, body?: unknown): Promise<Answer> => {
      try {
        const answer = await send(`${origin}${path}`, {
          method: body ? 'POST' : 'GET',
          headers: {
            Connection: 'close',
            ...(body !== undefined && {
              Origin: from,
              'Content-Type': 'text/plain;charset=UTF-8',
              'User-Agent': 'Mozilla/5.0 (Nithly collection check)',
            }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        });
        return {
          status: answer.status,
          allowed: answer.headers.get('access-control-allow-origin'),
          text: await answer.text(),
        };
      } catch {
        return none;
      }
    };
    const through = async () => {
      const record = await this.analytics.counting.findOne({ _id: 'service' });
      return Math.max(0, ...(record?.periods ?? []).map((period) => period.through.getTime()));
    };

    /** One visit as the script registers it. One that was taken is deleted again at once. */
    const visit = async () => {
      const deletionKey = reference(32);
      const now = Date.now();
      const { status, allowed } = await ask(`${trackingBase}/${trackingId}/events`, {
        ...{ v: 2, visitor: reference(16), session: reference(16), deletionKey },
        ...{ start: { landingPath: '/nithly-check' }, sent: 0, at: now },
        events: [{ id: reference(16), kind: 'page', path: '/nithly-check', n: 1, t: 0 }],
      });
      const taken = status === 204 && allowed === from;
      const removed =
        taken &&
        (await ask(`${trackingBase}/${trackingId}/forget`, { v: 2, keys: [deletionKey] }))
          .status === 204;
      return { status, taken, removed };
    };
    /** The same server knows this website, with analytics on or off: it ends a visit nobody made. */
    const known = async () => {
      const { status, allowed } = await ask(`${trackingBase}/${trackingId}/withdraw`, {
        ...{ v: 2, sessions: [reference(16)] },
      });
      return status === 204 && allowed === from;
    };
    const script = async () => {
      const { status, text } = await ask(`${trackerPath}?check=${reference(6)}`);
      const collects = /[,;]collects=(true|false)[,;]/.exec(text)?.[1];
      return status === 200 && collects ? collects : 'unknown';
    };

    const before = await through();
    const started = Date.now();
    const statuses: Record<string, number> = {};
    const scripts: Record<string, number> = {};
    const count = (into: Record<string, number>, what: string | number) => {
      into[what] = (into[what] ?? 0) + 1;
    };
    let [rounds, taken, left] = [0, 0, 0];
    let reached = true;
    do {
      if (rounds > 0) {
        await sleep(everyMs);
      }
      const [made, same, collects] = [await visit(), await known(), await script()];
      rounds += 1;
      count(statuses, made.status);
      count(scripts, collects);
      taken += made.taken ? 1 : 0;
      left += made.taken && !made.removed ? 1 : 0;
      reached &&= same;
    } while (expect === 'off' && statuses['404'] === rounds && Date.now() - started < watchMs);

    // A server that counts writes this every few minutes, whether or not an answer came from it.
    const noted = (await through()) > before;
    const problems = [
      ...(reached ? [] : ['website_not_recognised']),
      ...(expect === 'on'
        ? [
            ...(taken === rounds ? [] : ['visit_not_taken']),
            ...(scripts['true'] === rounds ? [] : ['script_not_collecting']),
          ]
        : [
            ...(statuses['404'] === rounds ? [] : ['visits_not_refused']),
            ...(scripts['false'] === rounds ? [] : ['script_collecting']),
            ...(noted ? ['a_server_still_counts'] : []),
            ...(Date.now() - started >= watchForMs || statuses['404'] !== rounds
              ? []
              : ['not_watched_long_enough']),
          ]),
      ...(left > 0 ? ['check_visit_not_deleted'] : []),
    ];
    return {
      publicOrigin: origin,
      website: websiteId,
      expected: expect,
      confirmed: problems.length === 0,
      problems,
      rounds,
      seconds: Math.round((Date.now() - started) / 1_000),
      answers: statuses,
      scripts,
      lastCounted: before > 0 ? new Date(await through()).toISOString() : null,
    };
  }
}
