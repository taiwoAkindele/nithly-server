import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { trackerAsset, trackerPath } from '../dist/modules/analytics/tracker.js';

const origin = 'https://forms.example.test';
const trackingId = '3f2b8c1e-5d4a-4b6f-9e8d-7c6b5a4f3e2d';
const otherId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

class Storage {
  #items = new Map();
  getItem(key) {
    return this.#items.has(key) ? this.#items.get(key) : null;
  }
  setItem(key, value) {
    this.#items.set(key, String(value));
  }
  removeItem(key) {
    this.#items.delete(key);
  }
  get size() {
    return this.#items.size;
  }
}

/**
 * A page with the tracking script, in a sandbox: just enough of a browser for the script, with
 * every request it sends recorded. Synthetic data only.
 */
const page = ({
  url = 'https://www.example.test/',
  referrer = '',
  tag = 'current',
  queue = [],
  privacyControl = false,
  automated = false,
} = {}) => {
  let address = new URL(url);
  const sent = [];
  const listeners = { window: {}, document: {} };
  const on = (target) => (type, listener) => {
    (listeners[target][type] ??= []).push(listener);
  };
  const element = { getAttribute: (name) => (name === 'data-tracking-id' ? trackingId : null) };
  const timers = new Set();
  const sandbox = {
    localStorage: new Storage(),
    sessionStorage: new Storage(),
    navigator: {
      globalPrivacyControl: privacyControl,
      webdriver: automated,
      sendBeacon: (target, body) => {
        sent.push({ url: target, body: JSON.parse(body) });
        return true;
      },
    },
    document: {
      referrer,
      visibilityState: 'visible',
      currentScript: tag === 'current' ? element : null,
      querySelector: (selector) =>
        tag === 'selector' &&
        selector.includes('data-tracking-id') &&
        selector.includes(trackerPath)
          ? element
          : null,
      querySelectorAll: () => [],
      addEventListener: on('document'),
    },
    location: {
      get pathname() {
        return address.pathname;
      },
      get search() {
        return address.search;
      },
      get hostname() {
        return address.hostname;
      },
    },
    history: {
      pushState(_state, _title, next) {
        address = new URL(next, address);
      },
      replaceState(_state, _title, next) {
        address = new URL(next, address);
      },
    },
    screen: { width: 1280 },
    innerWidth: 1280,
    crypto: webcrypto,
    btoa,
    URL,
    URLSearchParams,
    JSON,
    fetch: () => {
      throw new Error('sendBeacon is available');
    },
    setTimeout: (callback, ms) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        callback();
      }, ms);
      timer.unref();
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      clearTimeout(timer);
      timers.delete(timer);
    },
    addEventListener: on('window'),
  };
  sandbox.window = sandbox;
  if (queue.length) {
    sandbox.nithly = Object.assign(() => {}, { q: queue });
  }
  createContext(sandbox);
  runInContext(trackerAsset(origin).body, sandbox);
  const fire = (target, type, event = {}) => {
    for (const listener of listeners[target][type] ?? []) {
      listener(event);
    }
  };
  return {
    sandbox,
    sent,
    nithly: (...args) => sandbox.nithly(...args),
    navigate: async (next, method = 'pushState') => {
      sandbox.history[method]({}, '', next);
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    back: (next) => {
      address = new URL(next, address);
      fire('window', 'popstate');
    },
    /** The visitor leaves: queued events are sent. */
    leave: () => fire('window', 'pagehide'),
    events: () => sent.filter(({ url: target }) => target.endsWith('/events')),
    paths: () =>
      sent
        .filter(({ url: target }) => target.endsWith('/events'))
        .flatMap(({ body }) => body.events.map((event) => event.path)),
    stored: () => sandbox.localStorage.size + sandbox.sessionStorage.size,
    /** The tracking identifiers, and the restricted deletion credentials kept apart from them. */
    identifiers: () => ({
      visitor: sandbox.localStorage.getItem('nithly:v1'),
      visit: sandbox.sessionStorage.getItem('nithly:v1:s'),
    }),
    deletionKeys: () =>
      (JSON.parse(sandbox.localStorage.getItem('nithly:v1:d')) ?? []).map(({ k }) => k),
  };
};

