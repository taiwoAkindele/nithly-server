import assert from 'node:assert/strict';
import { test } from 'node:test';
import { origin, otherId, recordKey, startBrowser, trackingId } from './tracker-fixture.mjs';

const campaign = (name, path = '/') =>
  `https://www.example.test${path}?utm_source=test&utm_campaign=${name}`;
/** The visit a form's reference is of, and how long after its beginning it was made. */
const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const read = (reference) => ({
  visit: reference.slice(0, 12),
  after:
    [...reference.slice(12, 17)].reduce((sum, digit) => sum * 64 + digits.indexOf(digit), 0) * 100,
});

test('the one-tag snippet: the tracking ID comes from the script’s own tag, and nothing is sent or stored before consent', () => {
  const browser = startBrowser();
  const page = browser.open();
  page.navigate('/pricing');
  page.hide();
  assert.equal(browser.requests.length, 0);
  assert.deepEqual(browser.kept(), {});

  page.nithly('consent', 'granted');
  assert.equal(
    browser.requests[0].url,
    `${origin}/api/v1/public/analytics/${trackingId}/events`,
    'the first event goes at once',
  );
  assert.deepEqual(browser.paths(), ['/pricing']);

  // A tag manager inserts the tag, so the script finds it by its address.
  const other = startBrowser();
  other.open({ tag: 'selector' }).nithly('consent', 'granted');
  assert.equal(other.requests[0].url, `${origin}/api/v1/public/analytics/${trackingId}/events`);
});

test('the queue snippet still works in either order, and the first tracking ID wins', () => {
  for (const queue of [
    [
      ['init', otherId],
      ['consent', 'granted'],
    ],
    [
      ['consent', 'granted'],
      ['init', otherId],
    ],
  ]) {
    const browser = startBrowser();
    browser.open({ tag: 'none', queue }).nithly('init', trackingId);
    assert.equal(browser.requests.length, 1);
    assert.equal(browser.requests[0].url, `${origin}/api/v1/public/analytics/${otherId}/events`);
  }
});

test('the arrival is kept in page memory until consent, and then sent with every message', async () => {
  const browser = startBrowser();
  const page = browser.open({
    url: `${campaign('trial')}&email=x`,
    referrer: 'https://www.google.com/search',
  });
  page.navigate('/pricing');
  page.navigate('/book-a-demo');
  assert.equal(browser.requests.length, 0, 'nothing is sent before consent');
  assert.deepEqual(browser.kept(), {}, 'nothing is stored before consent');

  page.nithly('consent', { analytics: true });
  page.navigate('/contact');
  page.hide();
  const [first, later] = browser.events();
  assert.deepEqual(first.start, {
    landingPath: '/',
    device: 'desktop',
    referrer: 'www.google.com',
    utm: { source: 'test', campaign: 'trial' },
  });
  assert.deepEqual(browser.paths(), ['/book-a-demo', '/contact']);
  // Whichever message is lost, the next one says it all.
  for (const name of ['visitor', 'session', 'start']) {
    assert.deepEqual(later[name], first[name], name);
  }
  await browser.settle();
});

/** The registration of a visit: its first event alone, with the deletion key. Nothing else has one. */
const registrations = (browser) => browser.events().filter((body) => 'deletionKey' in body);
const onlyRegistrations = (browser) => {
  for (const { body } of browser.requests) {
    if (!('keys' in body) && JSON.stringify(body).includes('deletionKey')) {
      assert.deepEqual(
        body.events.map(({ n }) => n),
        [1],
      );
    }
  }
  const secrets = new Set([
    ...registrations(browser).map(({ deletionKey }) => deletionKey),
    ...browser.deletions().flatMap(({ keys }) => keys),
  ]);
  for (const secret of secrets) {
    assert.ok(browser.requests.every(({ url }) => !url.includes(secret)));
    for (const { body } of browser.requests) {
      const rest = { ...body, deletionKey: undefined, keys: undefined };
      assert.ok(!JSON.stringify(rest).includes(secret));
    }
  }
};

