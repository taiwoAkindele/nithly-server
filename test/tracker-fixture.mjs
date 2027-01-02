import { webcrypto } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import { trackerAsset, trackerPath } from '../dist/modules/analytics/tracker.js';

export const origin = 'https://forms.example.test';
export const trackingId = '3f2b8c1e-5d4a-4b6f-9e8d-7c6b5a4f3e2d';
export const otherId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
export const recordKey = `nithly:v2:${trackingId}`;
const minute = 60_000;

/** What a browser keeps for one website, seen by all its tabs. */
class Storage {
  items = new Map();
  blocked = false;
  full = false;
  changed = () => {};
  view(tab) {
    const readable = () => {
      if (this.blocked) {
        throw new Error('SecurityError');
      }
    };
    return {
      getItem: (key) => {
        readable();
        return (tab.behind ?? this.items).get(key) ?? null;
      },
      setItem: (key, value) => {
        readable();
        if (this.full) {
          throw new Error('QuotaExceededError');
        }
        this.items.set(key, String(value));
        tab.behind?.set(key, String(value));
        this.changed(tab, key, String(value));
      },
      removeItem: (key) => {
        readable();
        tab.behind?.delete(key);
        if (this.items.delete(key)) {
          this.changed(tab, key, null);
        }
      },
    };
  }
}

/**
 * A browser with the tracking script on every page it opens, in a sandbox: just enough of one for
 * the script. Its tabs share their storage; time passes only when told to; every request is
 * recorded, and answered, held back or lost as the test says. Synthetic data only.
 */
