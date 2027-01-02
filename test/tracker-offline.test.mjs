import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startBrowser } from './tracker-fixture.mjs';

/** What happens to visits while a browser has no connection, or a bad one, and afterwards. */

const second = 1_000;
const minute = 60 * second;
const hour = 60 * minute;
const site = 'https://www.example.test';

/**
 * What the server makes of what reached it: it knows a visitor from the registration on, keeps an
 * event once by its reference, and refuses a visit that was withdrawn.
 */
const received = (browser) => {
  const known = new Set();
  const closed = new Set();
  const visits = new Map();
  for (const { url, body, lost } of browser.requests) {
    if (lost) {
      continue;
    }
    if (url.endsWith('/withdraw')) {
      for (const session of body.sessions) {
        closed.add(session);
      }
    }
    if (!url.endsWith('/events')) {
      continue;
    }
    if (body.deletionKey) {
      known.add(body.visitor);
    }
    if (!known.has(body.visitor) || closed.has(body.session)) {
      continue;
    }
    const events = visits.get(body.session)?.events ?? new Map();
    visits.set(body.session, { start: body.start, events });
    for (const { id, path, n, t } of body.events) {
      events.set(id, { path, n, ago: body.sent - t });
    }
  }
  return [...visits.values()].map(({ start, events }) => ({
    start,
    paths: [...events.values()].sort((a, b) => a.n - b.n).map(({ path }) => path),
    ago: [...events.values()].sort((a, b) => a.n - b.n).map(({ ago }) => ago),
  }));
};
const pathsOf = (browser) => received(browser).map(({ paths }) => paths);
const registrations = (browser) => browser.events().filter(({ deletionKey }) => deletionKey);
/** Time passes as it does: a second at a time, or a minute where nothing is due. */
const pass = async (browser, ms, step = second) => {
  for (let passed = 0; passed < ms; passed += step) {
    await browser.advance(step);
  }
};
/** The key is in registrations and deletions only, each with the first event alone. */
const keyKept = (browser) => {
  for (const { deletionKey, events } of browser.events()) {
    assert.ok(!deletionKey || (events.length === 1 && events[0].n === 1));
  }
  const sessions = registrations(browser).map(({ session }) => session);
  for (const session of new Set(sessions)) {
    assert.ok(sessions.filter((other) => other === session).length <= 5, 'five at most');
  }
};
const consented = (browser, url = `${site}/first`) => {
  const page = browser.open({ url });
  page.nithly('consent', 'granted');
  return page;
};

test('hours without a connection use up nothing, and everything arrives once, with its own time', async () => {
  for (const hours of [0.5, 3, 19]) {
    const browser = startBrowser();
    browser.connect(false);
    const page = consented(browser, `${site}/first?utm_source=whatsapp&utm_campaign=promo`);
    await pass(browser, minute);
    page.navigate('/second');
    await pass(browser, hours * hour, minute);
    assert.equal(browser.requests.length, 1, 'one attempt, in case the browser is wrong');
    browser.connect(true);
    await pass(browser, 10 * second);
    const [visit, ...others] = received(browser);
    assert.deepEqual([visit.paths, others], [['/first', '/second'], []]);
    assert.equal(visit.start.utm.campaign, 'promo');
    assert.ok(Math.abs(visit.ago[0] - visit.ago[1] - minute) < 2 * second);
    assert.ok(Math.abs(visit.ago[0] - hours * hour - minute) < 15 * second);
    assert.equal(registrations(browser).length, 2);
    // Nothing is left that would be sent again.
    const sent = browser.requests.length;
    await pass(browser, hour, minute);
    assert.equal(browser.requests.length, sent);
    keyKept(browser);
  }
});

test('what is older than 20 hours is dropped, on the device too', async () => {
  const browser = startBrowser();
  browser.connect(false);
  const page = consented(browser);
  page.navigate('/second');
  await pass(browser, 20 * hour + 5 * minute, minute);
  browser.connect(true);
  await pass(browser, hour, minute);
  assert.equal(registrations(browser).length, 1);
  assert.deepEqual(received(browser), []);
  assert.equal(browser.record().visit.p, undefined);
});

test('a page that was open all along goes on with a new visit, and the one before isn’t lost', async () => {
  const browser = startBrowser();
  browser.connect(false);
  const page = consented(browser, `${site}/first?utm_source=whatsapp&utm_campaign=promo`);
  page.navigate('/second');
  await pass(browser, 45 * minute, minute);
  page.navigate('/back');
  await pass(browser, minute);
  browser.connect(true);
  await pass(browser, 15 * second);
  const visits = received(browser);
  assert.deepEqual(visits.map(({ paths }) => paths).sort(), [['/back'], ['/first', '/second']]);
  const former = visits.find(({ paths }) => paths.length === 2);
  assert.equal(former.start.utm.campaign, 'promo');
  assert.ok(former.ago[0] > 45 * minute);
  keyKept(browser);
});