test('only the registration of a visit carries the deletion key, and later events wait for it', async () => {
  const browser = startBrowser();
  const page = browser.open();
  // The server refuses the first, and isn't reached by the second.
  browser.state.ok = false;
  page.nithly('consent', 'granted');
  await browser.settle();
  const [first] = browser.events();
  assert.match(first.deletionKey, /^[A-Za-z0-9_-]{43}$/u);
  browser.state.ok = true;
  browser.state.online = false;
  page.navigate('/a');
  const other = browser.open({ url: 'https://www.example.test/b' });
  other.nithly('consent', 'granted');
  await browser.advance(5_000);
  assert.equal(browser.events().length, 2, 'one tab asks again, not each');
  assert.equal(registrations(browser).length, 2);
  browser.state.online = true;
  await browser.advance(20_000);
  const sent = browser.events();
  assert.equal(registrations(browser).length, 3);
  for (const again of registrations(browser)) {
    const same = ({ visitor, session, deletionKey, start, events }) => ({
      visitor,
      session,
      deletionKey,
      start,
      events,
    });
    assert.deepEqual(same(again), same(first), 'the same message, so it can’t count twice');
  }
  // Confirmed: what waited in both tabs follows, without the key.
  await browser.advance(5_000);
  const later = browser.events().slice(3);
  assert.deepEqual(later.flatMap(({ events }) => events.map(({ path }) => path)).sort(), [
    '/a',
    '/b',
  ]);
  assert.ok(sent.length >= 3);
  const { p, q, w } = browser.record().visit;
  assert.deepEqual([p, q, w], [undefined, undefined, undefined], 'nothing is kept of it');
  await browser.advance(browser.minute * 20);
  assert.equal(registrations(browser).length, 3, 'never again for this visit');

  // The next visit registers itself, also where the page is left at once.
  await browser.advance(31 * browser.minute);
  page.navigate('/e');
  page.leave();
  assert.equal(registrations(browser).length, 4);
  assert.equal(registrations(browser).at(-1).deletionKey, first.deletionKey);
  onlyRegistrations(browser);
});

test('a registration nobody confirms is sent five times at most, in all tabs and pages together', async () => {
  for (const blocked of [false, true]) {
    const browser = startBrowser();
    browser.local.blocked = blocked;
    browser.state.ok = false;
    const page = browser.open();
    const form = page.form();
    page.nithly('consent', 'granted');
    await browser.settle();
    for (const wait of [5_000, 20_000, 80_000, 1_800_000]) {
      const before = registrations(browser).length;
      await browser.advance(wait - 1);
      assert.equal(registrations(browser).length, before);
      await browser.advance(1);
      assert.equal(registrations(browser).length, before + 1, String(wait));
    }
    assert.equal(registrations(browser).length, 5);
    const [{ session: first }] = registrations(browser);
    const ofFirst = () => registrations(browser).filter(({ session }) => session === first);
    // Half an hour later this is another visit, with attempts of its own.
    page.navigate('/more');
    page.fire('window', 'online');
    // Forms are answered as ever; whether the visit is known is for the server to say.
    const reference = await form.ask();
    assert.equal(reference === null, blocked);
    if (!blocked) {
      browser.open({ url: 'https://www.example.test/later' }).nithly('consent', 'granted');
    }
    await browser.advance(10 * browser.minute);
    assert.equal(ofFirst().length, 5);
    onlyRegistrations(browser);
  }
});

test('a page that is left before its visit is registered: later pages finish it, and nothing else has the key', async () => {
  const browser = startBrowser();
  browser.state.online = false;
  const page = browser.open({ url: campaign('promo') });
  page.nithly('consent', 'granted');
  page.navigate('/a');
  page.leave();
  await browser.advance(browser.minute);
  const [first, left] = browser.events();
  assert.equal(left.deletionKey, undefined);
  assert.deepEqual(
    left.events.map(({ path }) => path),
    ['/a'],
  );
  browser.state.online = true;
  const next = browser.open({ url: 'https://www.example.test/b' });
  next.nithly('consent', 'granted');
  await browser.settle();
  const again = registrations(browser).at(-1);
  assert.deepEqual(again.events, first.events);
  assert.deepEqual([again.session, again.start], [first.session, first.start]);
  assert.equal(again.sent, browser.minute, 'and says how long ago it was');
  await browser.advance(5_000);
  assert.deepEqual(
    browser
      .events()
      .at(-1)
      .events.map(({ path }) => path),
    ['/b'],
  );
  onlyRegistrations(browser);
});

