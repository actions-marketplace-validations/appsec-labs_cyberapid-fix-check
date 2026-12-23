'use strict';

// Every HTTP call is a fake fetch; no test reaches a portal.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  run, escapeData, cleanServerText, normalizeBaseUrl, linkOf, DEFAULT_BASE_URL, UNAUTHORIZED_TEXT,
} = require('../index');

const ROOT = path.join(__dirname, '..');
const KEY = 'crk_' + 'A'.repeat(20) + '-_' + 'b'.repeat(21); // crk_ + 43 base64url chars
const PROJECT = '3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77';
const REQUEST = '0193f2a4-7c1e-7d3a-9b52-4e8f1c2d6a70';
const HISTORY = `${DEFAULT_BASE_URL}/Retest/History?ProjectId=${PROJECT}`;

const json = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', ...headers },
});

// Runs the step with the given inputs and a fake fetch; collects what it printed and its outputs.
const step = async ({ key = KEY, project = PROJECT, baseUrl, answer, github = true, outputFile = true } = {}) => {
  const calls = [];
  const outputs = {};
  const env = { 'INPUT_API-KEY': key, 'INPUT_PROJECT-ID': project };
  if (baseUrl !== undefined) env['INPUT_BASE-URL'] = baseUrl;
  if (github) env.GITHUB_ACTIONS = 'true';
  if (outputFile) env.GITHUB_OUTPUT = '/fake/output';
  let printed = '';
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (typeof answer === 'function') return answer(url, init);
    if (answer) return answer;
    throw new Error('no call expected');
  };
  const appendFile = (file, text) => {
    assert.equal(file, '/fake/output');
    for (const line of text.split('\n').filter(Boolean)) {
      const at = line.indexOf('=');
      outputs[line.slice(0, at)] = line.slice(at + 1);
    }
  };
  const code = await run({ env, fetch, write: (t) => { printed += t; }, appendFile });
  const lines = printed.split('\n').filter(Boolean);
  // The mask command is consumed by the runner; every other line must be free of the key.
  const visible = lines.filter((l) => !l.startsWith('::add-mask::'));
  return { code, calls, outputs, lines, visible, text: visible.join('\n') };
};

const assertNoKey = (result) => {
  for (const line of result.visible) assert.ok(!line.includes(KEY), `key leaked in: ${line}`);
  for (const value of Object.values(result.outputs)) assert.ok(!value.includes(KEY));
};

describe('asking for a fix check', () => {
  it('posts with the key as a bearer token, prints the state and the portal link, sets the outputs', async () => {
    const r = await step({ answer: json(202, { requestId: REQUEST, state: 'waiting', link: HISTORY }) });
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].url, `${DEFAULT_BASE_URL}/api/v1/projects/${PROJECT}/fix-checks`);
    assert.equal(r.calls[0].init.method, 'POST');
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(r.calls[0].init.redirect, 'error');
    assert.equal(r.calls[0].init.body, undefined);
    assert.equal(r.lines[0], `::add-mask::${KEY}`);
    assert.match(r.text, /Fix check asked for project 3f2c9a52/);
    assert.match(r.text, /State: waiting — waiting to be recorded in the portal\./);
    assert.match(r.text, new RegExp(`Follow it in the portal: ${HISTORY.replace(/[?]/g, '\\?')}`));
    assert.deepEqual(r.outputs, { 'request-id': REQUEST, state: 'waiting', link: HISTORY });
    assertNoKey(r);
  });

  it('a pasted key with spaces or a new line is trimmed; an upper-case project id is kept', async () => {
    const upper = PROJECT.toUpperCase();
    const r = await step({ key: ` ${KEY}\n`, project: upper, answer: json(202, { requestId: REQUEST, state: 'waiting', link: HISTORY }) });
    assert.equal(r.code, 0);
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
    assert.ok(r.calls[0].url.endsWith(`/projects/${upper}/fix-checks`));
  });

  it('follows base-url (trailing "/" dropped) and a relative link from the portal', async () => {
    const r = await step({
      baseUrl: 'https://localhost:44425/',
      answer: json(202, { requestId: REQUEST, state: 'waiting', link: `/Retest/History?ProjectId=${PROJECT}` }),
    });
    assert.equal(r.code, 0);
    assert.equal(r.calls[0].url, `https://localhost:44425/api/v1/projects/${PROJECT}/fix-checks`);
    assert.equal(r.outputs.link, `https://localhost:44425/Retest/History?ProjectId=${PROJECT}`);
  });

  it('without GITHUB_OUTPUT or outside GitHub it still prints, and prints no mask command', async () => {
    const r = await step({ github: false, outputFile: false, answer: json(202, { requestId: REQUEST, state: 'waiting', link: HISTORY }) });
    assert.equal(r.code, 0);
    assert.ok(r.lines.every((l) => !l.startsWith('::')));
    assert.deepEqual(r.outputs, {});
    assertNoKey(r);
  });

  it('a fix check already waiting is a warning, asks nothing new and passes', async () => {
    const r = await step({ answer: json(409, { error: 'already_waiting' }) });
    assert.equal(r.code, 0);
    assert.match(r.text, /^::warning::A fix check of project 3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77 is already waiting\. No new one was asked\./m);
    assert.deepEqual(r.outputs, { state: 'already_waiting', link: HISTORY });
  });
});