test('a browser that wrongly says it is offline is counted like any other', async () => {
  const browser = startBrowser();
  browser.state.says = false;
  const page = consented(browser);
  await browser.settle();
  page.navigate('/second');
  await pass(browser, 6 * second);
  assert.deepEqual(pathsOf(browser), [['/first', '/second']]);
  // The next page has no such proof. Its event goes as it is left.
  page.leave();
  const next = consented(browser, `${site}/third`);
  await pass(browser, 6 * second);
  next.leave();
  assert.deepEqual(pathsOf(browser), [['/first', '/second', '/third']]);
  assert.equal(registrations(browser).length, 1);
});

test('a browser that wrongly says it is online gets there without being told', async () => {
  for (const [offlineFor, within] of [
    [3 * second, 5],
    [minute, 50],
    [20 * minute, 15 * 60],
  ]) {
    const browser = startBrowser();
    browser.state.online = false;
    const page = consented(browser);
    page.navigate('/second');
    await pass(browser, offlineFor);
    browser.state.online = true;
    let waited = 0;
    while (pathsOf(browser).flat().length < 2) {
      await browser.advance(second);
      waited += 1;
      assert.ok(waited <= within, `${offlineFor}: ${waited}`);
    }
    assert.deepEqual(pathsOf(browser), [['/first', '/second']]);
    keyKept(browser);
  }
});

test('later pages wait for a connection as well, in order, and go in full messages', async () => {
  for (const says of [false, true]) {
    const browser = startBrowser();
    const page = consented(browser);
    await browser.settle();
    browser.state.online = false;
    browser.state.says = says;
    const pages = Array.from({ length: 45 }, (_, index) => `/page-${index}`);
    for (const path of pages) {
      page.navigate(path);
      await browser.advance(second);
    }
    const tries = browser.requests.length;
    assert.ok(tries <= 5, `${tries} while nothing gets through`);
    // The tab is left for a moment: that loses nothing.
    page.hide();
    page.hide();
    browser.connect(true);
    await pass(browser, 90 * second);
    assert.deepEqual(pathsOf(browser), [['/first', ...pages]]);
    assert.ok(browser.requests.every(({ body }) => (body.events?.length ?? 0) <= 20));
    const sent = browser.requests.length;
    await pass(browser, hour, minute);
    assert.equal(browser.requests.length, sent);
  }
});

test('a connection that comes and goes never uses up the attempts, whatever the browser says', async () => {
  for (const reaches of [false, true]) {
    const browser = startBrowser();
    browser.connect(false);
    const page = consented(browser);
    const form = page.form();
    for (let round = 0; round < 60; round += 1) {
      // Online for two seconds, in which nothing gets through, or only the last time.
      browser.connect(true);
      browser.state.online = reaches && round > 40;
      if (round % 10 === 0) {
        page.navigate(`/page-${round}`);
        await form.ask();
      }
      await pass(browser, 2 * second);
      browser.connect(false);
      await pass(browser, second);
    }
    keyKept(browser);
    browser.connect(true);
    await pass(browser, 31 * minute);
    const visits = received(browser);
    assert.ok(visits.length <= 1);
    if (reaches) {
      assert.deepEqual(visits[0].paths, [
        '/first',
        ...[0, 10, 20, 30, 40, 50].map((round) => `/page-${round}`),
      ]);
    }
  }
});

test('that a message arrived isn’t taken for its being accepted', async () => {
  // Everything gets there, and the server takes none of it: as at a day’s limit.
  const browser = startBrowser();
  browser.state.ok = false;
  const page = consented(browser);
  await pass(browser, minute);
  page.navigate('/second');
  await pass(browser, hour);
  const { visit } = browser.record();
  assert.equal(visit.k, undefined, 'only the server’s own word registers a visit');
  assert.equal(registrations(browser).length, 5);
  // Later events went once, as well as can be known, and changed nothing about that.
  assert.deepEqual(
    browser.paths().filter((path) => path === '/second'),
    ['/second'],
  );
  keyKept(browser);
});

test('an answer that never comes back makes nothing double', async () => {
  const browser = startBrowser();
  browser.state.answers = false;
  const page = consented(browser);
  page.navigate('/second');
  await pass(browser, 30 * second);
  page.hide();
  page.navigate('/third');
  browser.state.answers = true;
  await pass(browser, 2 * minute);
  assert.ok(registrations(browser).length > 1);
  const ids = new Set(browser.events().flatMap(({ events }) => events.map(({ id }) => id)));
  assert.equal(ids.size, 3, 'the same event has the same reference each time');
  assert.equal(new Set(browser.events().map(({ session }) => session)).size, 1);
  assert.deepEqual(pathsOf(browser), [['/first', '/second', '/third']]);
  // The same for later pages, whose messages say nothing but whether they arrived.
  browser.state.answers = false;
  page.navigate('/fourth');
  await pass(browser, minute);
  browser.state.answers = true;
  await pass(browser, 6 * minute);
  assert.deepEqual(pathsOf(browser), [['/first', '/second', '/third', '/fourth']]);
});