test('withdrawing or deleting clears a registration that waits, and what waited for it, at once', async () => {
  for (const [command, elsewhere] of [
    ['denied', false],
    ['denied', true],
    ['forget', false],
    ['forget', true],
  ]) {
    const browser = startBrowser();
    browser.state.online = false;
    const page = browser.open();
    const other = browser.open();
    page.nithly('consent', 'granted');
    other.nithly('consent', 'granted');
    page.navigate('/waits');
    await browser.advance(5_000);
    assert.ok(browser.record().visit.p, 'it waits in the browser');
    let release;
    browser.state.held = new Promise((resolve) => {
      release = resolve;
    });
    browser.state.online = true;
    await browser.advance(20_000);
    const before = browser.events().length;

    // Another attempt is on its way just then, and is confirmed afterwards.
    const from = elsewhere ? other : page;
    from.nithly(...(command === 'forget' ? ['forget'] : ['consent', 'denied']));
    assert.equal(browser.record(), null, 'at once');
    const kept = JSON.stringify(browser.kept());
    assert.ok(!kept.includes('/waits') && !kept.includes('landingPath'));
    release();
    for (const tab of [page, other]) {
      tab.navigate('/after');
      tab.hide();
    }
    await browser.advance(10 * browser.minute);
    browser.open();
    await browser.advance(10 * browser.minute);
    assert.equal(browser.events().length, before, `${command}: nothing more is sent`);
    assert.equal(browser.record(), null);
    assert.equal(browser.deletions().length, command === 'forget' ? 1 : 0);
    onlyRegistrations(browser);
  }
});

test('single-page navigation counts one view per page, automatically or by hand', () => {
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  page.navigate('/a');
  page.navigate('/a?tab=2', 'replaceState');
  page.navigate('/b');
  page.back('/a');
  page.hide();
  assert.deepEqual(browser.paths(), ['/', '/a', '/b', '/a']);

  page.nithly('spa', false);
  page.navigate('/c');
  page.hide();
  assert.equal(browser.paths().length, 4);
  page.nithly('page', '/c');
  page.hide();
  assert.deepEqual(browser.paths().slice(4), ['/c']);
});

test('a page the website names itself leaves the browser without its query or fragment', async () => {
  const browser = startBrowser();
  const url =
    'https://www.example.test/shop?utm_source=whatsapp&utm_campaign=promo&code=secret-url';
  const page = browser.open({ url });
  page.nithly('consent', 'granted');
  await browser.settle();
  const named = [
    ['/basket?code=secret-query', '/basket'],
    ['/basket#secret-hash', '/basket'],
    ['/pay#step?code=secret-both', '/pay'],
    ['/Ọjà/été?a=secret', '/Ọjà/été'],
    ['/plain', '/plain'],
    // Nothing is left of these, or nothing was said: the page's own address.
    ['?code=secret-only', '/shop'],
    ['#/secret-route', '/shop'],
    ['', '/shop'],
    [undefined, '/shop'],
    [{ path: 'secret-object' }, '/shop'],
  ];
  for (const [input] of named) {
    page.nithly('page', input);
  }
  page.hide();
  assert.deepEqual(browser.paths(), ['/shop', ...named.map(([, path]) => path)]);
  assert.ok(!JSON.stringify([browser.requests, browser.kept()]).includes('secret'));
  // The campaign comes from the address itself, and is as it was: one visit, registered once.
  const sent = browser.events();
  assert.ok(
    sent.every(({ start }) => start.utm.campaign === 'promo' && start.landingPath === '/shop'),
  );
  assert.equal(new Set(sent.map(({ session }) => session)).size, 1);
  assert.equal(registrations(browser).length, 1);
  onlyRegistrations(browser);
});

test('named pages wait offline without their query, and are withdrawn and deleted like others', async () => {
  const browser = startBrowser();
  const page = browser.open();
  browser.state.online = false;
  page.nithly('consent', 'granted');
  page.nithly('spa', false);
  page.nithly('page', '/basket?code=secret');
  await browser.advance(6_000);
  assert.ok(!JSON.stringify([browser.requests, browser.kept()]).includes('secret'));
  browser.state.online = true;
  page.fire('window', 'online');
  await browser.advance(20_000);
  assert.ok(browser.paths().includes('/basket'));
  const [key] = [browser.record().key];
  page.nithly('page', '/after?code=secret');
  page.nithly('forget');
  await browser.settle();
  assert.deepEqual([browser.withdrawals().length, browser.deletions()[0].keys], [1, [key]]);
  const before = browser.requests.length;
  page.nithly('page', '/later?code=secret');
  page.hide();
  await browser.advance(browser.minute);
  assert.equal(browser.requests.length, before, 'nothing after withdrawal');
  assert.ok(!JSON.stringify(browser.requests).includes('secret'));
});