describe('the step fails with a message that never holds the key', () => {
  const failing = async (options, pattern, { calls = 1 } = {}) => {
    const r = await step(options);
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, calls);
    const errors = r.visible.filter((l) => l.startsWith('::error::'));
    assert.equal(errors.length, 1);
    assert.match(errors[0], pattern);
    assertNoKey(r);
    assert.deepEqual(r.outputs, {});
    return r;
  };

  it('401: the neutral key answer', async () => {
    await failing({ answer: json(401, { error: 'unauthorized', message: 'Missing or invalid API key.' }, { 'WWW-Authenticate': 'Bearer' }) },
      /did not accept the API key/);
    assert.ok(UNAUTHORIZED_TEXT.includes('Settings → Integrations'));
  });

  for (const bad of ['', 'crk_short', `crk_${'A'.repeat(42)}`, `crk_${'A'.repeat(44)}`, `CRK_${'A'.repeat(43)}`,
    `crk_${'A'.repeat(21)} ${'A'.repeat(21)}`, `crk_${'A'.repeat(42)}=`, `xrk_${'A'.repeat(43)}`, `crk_${'A'.repeat(42)}é`]) {
    it(`a malformed key "${bad.slice(0, 12)}…" (${bad.length} chars) is refused without a call`, async () => {
      const r = await step({ key: bad });
      assert.equal(r.code, 1);
      assert.equal(r.calls.length, 0);
      assert.match(r.text, bad === '' ? /api-key input is empty/ : /not a complete portal API key/);
      if (bad) for (const line of r.visible) assert.ok(!line.includes(bad));
    });
  }

  for (const bad of ['', '1234', '0', PROJECT.replace(/-/g, ''), `${PROJECT}/../me`, `${PROJECT}x`, PROJECT.slice(1), '../../me', `${PROJECT}?a=1`]) {
    it(`the project id "${bad}" is refused without a call`, async () => {
      await failing({ project: bad }, /project-id input must be a project ID/, { calls: 0 });
    });
  }

  for (const bad of ['http://portal.cyberapid.com', 'https://portal.cyberapid.com/sub', 'https://user:pw@portal.cyberapid.com',
    'https://portal.cyberapid.com?x=1', 'https://portal.cyberapid.com#a', 'ftp://portal.cyberapid.com', 'portal.cyberapid.com',
    'https://evil.example\\@portal.cyberapid.com']) {
    it(`the base-url "${bad}" is refused without a call`, async () => {
      await failing({ baseUrl: bad }, /base-url input must be an https address/, { calls: 0 });
    });
  }

  it('404: the project is not visible to the key', async () => {
    await failing({ answer: json(404, { error: 'not_found' }) }, /No project with the ID 3f2c9a52.* is visible/);
  });

  it('409 gate closed: the portal\'s reason, one line, the key redacted, no command injection', async () => {
    const r = await failing({
      answer: json(409, { error: 'gate_closed', message: `Your retest rounds are used up.\n::set-output name=x::${KEY}\r%` }),
    }, /The fix check was not asked: Your retest rounds are used up\./);
    assert.equal(r.visible.length, 1);
    assert.ok(r.visible[0].includes('***'));
    assert.ok(!/\n|\r/.test(r.visible[0]));
  });

  it('409 gate closed without a reason still says nothing was asked', async () => {
    await failing({ answer: json(409, { error: 'gate_closed' }) }, /not asked: a fix check of this project cannot be asked now\./);
  });

  it('a very long reason is cut', async () => {
    const r = await failing({ answer: json(409, { error: 'gate_closed', message: 'x'.repeat(5000) }) }, /not asked/);
    assert.ok(r.visible[0].length < 800);
  });

  for (const [code, fallback] of [
    ['nothing_to_check', 'no finding of this project is open for a fix check'],
    ['use_portal', 'ask for this fix check in the portal'],
  ]) {
    it(`409 ${code}: the portal's message, nothing asked`, async () => {
      const r = await failing({ answer: json(409, { error: code, message: 'Ask for this fix check in the portal.' }) },
        /The fix check was not asked: Ask for this fix check in the portal\. Details in the portal: https:/);
      assert.equal(r.visible.length, 1);
    });
    it(`409 ${code} without a message still says why and that nothing was asked`, async () => {
      await failing({ answer: json(409, { error: code }) }, new RegExp(`not asked: ${fallback}\\.`));
    });
  }

  it('409 with another code is a plain error naming status and code', async () => {
    await failing({ answer: json(409, { error: 'conflict' }) }, /answered 409 \(conflict\)/);
  });

  it('429: wait for Retry-After', async () => {
    await failing({ answer: json(429, { error: 'rate_limited' }, { 'Retry-After': '60' }) }, /Too many calls.*wait 60 seconds/);
  });

  it('503 try_again: nothing was asked, run again', async () => {
    await failing({ answer: json(503, { error: 'try_again' }) }, /Nothing was asked — run the step again/);
  });

  it('500: status, code and error id', async () => {
    await failing({ answer: json(500, { error: 'server_error', errorId: 'e-42' }) }, /answered 500 \(server_error\), error ID e-42/);
  });

  it('a 502 page that is not JSON: status only', async () => {
    await failing({ answer: json(502, '<html>Bad Gateway</html>') }, /answered 502\. Please try again later/);
  });

  for (const [label, body] of [
    ['no request id', { state: 'waiting', link: HISTORY }],
    ['a request id that is not a GUID', { requestId: '42', state: 'waiting' }],
    ['an unknown state', { requestId: REQUEST, state: 'done' }],
    ['the state not_recorded', { requestId: REQUEST, state: 'not_recorded' }],
    ['the state recorded', { requestId: REQUEST, state: 'recorded' }],
    ['the state finished', { requestId: REQUEST, state: 'finished' }],
    ['not JSON', 'OK'],
  ]) {
    it(`a success answer with ${label} is a failure that says the fix check may have been asked`, async () => {
      await failing({ answer: json(202, body) }, /unexpected way\. The fix check may have been asked/);
    });
  }

  it('a timeout says the fix check may or may not have been asked', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const r = await failing({ answer: () => { throw timeout; } }, /did not answer within 30 seconds\. The fix check may or may not have been asked: check the fix checks of the project in the portal before running the step again/);
    assert.ok(!/answers that a fix check is already waiting/.test(r.text));
  });

  it('a network error names the cause and says nothing was asked', async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
    await failing({ answer: () => { throw err; } }, /Could not reach the portal at https:\/\/portal\.cyberapid\.com \(ECONNREFUSED\)\. Nothing was asked\./);
  });

  it('an untrusted certificate is before the call: nothing was asked', async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    await failing({ answer: () => { throw err; } }, /\(DEPTH_ZERO_SELF_SIGNED_CERT\)\. Nothing was asked\./);
  });

  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', undefined]) {
    it(`a connection that breaks off (${code}) may have reached the portal: never "nothing was asked"`, async () => {
      const err = new TypeError('fetch failed');
      if (code) err.cause = Object.assign(new Error('other side closed'), { code });
      const r = await failing({ answer: () => { throw err; } }, /broke off .*may or may not have been asked/);
      assert.ok(!/Nothing was asked/.test(r.text));
    });
  }

  it('a redirect (refused by fetch) is not followed with the key', async () => {
    const err = new TypeError('fetch failed');
    err.cause = new Error('unexpected redirect');
    await failing({ answer: () => { throw err; } }, /broke off \(unexpected redirect\)/);
  });
});