test('the one-tag snippet: the tracking ID comes from the script’s own tag, and nothing is sent or stored before consent', async () => {
  const visit = page();
  await visit.navigate('/pricing');
  visit.leave();
  assert.equal(visit.sent.length, 0);
  assert.equal(visit.stored(), 0);

  visit.nithly('consent', 'granted');
  visit.leave();
  const [batch] = visit.events();
  assert.equal(batch.url, `${origin}/api/v1/public/analytics/${trackingId}/events`);
  assert.deepEqual(visit.paths(), ['/pricing']);
  assert.ok(visit.stored() > 0);

  // A tag manager inserts the tag, so the script finds it by its address.
  const managed = page({ tag: 'selector' });
  managed.nithly('consent', 'granted');
  managed.leave();
  assert.equal(managed.events()[0].url, `${origin}/api/v1/public/analytics/${trackingId}/events`);
});

test('the queue snippet still works, and the first tracking ID wins', () => {
  const visit = page({
    tag: 'none',
    queue: [
      ['init', otherId],
      ['consent', 'granted'],
    ],
  });
  visit.nithly('init', trackingId);
  visit.leave();
  assert.equal(visit.events()[0].url, `${origin}/api/v1/public/analytics/${otherId}/events`);
});

test('the arrival is kept in page memory until consent, so a later consent keeps the campaign', async () => {
  const visit = page({
    url: 'https://www.example.test/?utm_source=Test&utm_campaign=trial&email=x',
    referrer: 'https://www.google.com/search',
  });
  await visit.navigate('/pricing');
  await visit.navigate('/book-a-demo');
  assert.equal(visit.sent.length, 0, 'nothing is sent before consent');
  assert.equal(visit.stored(), 0, 'nothing is stored before consent');

  visit.nithly('consent', { analytics: true });
  visit.leave();
  const [batch] = visit.events();
  assert.deepEqual(batch.body.start, {
    landingPath: '/',
    device: 'desktop',
    referrer: 'www.google.com',
    utm: { source: 'Test', campaign: 'trial' },
  });
  assert.deepEqual(visit.paths(), ['/book-a-demo']);

  // Later pages of the same visit don't restart it or repeat the arrival.
  await visit.navigate('/contact');
  visit.leave();
  const later = visit.events()[1].body;
  assert.equal(later.session, batch.body.session);
  assert.equal(later.start, undefined);
});

test('single-page navigation counts one view per page, automatically or by hand', async () => {
  const visit = page();
  visit.nithly('consent', 'granted');
  await visit.navigate('/a');
  await visit.navigate('/a?tab=2', 'replaceState');
  await visit.navigate('/b');
  visit.back('/a');
  visit.leave();
  assert.deepEqual(visit.paths(), ['/', '/a', '/b', '/a']);

  visit.nithly('spa', false);
  await visit.navigate('/c');
  visit.leave();
  assert.deepEqual(visit.paths().slice(4), []);
  visit.nithly('page', '/c');
  visit.leave();
  assert.deepEqual(visit.paths().slice(4), ['/c']);
});