test('a browser that was offline registers its visit as soon as it says it is back', async () => {
  // Whenever a form was sent meanwhile, which asks at once and lengthens the wait after it.
  for (const formAfter of [null, 1_000, 6_000, 24_000, 60_000]) {
    const browser = startBrowser();
    const page = browser.open();
    const form = page.form();
    browser.connect(false);
    page.nithly('consent', 'granted');
    await browser.advance(1);
    for (let passed = 0; passed < 90_000; passed += 1_000) {
      if (passed === formAfter) {
        assert.ok(await form.ask());
      }
      await browser.advance(1_000);
    }
    page.navigate('/more');
    const label = String(formAfter);
    // Once to see whether the browser is right, and once more for a form.
    assert.ok(registrations(browser).length <= 2, label);
    assert.equal(browser.record().visit.k, undefined, label);
    browser.connect(true);
    await browser.advance(2_000);
    await browser.advance(5_000);
    assert.equal(browser.record().visit.k, 1, label);
    assert.ok(browser.paths().includes('/more'), label);
    onlyRegistrations(browser);
  }
});

test('without that word, the next attempt can be 80 seconds away after a form', async () => {
  const next = async (formAfter) => {
    const browser = startBrowser();
    const page = browser.open();
    const form = page.form();
    browser.state.ok = false;
    page.nithly('consent', 'granted');
    await browser.advance(1);
    for (let passed = 0; passed < formAfter; passed += 1_000) {
      await browser.advance(1_000);
    }
    await form.ask();
    browser.state.ok = true;
    let waited = 0;
    while (!browser.record().visit.k) {
      await browser.advance(1_000);
      waited += 1_000;
      assert.ok(waited < 400_000);
    }
    return waited;
  };
  // A form sent before the second attempt is that attempt, and one sent after it is the third.
  assert.equal(await next(3_000), 20_000);
  assert.equal(await next(8_000), 80_000);
});

test('all tabs share one visit, and count its events together', async () => {
  const browser = startBrowser();
  const tabs = [
    browser.open({ url: campaign('promo') }),
    browser.open({ url: 'https://www.example.test/pricing' }),
    browser.open({ url: 'https://www.example.test/about' }),
  ];
  for (const tab of tabs) {
    tab.nithly('consent', 'granted');
    await browser.advance(1_000);
  }
  tabs[0].navigate('/contact');
  tabs[1].navigate('/terms');
  await browser.advance(6_000);
  const events = browser.events();
  assert.equal(new Set(events.map(({ session }) => session)).size, 1);
  assert.equal(new Set(events.map(({ visitor }) => visitor)).size, 1);
  assert.ok(events.every(({ start }) => start.utm.campaign === 'promo'));
  const all = events.flatMap((batch) => batch.events).sort((a, b) => a.n - b.n);
  assert.deepEqual(
    all.map(({ n, path }) => [n, path]),
    [
      [1, '/'],
      [2, '/pricing'],
      [3, '/about'],
      [4, '/contact'],
      [5, '/terms'],
    ],
  );
  assert.deepEqual(
    all.map(({ t }) => t),
    [0, 1_000, 2_000, 3_000, 3_000],
  );
});

test('a visit outlives the browser for 30 quiet minutes, and a different campaign link begins another', async () => {
  const browser = startBrowser();
  const visits = () => browser.events().map(({ session }) => session);
  const first = browser.open({ url: campaign('promo') });
  first.nithly('consent', 'granted');
  first.leave();

  await browser.advance(29 * browser.minute);
  const back = browser.open({ url: 'https://www.example.test/pricing' });
  back.nithly('consent', 'granted');
  back.hide();
  assert.equal(visits()[1], visits()[0], 'closed and opened again');
  // The same link again, as after a reload, is the same visit.
  const reloaded = browser.open({ url: campaign('promo') });
  reloaded.nithly('consent', 'granted');
  reloaded.hide();
  assert.equal(visits()[2], visits()[0]);

  const other = browser.open({ url: campaign('other') });
  other.nithly('consent', 'granted');
  await browser.settle();
  assert.notEqual(visits()[3], visits()[0]);
  assert.equal(browser.events()[3].start.utm.campaign, 'other');
  // The earlier tab still shows its own link. It goes on in the visit there is now.
  back.navigate('/terms');
  await browser.advance(5_000);
  assert.equal(visits()[4], visits()[3]);

  await browser.advance(31 * browser.minute);
  back.navigate('/late');
  assert.notEqual(visits()[5], visits()[3]);
  const { events, start, sent } = browser.events()[5];
  assert.deepEqual([events[0].n, events[0].t, sent, start.landingPath], [1, 0, 0, '/late']);
  assert.equal(new Set(browser.events().map(({ visitor }) => visitor)).size, 1);
});