describe('helpers', () => {
  it('escapeData keeps a text on one command line', () => {
    assert.equal(escapeData('a%b\r\nc'), 'a%25b%0D%0Ac');
  });

  it('cleanServerText flattens control characters and odd values', () => {
    assert.equal(cleanServerText('a\u0000b\u2028c\td'), 'a b c d');
    assert.equal(cleanServerText(null), '');
    assert.equal(cleanServerText(42), '');
    assert.equal(cleanServerText('ä ö'), 'ä ö');
  });

  it('normalizeBaseUrl: empty is the live portal, a port is fine', () => {
    assert.equal(normalizeBaseUrl(''), DEFAULT_BASE_URL);
    assert.equal(normalizeBaseUrl('https://localhost:44425//'), 'https://localhost:44425');
    assert.equal(normalizeBaseUrl('HTTPS://Portal.Example.com'), 'HTTPS://Portal.Example.com');
    assert.equal(normalizeBaseUrl('https://'), null);
  });

  it('linkOf: an odd link falls back to the fix check page', () => {
    assert.equal(linkOf(undefined, DEFAULT_BASE_URL, PROJECT), HISTORY);
    assert.equal(linkOf('javascript:alert(1)', DEFAULT_BASE_URL, PROJECT), HISTORY);
    assert.equal(linkOf('//evil.example/x', DEFAULT_BASE_URL, PROJECT), HISTORY);
    assert.equal(linkOf('http://portal.cyberapid.com/x', DEFAULT_BASE_URL, PROJECT), HISTORY);
    assert.equal(linkOf('/Retest/History?ProjectId=1', 'https://h', PROJECT), 'https://h/Retest/History?ProjectId=1');
  });
});