test('forms that are tried again and again leave attempts for when the connection is back', async () => {
  for (const says of [false, true]) {
    const browser = startBrowser();
    browser.state.online = false;
    browser.state.says = says;
    const page = consented(browser);
    const form = page.form();
    for (let times = 0; times < 30; times += 1) {
      assert.ok(await form.ask(), 'a form is answered at once all the same');
      await pass(browser, 3 * second);
    }
    assert.ok(registrations(browser).length <= (says ? 4 : 2));
    browser.connect(true);
    await pass(browser, 16 * second);
    assert.deepEqual(pathsOf(browser), [['/first']]);
    keyKept(browser);
  }
});

test('a reload, and a page opened later, finish what waited: one visit', async () => {
  const browser = startBrowser();
  browser.connect(false);
  const page = consented(browser);
  await pass(browser, minute);
  page.leave();
  const reloaded = consented(browser);
  await pass(browser, minute);
  reloaded.leave();
  assert.equal(registrations(browser).length <= 2, true);
  browser.connect(true);
  consented(browser, `${site}/third`);
  await pass(browser, 10 * second);
  const [visit, ...others] = received(browser);
  assert.deepEqual(others, []);
  // The reload was seen offline and its page is gone: only a visit's first page waits on the device.
  assert.deepEqual(visit.paths, ['/first', '/third']);
  keyKept(browser);
});

test('a browser closed without a connection: counted when the visitor returns within 20 hours', async () => {
  for (const [after, expected] of [
    [10 * minute, [['/first', '/later']]],
    [3 * hour, [['/first'], ['/later']]],
    [21 * hour, [['/later']]],
  ]) {
    const browser = startBrowser();
    browser.connect(false);
    const page = consented(browser);
    page.navigate('/second');
    await pass(browser, 10 * second);
    page.leave();
    await browser.advance(after);
    browser.connect(true);
    // Nothing is sent before the business's tool says again that the visitor agreed.
    const before = browser.requests.length;
    const back = browser.open({ url: `${site}/later` });
    await pass(browser, 10 * second);
    assert.equal(browser.requests.length, before);
    back.nithly('consent', 'granted');
    await pass(browser, 10 * second);
    assert.deepEqual(pathsOf(browser).sort(), expected, String(after));
    keyKept(browser);
  }
});

test('nothing that waited is sent after a withdrawal or deletion, wherever it was made', async () => {
  for (const how of ['denied', 'forget', 'other tab', 'later page']) {
    for (const registered of [false, true]) {
      const browser = startBrowser();
      if (!registered) {
        browser.connect(false);
      }
      const page = consented(browser);
      const form = page.form();
      await browser.settle();
      const other = browser.open({ url: `${site}/other` });
      browser.connect(false);
      page.navigate('/second');
      await form.ask();
      await pass(browser, 40 * minute, minute);
      // A second visit, with the first one still waiting.
      page.navigate('/third');
      await pass(browser, second);
      const seen = [...new Set(browser.events().map(({ session }) => session))];
      let keys = [browser.record().key];
      if (how === 'later page') {
        page.leave();
        browser.open({ url: `${site}/later` }).nithly('consent', 'denied');
      } else if (how === 'forget') {
        page.nithly('forget');
      } else {
        (how === 'denied' ? page : other).nithly('consent', 'denied');
      }
      const before = browser.events().length;
      page.navigate('/after');
      assert.equal(await form.ask(), null);
      for (const online of [true, false, true]) {
        browser.connect(online);
        page.hide();
        await pass(browser, 10 * minute, 10 * second);
      }
      await pass(browser, 21 * hour, minute);
      const label = `${how}, ${registered}`;
      assert.equal(browser.events().length, before, label);
      assert.ok(!JSON.stringify(browser.kept()).includes('/first'), label);
      const ended = browser.withdrawals().flatMap(({ sessions }) => sessions);
      assert.ok(ended.length > 0, label);
      if (how === 'denied' || how === 'forget') {
        assert.ok(
          seen.every((session) => ended.includes(session)),
          `${label}: also the visit before`,
        );
      }
      keys = how === 'forget' ? keys : [];
      assert.deepEqual([...new Set(browser.deletions().flatMap(({ keys: all }) => all))], keys);
    }
  }
});

test('a message that fails while consent is withdrawn isn’t put back, also if consent is given again', async () => {
  const browser = startBrowser();
  const page = consented(browser);
  await browser.settle();
  let fail;
  browser.state.held = new Promise((resolve) => {
    fail = resolve;
  });
  page.navigate('/held');
  await browser.advance(5 * second);
  assert.ok(browser.paths().includes('/held'));
  page.nithly('consent', 'denied');
  page.nithly('consent', 'granted');
  browser.state.online = false;
  fail();
  await browser.settle();
  browser.state.held = null;
  browser.connect(true);
  await pass(browser, 5 * minute);
  const held = browser
    .events()
    .flatMap(({ visitor, events }) => events.map((event) => ({ visitor, ...event })))
    .filter(({ path }) => path === '/held');
  // Once for the visitor who withdrew, before that, and the new one's own.
  assert.equal(held.filter(({ visitor }) => visitor === held[0].visitor).length, 1);
  assert.equal(new Set(held.map(({ id }) => id)).size, 2);
});