test('events say how long ago they were, however late they leave, and whether the clock was right', async () => {
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  await browser.advance(2_000);
  page.navigate('/a');
  await browser.advance(4_000);
  page.navigate('/b');
  await browser.advance(1_000);
  const [, batch] = browser.events();
  assert.deepEqual(
    [batch.sent, ...batch.events.map(({ t }) => t)],
    [7_000, 2_000, 6_000],
    'sent a second after the last',
  );
  assert.equal(batch.unsure, undefined);

  // Somebody sets the clock back; the browser's own timer goes on.
  browser.state.now -= 60 * browser.minute;
  page.navigate('/c');
  page.hide();
  const changed = browser.events().at(-1);
  assert.equal(changed.unsure, true);
  assert.deepEqual([changed.sent, changed.events[0].t], [0, 0], 'never less than nothing');
  assert.equal(changed.events[0].n, 4, 'the order doesn’t need the clock');

  // So does a device that slept.
  const phone = startBrowser();
  const tab = phone.open();
  tab.nithly('consent', 'granted');
  await phone.advance(10 * phone.minute, { asleep: true });
  tab.navigate('/woken');
  tab.hide();
  assert.equal(phone.events().at(-1).unsure, true);
});

test('withdrawing in one tab ends it in every tab, at once, and tells the server which visit', async () => {
  for (const asleep of [false, true]) {
    const browser = startBrowser();
    const [one, two, three] = [browser.open(), browser.open(), browser.open()];
    const forms = [one, two, three].map((tab) => tab.form());
    for (const tab of [one, two, three]) {
      tab.nithly('consent', 'granted');
    }
    const [{ session, deletionKey }] = browser.events();
    for (const form of forms) {
      assert.ok(await form.ask());
    }
    two.navigate('/queued');
    three.asleep = asleep;
    const before = browser.events().length;

    one.nithly('consent', 'denied');
    assert.deepEqual(browser.withdrawals(), [{ v: 2, sessions: [session] }]);
    await browser.settle();
    // Nothing is left but what can delete the visits, which can't be sent with anything else.
    assert.deepEqual(Object.keys(browser.kept()), ['nithly:v1:d']);
    assert.deepEqual(browser.deletionKeys(), [deletionKey]);

    three.asleep = false;
    for (const [index, tab] of [one, two, three].entries()) {
      assert.equal(await forms[index].ask(), null);
      assert.equal(tab.nithly('session'), null);
      tab.navigate(`/after-${index}`);
      tab.hide();
    }
    await browser.advance(browser.minute);
    assert.equal(browser.events().length, before, 'not even what waited to be sent');
    assert.deepEqual(Object.keys(browser.kept()), ['nithly:v1:d'], 'and nothing comes back');
  }
});

test('consenting again begins anew, without the arrival or anything that links the two', async () => {
  const browser = startBrowser();
  const page = browser.open({ url: campaign('promo') });
  const other = browser.open();
  page.nithly('consent', 'granted');
  other.nithly('consent', 'granted');
  page.nithly('consent', 'denied');
  await browser.settle();
  page.navigate('/after');
  page.nithly('consent', 'granted');
  const first = browser.events()[0];
  const again = browser.events().at(-1);
  assert.deepEqual([again.start.landingPath, again.start.utm], ['/after', undefined]);
  for (const name of ['visitor', 'session', 'deletionKey']) {
    assert.notEqual(again[name], first[name]);
  }
  assert.ok(!JSON.stringify(again).includes(first.deletionKey));
  // Another tab, where nobody has agreed again, stays as it was.
  other.navigate('/elsewhere');
  other.hide();
  assert.equal(browser.events().at(-1), again);
});

