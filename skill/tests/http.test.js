import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, RULES, SourceStopped, PageError } from '../collectors/http.js';

const HH = 'https://hh.ru/search/vacancy?text=vue';
const page = (status, body = 'ok', headers = {}) => new Response([204, 304].includes(status) ? null : body, { status, headers });

// Replies come in order; the last one repeats.
function client(replies, options = {}) {
  const calls = [], sleeps = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const reply = replies[Math.min(calls.length, replies.length) - 1];
    if (reply instanceof Error) throw reply;
    return reply.clone();
  };
  return { calls, sleeps, http: createClient('hh', { fetch, sleep: async ms => { sleeps.push(ms); }, random: () => 0, ...options }) };
}
const text = body => body;

test('requests are plain GETs under an honest name, one at a time, with a pause between them', async () => {
  const { http, calls, sleeps } = client([page(200)]);
  await http.get(HH, text);
  await http.get(HH, text);
  await http.get('https://hh.ru/vacancy/1', text, 'details');
  assert.equal(calls[0].init.method ?? 'GET', 'GET');
  assert.match(calls[0].init.headers['User-Agent'], /^job-search-os/);
  assert.deepEqual(Object.keys(calls[0].init.headers).sort(), ['Accept-Language', 'User-Agent']);
  assert.deepEqual(sleeps, [RULES.pause_seconds.search[0] * 1000, RULES.pause_seconds.details[0] * 1000]);
});

test('pauses double for a source that stopped recently', async () => {
  const { http, sleeps } = client([page(200)], { slow: true });
  await http.get(HH, text);
  await http.get(HH, text);
  assert.deepEqual(sleeps, [RULES.pause_seconds.search[0] * 1000 * RULES.slow_factor]);
});

test('only the registered site is opened, including after a redirect', async () => {
  for (const url of ['https://example.com/', 'http://hh.ru/', 'https://hh.ru.example.com/', 'https://user:pass@hh.ru/', 'https://nothh.ru/']) {
    const { http, calls } = client([page(200)]);
    await assert.rejects(http.get(url, text), PageError, url);
    assert.equal(calls.length, 0, url);
  }
  const away = client([page(302, '', { location: 'https://example.com/' })]);
  await assert.rejects(away.http.get(HH, text), PageError);
  assert.equal(away.calls.length, 1);
  const regional = client([page(302, '', { location: 'https://spb.hh.ru/vacancy/1' }), page(200, 'body')]);
  assert.equal(await regional.http.get(HH, text), 'body');
  assert.throws(() => createClient('example'), /unregistered/);
});

test('a refusal, a CAPTCHA or a sign-in page stops the source without another attempt', async () => {
  const cases = [
    [page(403)], [page(429)], [page(401)],
    [page(302, '', { location: '/account/captcha?backurl=x' })], [page(302, '', { location: '/account/login' })],
    [page(200, '<html>Подтвердите, что вы не робот</html>')],
  ];
  for (const replies of cases) {
    const { http, calls } = client(replies);
    const parse = () => null;
    await assert.rejects(http.get(HH, parse), SourceStopped);
    await assert.rejects(http.get(HH, parse), SourceStopped);
    assert.equal(calls.length, 1);
    assert.ok(http.stopped && http.refused);
  }
});

test('a network failure or a server error gets one more attempt', async () => {
  const { http, calls } = client([new TypeError('fetch failed'), page(200, 'body')]);
  assert.equal(await http.get(HH, text), 'body');
  assert.equal(calls.length, 2);
  const down = client([page(503)]);
  await assert.rejects(down.http.get(HH, text), e => e instanceof PageError && !(e instanceof SourceStopped));
  assert.equal(down.calls.length, 2);
});

test('a missing page is a result, and several unreadable pages in a row stop the source', async () => {
  const gone = client([page(404)]);
  assert.equal(await gone.http.get(HH, text), null);
  const { http } = client([page(200, '<html>new layout</html>')]);
  const broken = () => { throw new TypeError('no data'); };
  for (let i = 1; i < RULES.failures_before_stop; i++) {
    await assert.rejects(http.get(HH, broken), PageError);
    assert.equal(http.stopped, null);
  }
  await assert.rejects(http.get(HH, broken), SourceStopped);
  assert.match(http.stopped, /страница изменилась/);
});

test('a source cannot exceed its request budget', async () => {
  const { http, calls } = client([page(200)], { rules: { ...RULES, requests_per_source: 2 } });
  await http.get(HH, text);
  await http.get(HH, text);
  await assert.rejects(http.get(HH, text), SourceStopped);
  assert.equal(calls.length, 2);
  assert.equal(http.refused, false, 'our own limit is not a refusal');
});