export const startBrowser = () => {
  const local = new Storage();
  const tabs = [];
  const requests = [];
  /** `answers`: what arrives is answered, and the browser hears it. */
  const state = {
    online: true,
    says: true,
    answers: true,
    ok: true,
    held: null,
    now: 1_800_000_000_000,
    steady: 1_000,
  };
  local.changed = (from, key, newValue) => {
    for (const tab of tabs) {
      // A tab that sleeps hears of nothing until it wakes.
      if (tab !== from && tab.behind) {
        tab.missed.push({ key, newValue });
      } else if (tab !== from && !tab.asleep && !tab.closed) {
        tab.fire('window', 'storage', { key, newValue });
      }
    }
  };

  const open = ({
    url = 'https://www.example.test/',
    referrer = '',
    tag = 'current',
    queue = [],
    privacyControl = false,
    automated = false,
    collects = true,
    width = 1280,
  } = {}) => {
    let address = new URL(url);
    const listeners = { window: {}, document: {} };
    const on = (target) => (type, listener) => {
      (listeners[target][type] ??= []).push(listener);
    };
    const element = { getAttribute: (name) => (name === 'data-tracking-id' ? trackingId : null) };
    const frames = [];
    const timers = new Map();
    let lastTimer = 0;
    const tab = { asleep: false, closed: false };
    const own = new Storage();
    const record = (target, body, readable) => {
      const request = { url: target, body: JSON.parse(body), readable, lost: !state.online };
      requests.push(request);
      return request;
    };
    const sandbox = {
      localStorage: local.view(tab),
      sessionStorage: own.view(tab),
      navigator: {
        globalPrivacyControl: privacyControl,
        webdriver: automated,
        // What the browser says of its connection, which can differ from what is (`state.online`).
        get onLine() {
          return state.says;
        },
        sendBeacon: (target, body) => {
          record(target, body, false);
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
        querySelectorAll: () => frames,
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
      screen: { width },
      innerWidth: width,
      crypto: webcrypto,
      performance: { now: () => state.steady },
      Date: { now: () => state.now },
      btoa,
      URL,
      URLSearchParams,
      JSON,
      fetch: async (target, { body, mode }) => {
        const request = record(target, body, mode !== 'no-cors');
        await state.held;
        if (!state.online) {
          throw new TypeError('Failed to fetch');
        }
        request.lost = false;
        if (!state.answers) {
          throw new TypeError('Failed to fetch');
        }
        return { ok: state.ok };
      },
      setTimeout: (callback, ms) => {
        lastTimer += 1;
        timers.set(lastTimer, { callback, at: state.now + ms });
        return lastTimer;
      },
      clearTimeout: (timer) => timers.delete(timer),
      addEventListener: on('window'),
    };
    sandbox.window = sandbox;
    if (queue.length) {
      sandbox.nithly = Object.assign(() => {}, { q: queue });
    }
    const fire = (target, type, event = {}) => {
      for (const listener of listeners[target][type] ?? []) {
        listener(event);
      }
    };
    const run = () => {
      for (const [id, { callback, at }] of [...timers]) {
        if (at <= state.now && timers.delete(id)) {
          callback();
        }
      }
    };
    Object.assign(tab, {
      sandbox,
      fire,
      run,
      nithly: (...args) => sandbox.nithly(...args),
      navigate: (next, method = 'pushState') => {
        sandbox.history[method]({}, '', next);
        run();
      },
      back: (next) => {
        address = new URL(next, address);
        fire('window', 'popstate');
      },
      /** The visitor leaves: queued events are sent. */
      leave: () => {
        fire('window', 'pagehide');
        tab.closed = true;
      },
      hide: () => {
        sandbox.document.visibilityState = 'hidden';
        fire('document', 'visibilitychange');
        sandbox.document.visibilityState = 'visible';
      },
      /**
       * From now on this tab sees what others change only once the returned function is called, as
       * where the browser runs tabs in processes of their own.
       */
      lag: () => {
        tab.behind = new Map(local.items);
        tab.missed = [];
        return () => {
          tab.behind = undefined;
          for (const event of tab.missed) {
            fire('window', 'storage', event);
          }
        };
      },
      /** A form embedded in the page. `ask` is what it does as it is sent: it waits a moment. */
      form: () => {
        const answers = [];
        const source = {
          postMessage: (data, target) => answers.push({ ...data, target }),
        };
        frames.push({ contentWindow: source });
        const say = (data, from = origin) => {
          fire('window', 'message', { origin: from, source, data });
          return answers.pop();
        };
        return {
          say,
          ready: () => say({ type: 'nithly:form-ready' })?.type === 'nithly:answers',
          ask: async (meanwhile = () => {}) => {
            const before = answers.length;
            const at = say({ type: 'nithly:form-sending', id: 7 });
            if (at) {
              return at.session;
            }
            meanwhile();
            state.now += 50;
            state.steady += 50;
            run();
            return answers.length > before ? answers.pop().session : undefined;
          },
        };
      },
    });
    tabs.push(tab);
    createContext(sandbox);
    runInContext(trackerAsset(origin, collects).body, sandbox);
    run();
    return tab;
  };

  const of = (kind) => requests.filter(({ url }) => url.endsWith(`/${kind}`));
  return {
    local,
    state,
    requests,
    open,
    /** Lets time pass, and what waits for it happen. `asleep`: the steady timer stands still. */
    advance: async (ms, { asleep = false } = {}) => {
      state.now += ms;
      state.steady += asleep ? 0 : ms;
      for (const tab of tabs) {
        if (!tab.closed) {
          tab.run();
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    /** The connection goes or comes back, and each page hears of it. */
    connect: (online) => {
      state.online = online;
      state.says = online;
      for (const tab of tabs.filter(({ closed, asleep }) => !closed && !asleep)) {
        tab.fire('window', online ? 'online' : 'offline');
      }
    },
    settle: () => new Promise((resolve) => setImmediate(resolve)),
    events: () => of('events').map(({ body }) => body),
    withdrawals: () => of('withdraw').map(({ body }) => body),
    deletions: () => of('forget').map(({ body }) => body),
    paths: () => of('events').flatMap(({ body }) => body.events.map(({ path }) => path)),
    /** Everything any page keeps in the browser. */
    kept: () =>
      Object.fromEntries([...local.items].map(([key, value]) => [key, JSON.parse(value)])),
    deletionKeys: () => JSON.parse(local.items.get('nithly:v1:d') ?? '[]').map(({ k }) => k),
    record: () => JSON.parse(local.items.get(recordKey) ?? 'null'),
    minute,
  };
};