test('a withdrawal the server doesn’t confirm is kept and sent again, and nothing relies on it', async () => {
  const browser = startBrowser();
  const page = browser.open();
  const other = browser.open();
  const form = other.form();
  page.nithly('consent', 'granted');
  other.nithly('consent', 'granted');
  const [{ session }] = browser.events();

  browser.state.online = false;
  page.nithly('consent', 'denied');
  await browser.settle();
  assert.equal(await form.ask(), null, 'offline, a form has no visit the same moment');
  assert.deepEqual(browser.kept()[`${recordKey}:w`], [session], 'only the visit to end');
  assert.equal(browser.record(), null);

  // It tries again by itself, less and less often.
  for (const wait of [10_000, 40_000, 160_000, 600_000]) {
    const tried = browser.withdrawals().length;
    await browser.advance(wait - 1);
    assert.equal(browser.withdrawals().length, tried);
    await browser.advance(1);
    assert.equal(browser.withdrawals().length, tried + 1, String(wait));
  }
  // Every tab is closed. Days later the next page sends it, before anybody is asked anything.
  page.leave();
  other.leave();
  await browser.advance(3 * 24 * 60 * browser.minute);
  browser.state.online = true;
  browser.state.ok = false;
  const next = browser.open();
  await browser.settle();
  assert.deepEqual(browser.withdrawals().at(-1), { v: 2, sessions: [session] });
  assert.deepEqual(browser.kept()[`${recordKey}:w`], [session], 'refused isn’t confirmed');
  browser.state.ok = true;
  next.fire('window', 'online');
  await browser.settle();
  assert.equal(browser.kept()[`${recordKey}:w`], undefined);
  const sent = browser.requests.length;
  browser.open();
  await browser.advance(60 * browser.minute);
  assert.equal(browser.requests.length, sent, 'once confirmed, never again');
});

test('a withdrawal while another is on its way isn’t lost', async () => {
  const browser = startBrowser();
  const page = browser.open();
  let release;
  browser.state.held = new Promise((resolve) => {
    release = resolve;
  });
  page.nithly('consent', 'granted');
  page.nithly('consent', 'denied');
  page.nithly('consent', 'granted');
  page.nithly('consent', 'denied');
  const [one, two] = browser.events().map(({ session }) => session);
  release();
  await browser.settle();
  assert.deepEqual(
    browser.withdrawals().map(({ sessions }) => sessions),
    [[one], [two]],
  );
  await browser.settle();
  assert.equal(browser.kept()[`${recordKey}:w`], undefined);
});

test('declining from the start stores nothing and sends nothing', async () => {
  const browser = startBrowser();
  const page = browser.open({ url: campaign('promo') });
  page.nithly('consent', 'denied');
  page.navigate('/pricing');
  await browser.advance(browser.minute);
  assert.equal(browser.requests.length, 0);
  assert.deepEqual(browser.kept(), {});
});

test('a form’s reference is made when it is asked for, and holds no more than which visit and when', async () => {
  const browser = startBrowser();
  const page = browser.open();
  const form = page.form();
  assert.equal(form.ready(), true, 'the page says that it answers, and nothing else');
  assert.equal(await form.ask(), null, 'no consent yet');
  page.nithly('consent', 'granted');
  const [{ session, visitor }] = browser.events();
  await browser.advance(83_400);
  const references = [await form.ask(), await form.ask(), page.nithly('session')];
  assert.equal(new Set(references).size, 3);
  for (const reference of references) {
    assert.match(reference, /^[A-Za-z0-9_-]{22}$/u);
    const { visit, after } = read(reference);
    assert.equal(visit, session.slice(0, 12));
    assert.ok(after === 83_400 || after === 83_500);
    assert.ok(!reference.includes(visitor.slice(0, 8)) && reference !== session);
  }
  let given;
  page.nithly('session', (reference) => {
    given = reference;
  });
  assert.equal(given, undefined, 'a moment later, when consent was read again');
  await browser.advance(50);
  assert.equal(read(given).visit, session.slice(0, 12));

  // Only a form of this page, on Nithly's own address, is answered.
  assert.equal(form.say({ type: 'nithly:form-sending', id: 1 }, 'https://evil.example'), undefined);
  assert.equal(form.say({ type: 'nithly:anything' }), undefined);

  // The page stood open for an hour while the form was filled in: a new visit, known at once.
  await browser.advance(60 * browser.minute);
  const later = await form.ask();
  const latest = browser.events().at(-1);
  assert.notEqual(latest.session, session);
  assert.equal(read(later).visit, latest.session.slice(0, 12));
});

test('links to a form’s own page are left as they are', () => {
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  const link = { href: `${origin}/f/abcdefghijklmnopqrstuv` };
  page.fire('document', 'click', { target: { closest: () => link } });
  assert.equal(link.href, `${origin}/f/abcdefghijklmnopqrstuv`);
});