describe('the script as GitHub runs it', () => {
  it('a bad key exits 1 with an error line that does not hold the key', () => {
    const badKey = `crk_${'Z'.repeat(40)}`;
    const env = { ...process.env, GITHUB_ACTIONS: 'true', 'INPUT_API-KEY': badKey, 'INPUT_PROJECT-ID': PROJECT };
    delete env.GITHUB_OUTPUT;
    const r = spawnSync(process.execPath, [path.join(ROOT, 'index.js')], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 1);
    const lines = `${r.stdout}${r.stderr}`.split('\n').filter((l) => l && !l.startsWith('::add-mask::'));
    assert.ok(lines.some((l) => l.startsWith('::error::') && l.includes('not a complete portal API key')));
    assert.ok(lines.every((l) => !l.includes(badKey)));
  });
});

describe('action.yml and README', () => {
  const action = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

  it('runs index.js on Node 24 with the three inputs and outputs', () => {
    assert.match(action, /^runs:\n {2}using: 'node24'\n {2}main: 'index\.js'$/m);
    for (const name of ['api-key', 'project-id', 'base-url', 'request-id', 'state', 'link']) {
      assert.match(action, new RegExp(`^ {2}${name}:$`, 'm'));
    }
    assert.match(action, /api-key:\n(?: {4}.*\n)+? {4}required: true/);
    assert.ok(!/api-key:\n(?: {4}.*\n)*? {4}default:/.test(action.split('project-id:')[0]), 'the key has no default');
    assert.match(action, /default: 'https:\/\/portal\.cyberapid\.com'/);
  });

  it('the public text says a fix check uses a retest round and keeps to the public-text rules', () => {
    for (const text of [action, readme]) {
      assert.match(text, /retest round/i);
      assert.ok(!/\bBO\b|back office|automated|\bAI\b|finding candidate/i.test(text));
    }
  });
});
