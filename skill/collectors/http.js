// The only module that opens the network: GET requests to registered platforms, one at a time, with pauses and stop rules.
import { readFileSync } from 'node:fs';
import { PLATFORMS } from '../scripts/config.js';

export const RULES = Object.freeze(JSON.parse(readFileSync(new URL('../config/collectors.json', import.meta.url), 'utf8')));

// A page that could not be read. The source may continue with the next one.
export class PageError extends Error {
  constructor(message) { super(message); this.name = 'PageError'; }
}

// No more requests to this source in this run. `refused` = the site caused it, not the skill's own limit.
export class SourceStopped extends PageError {
  constructor(message, { refused = true } = {}) { super(message); this.name = 'SourceStopped'; this.refused = refused; }
}

const REFUSED = { 401: 'сайт требует вход', 403: 'сайт запретил доступ', 429: 'сайт ограничил частоту запросов', 451: 'сайт запретил доступ' };
const CHALLENGE = /captcha|капч|ddos-guard|are you (?:a )?(?:human|robot)|вы не робот|checking your browser/i;
const LOGIN_PATH = /\/(?:login|signin|sign_in|auth)(?:\/|$)/i;
const MAX_REDIRECTS = 3;

const domainsOf = sourceId => PLATFORMS.find(p => p.source_id === sourceId)?.domains || [];

function allowed(url, domains) {
  const { protocol, hostname, username, password } = new URL(url);
  return protocol === 'https:' && !username && !password && domains.some(d => hostname === d || hostname.endsWith('.' + d));
}

// A page without the expected data: either the site shows a check instead of it, or its layout changed.
const unexpectedPage = body => CHALLENGE.test(body)
  ? new SourceStopped('сайт просит подтвердить, что вы не робот')
  : new PageError('страница изменилась, данные не распознаны');

export function createClient(sourceId, { fetch = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), random = Math.random, slow = false, rules = RULES } = {}) {
  const domains = domainsOf(sourceId);
  if (!domains.length) throw new Error('unregistered source: ' + sourceId);
  let requests = 0, failures = 0, stopped = null;

  const stop = (message, options) => { stopped = new SourceStopped(message, options); throw stopped; };

  async function pause(kind) {
    const [min, max] = rules.pause_seconds[kind];
    await sleep(1000 * (min + random() * (max - min)) * (slow ? rules.slow_factor : 1));
  }

  async function send(url, kind) {
    if (!allowed(url, domains)) throw new PageError('адрес вне разрешённого сайта');
    if (requests >= rules.requests_per_source) stop('достигнут лимит запросов за один поиск', { refused: false });
    if (requests) await pause(kind);
    requests++;
    try {
      const response = await fetch(url, {
        redirect: 'manual', signal: AbortSignal.timeout(rules.timeout_ms),
        headers: { 'User-Agent': rules.user_agent, 'Accept-Language': 'ru,en;q=0.8' },
      });
      return { status: response.status, location: response.headers.get('location'), body: await response.text() };
    } catch { return { status: 0 }; }
  }

  async function open(url, kind) {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await send(url, kind);
      if (response.status < 300 || response.status >= 400) return response;
      url = new URL(response.location || '', url).href;
      if (CHALLENGE.test(url)) stop('сайт просит подтвердить, что вы не робот');
      if (LOGIN_PATH.test(new URL(url).pathname)) stop('сайт требует вход');
    }
    throw new PageError('слишком много перенаправлений');
  }

  // One more attempt after a network failure or a server error, never after a refusal.
  async function attempt(url, kind) {
    for (let last = false; ; last = true) {
      const response = await open(url, kind);
      if (REFUSED[response.status]) stop(REFUSED[response.status]);
      if (response.status && response.status < 500) return response;
      if (last) throw new PageError(response.status ? 'ошибка сайта ' + response.status : 'сайт не отвечает');
    }
  }

  // A refusal stops the source at once, other failures only after several in a row.
  function failed(error) {
    if (error instanceof SourceStopped) stopped = error;
    else if (++failures >= rules.failures_before_stop) stopped = new SourceStopped(`${error.message}, ${failures} раза подряд`);
    return stopped || error;
  }

  return {
    get requests() { return requests; },
    get stopped() { return stopped?.message ?? null; },
    get refused() { return stopped?.refused === true; },
    // `parse` turns the body into data and returns null for an unrecognized page.
    // Returns the data, or null when the page does not exist. Every other outcome throws PageError or SourceStopped.
    async get(url, parse, kind = 'search') {
      if (stopped) throw stopped;
      let page;
      try { page = await attempt(url, kind); } catch (e) { throw e instanceof PageError ? failed(e) : e; }
      if ([404, 410].includes(page.status)) return null;
      if (page.status !== 200) throw failed(new PageError('неожиданный ответ сайта: ' + page.status));
      let data = null;
      try { data = parse(page.body); } catch { /* reported below as an unrecognized page */ }
      if (data == null) throw failed(unexpectedPage(page.body));
      failures = 0;
      return data;
    },
  };
}