test('a browser that keeps nothing: each page is a visit of its own, and its forms have none', async () => {
  const browser = startBrowser();
  browser.local.blocked = true;
  const [one, two] = [browser.open(), browser.open()];
  const form = one.form();
  one.nithly('consent', 'granted');
  two.nithly('consent', 'granted');
  one.navigate('/more');
  one.hide();
  const [first, second, more] = browser.events();
  assert.notEqual(first.session, second.session);
  assert.deepEqual([more.session, more.events[0].n], [first.session, 2]);
  assert.equal(await form.ask(), null);
  assert.equal(one.nithly('session'), null);

  // Withdrawal works in the tab where it is said, and only there.
  one.nithly('consent', 'denied');
  await browser.settle();
  assert.deepEqual(browser.withdrawals(), [{ v: 2, sessions: [first.session] }]);
  one.navigate('/after');
  one.hide();
  assert.equal(browser.events().length, 3);
  // What it was can still be deleted from the same page.
  one.nithly('forget');
  assert.deepEqual(browser.deletions(), [{ v: 2, keys: [first.deletionKey] }]);
});

test('a browser that is full goes on with what it has, and still withdraws everywhere', async () => {
  const browser = startBrowser();
  const [one, two] = [browser.open(), browser.open()];
  const form = one.form();
  one.nithly('consent', 'granted');
  two.nithly('consent', 'granted');
  browser.local.full = true;
  one.navigate('/more');
  one.hide();
  assert.equal(new Set(browser.events().map(({ session }) => session)).size, 1);
  assert.ok(await form.ask(), 'consent can still be read');
  two.nithly('consent', 'denied');
  await browser.settle();
  assert.equal(await form.ask(), null);
  const sent = browser.events().length;
  one.navigate('/after');
  one.hide();
  assert.equal(browser.events().length, sent);
  // It was full from the start: the same as one that keeps nothing.
  const full = startBrowser();
  full.local.full = true;
  const page = full.open();
  page.nithly('consent', 'granted');
  assert.equal(full.events().length, 1);
  assert.equal(await page.form().ask(), null);
});

test('clearing the browser’s storage ends collection too', () => {
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  browser.local.items.clear();
  page.navigate('/after');
  page.hide();
  assert.equal(browser.events().length, 1);
  assert.deepEqual(browser.kept(), {});
});

test('nithly(“forget”) keeps its key until the deletion is confirmed, and asks again on later pages', async () => {
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  const [{ deletionKey, session }] = browser.events();
  assert.match(deletionKey, /^[A-Za-z0-9_-]{43}$/u);

  browser.state.ok = false;
  page.nithly('forget');
  await browser.settle();
  assert.deepEqual(browser.deletions(), [{ v: 2, keys: [deletionKey] }]);
  assert.deepEqual(browser.withdrawals(), [{ v: 2, sessions: [session] }], 'and the visit ends');
  assert.deepEqual(browser.deletionKeys(), [deletionKey], 'not confirmed');
  page.leave();

  browser.state.ok = true;
  browser.open();
  await browser.settle();
  assert.deepEqual(browser.deletions().at(-1), { v: 2, keys: [deletionKey] });
  assert.deepEqual(browser.kept(), {}, 'the key is used up and every identifier cleared');
  // With nothing kept, there is nothing to ask for.
  const sent = browser.requests.length;
  browser.open().nithly('forget');
  await browser.settle();
  assert.equal(browser.requests.length, sent);
});

test('nithly(“forget”) works after withdrawal, for every visitor this browser was', async () => {
  const browser = startBrowser();
  const page = browser.open();
  const keys = [];
  for (let round = 0; round < 3; round += 1) {
    page.nithly('consent', 'granted');
    keys.push(browser.events().at(-1).deletionKey);
    page.nithly('consent', 'denied');
    await browser.settle();
  }
  assert.equal(new Set(keys).size, 3);
  page.nithly('forget');
  await browser.settle();
  assert.deepEqual(browser.deletions(), [{ v: 2, keys }]);
  assert.deepEqual(browser.kept(), {});
});

test('what the former script left is cleared on consent or refusal, and can still be deleted', async () => {
  const former = 'F'.repeat(43);
  for (const choice of ['granted', 'denied']) {
    const browser = startBrowser();
    browser.local.items.set(
      'nithly:v1',
      JSON.stringify({ visitor: 'V'.repeat(22), key: former, seen: browser.state.now }),
    );
    const page = browser.open();
    page.nithly('consent', choice);
    assert.equal(browser.local.items.has('nithly:v1'), false);
    assert.ok(!JSON.stringify(browser.requests).includes('VVVV'), 'it isn’t carried on');
    page.nithly('forget');
    await browser.settle();
    assert.ok(browser.deletions()[0].keys.includes(former));
  }
});