test('withdrawal stops collection and clears storage, the queue and the arrival, and deletes nothing', async () => {
  const visit = page({ url: 'https://www.example.test/?utm_source=Test' });
  visit.nithly('consent', 'granted');
  await visit.navigate('/pricing');
  visit.nithly('consent', 'denied');
  visit.leave();
  assert.equal(visit.sent.length, 0, 'queued events are discarded, and no deletion is requested');
  assert.deepEqual(visit.identifiers(), { visitor: null, visit: null });
  assert.equal(visit.deletionKeys().length, 1, 'only the deletion credential is kept');
  assert.equal(visit.nithly('session'), null);
  await visit.navigate('/after');
  visit.leave();
  assert.equal(visit.sent.length, 0);

  // Consenting again starts a new visitor, without the discarded arrival.
  visit.nithly('consent', 'granted');
  visit.leave();
  const [batch] = visit.events();
  assert.equal(batch.body.start.landingPath, '/after');
  assert.equal(batch.body.start.utm, undefined);
});

test('a random deletion key is made only after consent and registered only with a new visit', async () => {
  const visit = page();
  await visit.navigate('/pricing');
  visit.leave();
  assert.equal(visit.stored(), 0, 'no key before consent');

  visit.nithly('consent', 'granted');
  visit.leave();
  const [{ body: first }] = visit.events();
  assert.match(first.deletionKey, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(first.deletionKey, first.visitor);
  assert.ok(
    !first.deletionKey.includes(first.visitor) && !first.deletionKey.includes(first.session),
  );

  // Later batches of the visit carry only the tracking references.
  await visit.navigate('/contact');
  visit.leave();
  assert.equal(visit.events()[1].body.deletionKey, undefined);
  assert.equal(visit.events()[1].body.visitor, first.visitor);
});

test('nithly(“forget”) works before withdrawal: it asks once for this browser, then stops', () => {
  const visit = page();
  visit.nithly('consent', 'granted');
  visit.leave();
  const { deletionKey } = visit.events()[0].body;

  visit.nithly('forget');
  const forget = visit.sent.at(-1);
  assert.equal(forget.url, `${origin}/api/v1/public/analytics/${trackingId}/forget`);
  assert.deepEqual(forget.body, { v: 1, keys: [deletionKey] });
  assert.equal(visit.stored(), 0, 'the key is used up and every identifier cleared');
  visit.leave();
  assert.equal(visit.sent.length, 2, 'nothing is sent after it');

  // With nothing stored, there is nothing to ask for.
  visit.nithly('forget');
  assert.equal(visit.sent.length, 2);
});

test('nithly(“forget”) works after withdrawal, for every visitor this browser was, and never links them', async () => {
  const visit = page();
  visit.nithly('consent', 'granted');
  visit.leave();
  const first = visit.events()[0].body;
  visit.nithly('consent', 'denied');
  assert.deepEqual(visit.identifiers(), { visitor: null, visit: null });
  assert.deepEqual(visit.deletionKeys(), [first.deletionKey]);

  // Consenting again is a new visitor with a new key; the old key is never sent with events.
  visit.nithly('consent', 'granted');
  await visit.navigate('/again');
  visit.leave();
  const later = visit
    .events()
    .slice(1)
    .map(({ body }) => body);
  assert.ok(later.length > 0);
  for (const batch of later) {
    assert.notEqual(batch.visitor, first.visitor);
    assert.ok(!JSON.stringify(batch).includes(first.deletionKey));
  }
  const second = later[0].deletionKey;
  assert.match(second, /^[A-Za-z0-9_-]{43}$/u);
  visit.nithly('consent', 'denied');

  visit.nithly('forget');
  assert.deepEqual(visit.sent.at(-1).body, { v: 1, keys: [first.deletionKey, second] });
  assert.equal(visit.stored(), 0);
});

test('an automated browser (navigator.webdriver) is never tracked, whatever the consent', () => {
  const visit = page({ automated: true });
  visit.nithly('consent', 'granted');
  visit.leave();
  assert.equal(visit.sent.length, 0);
  assert.equal(visit.stored(), 0);
});

test('Global Privacy Control counts as no consent', () => {
  const visit = page({ privacyControl: true });
  visit.nithly('consent', 'granted');
  visit.leave();
  assert.equal(visit.sent.length, 0);
  assert.equal(visit.stored(), 0);
});