test('while analytics is off it collects nothing, and still withdraws and deletes', async () => {
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  const [{ session, deletionKey }] = browser.events();
  page.leave();

  const off = browser.open({ collects: false });
  off.nithly('consent', 'granted');
  off.navigate('/pricing');
  off.hide();
  assert.equal(browser.events().length, 1);
  assert.equal(await off.form().ask(), null);
  off.nithly('forget');
  await browser.settle();
  assert.deepEqual(browser.withdrawals(), [{ v: 2, sessions: [session] }]);
  assert.deepEqual(browser.deletions(), [{ v: 2, keys: [deletionKey] }]);
  const unknown = startBrowser();
  unknown.open({ collects: false }).nithly('consent', 'granted');
  assert.deepEqual(unknown.kept(), {}, 'no reference is made');
});

test('an automated browser, and one with Global Privacy Control, are never tracked', async () => {
  for (const options of [{ automated: true }, { privacyControl: true }]) {
    const browser = startBrowser();
    const page = browser.open(options);
    page.nithly('consent', 'granted');
    page.hide();
    assert.equal(browser.requests.length, 0);
    assert.deepEqual(browser.kept(), {});
  }
  // Switched on during a visit, it is a withdrawal.
  const browser = startBrowser();
  const page = browser.open();
  page.nithly('consent', 'granted');
  page.sandbox.navigator.globalPrivacyControl = true;
  assert.equal(await page.form().ask(), null);
  assert.equal(browser.withdrawals().length, 1);
});

test('a tab that hasn’t heard of a withdrawal yet gives no reference that outlives it', async () => {
  for (const connected of [true, false]) {
    const browser = startBrowser();
    const [one, two] = [browser.open(), browser.open()];
    const form = two.form();
    one.nithly('consent', 'granted');
    two.nithly('consent', 'granted');
    browser.state.online = connected;

    // The other tab withdrew, and this one still reads what was there. It hears of it in time.
    const hears = two.lag();
    one.nithly('consent', 'denied');
    assert.equal(await form.ask(hears), null, 'for an embedded form');

    // The same for the business’s own form, which asks with a callback.
    one.nithly('consent', 'granted');
    two.nithly('consent', 'granted');
    const later = two.lag();
    one.nithly('consent', 'denied');
    const given = [];
    two.nithly('session', (reference) => given.push(reference));
    assert.deepEqual(given, []);
    later();
    await browser.advance(50);
    assert.deepEqual(given, [null]);
  }
});

test('withdrawing and agreeing again meanwhile doesn’t hand over the former visit', async () => {
  const browser = startBrowser();
  const page = browser.open();
  const form = page.form();
  page.nithly('consent', 'granted');
  const reference = await form.ask(() => {
    page.nithly('consent', 'denied');
    page.nithly('consent', 'granted');
  });
  assert.equal(reference, null);
});

test('only the business’s consent call starts collection: nothing else does, on any page', async () => {
  const browser = startBrowser();
  const first = browser.open();
  first.nithly('consent', 'granted');
  const sent = () => browser.events().length;
  const agreed = sent();
  // The record of an earlier page isn't a decision for this one.
  const page = browser.open({ url: 'https://www.example.test/next' });
  const form = page.form();
  const others = [
    ['page', '/x'],
    ['spa', true],
    ['session'],
    ['init', trackingId],
    ['consent'],
    ['consent', null],
    ['consent', 'yes'],
    ['consent', 1],
    ['consent', {}],
    ['consent', { marketing: true }],
    ['consent', { analytics: 'yes' }],
    ['grant'],
  ];
  for (const call of others) {
    page.nithly(...call);
    page.navigate(`/after-${others.indexOf(call)}`);
    assert.equal(await form.ask(), null, JSON.stringify(call));
  }
  page.hide();
  await browser.advance(browser.minute);
  assert.equal(sent(), agreed);
  // Nor after the visitor withdrew in another tab, or had everything deleted.
  page.nithly('consent', 'granted');
  const before = sent();
  first.nithly('forget');
  page.navigate('/once-more');
  page.fire('window', 'online');
  page.hide();
  first.navigate('/and-here');
  await browser.advance(60 * browser.minute);
  assert.equal(sent(), before);
  assert.equal(browser.record(), null);
});
