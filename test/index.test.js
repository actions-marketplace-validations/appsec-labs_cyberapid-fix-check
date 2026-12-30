'use strict';

// Every HTTP call is a fake fetch; no test reaches a portal.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  run, escapeData, cleanServerText, normalizeBaseUrl, linkOf, releaseOf, DEFAULT_BASE_URL, UNAUTHORIZED_TEXT,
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
const step = async ({ key = KEY, project = PROJECT, baseUrl, answer, github = true, outputFile = true, more = {} } = {}) => {
  const calls = [];
  const outputs = {};
  const env = { 'INPUT_API-KEY': key, 'INPUT_PROJECT-ID': project };
  if (baseUrl !== undefined) env['INPUT_BASE-URL'] = baseUrl;
  if (github) env.GITHUB_ACTIONS = 'true';
  if (outputFile) env.GITHUB_OUTPUT = '/fake/output';
  Object.assign(env, more);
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
      baseUrl: 'https://localhost:8443/',
      answer: json(202, { requestId: REQUEST, state: 'waiting', link: `/Retest/History?ProjectId=${PROJECT}` }),
    });
    assert.equal(r.code, 0);
    assert.equal(r.calls[0].url, `https://localhost:8443/api/v1/projects/${PROJECT}/fix-checks`);
    assert.equal(r.outputs.link, `https://localhost:8443/Retest/History?ProjectId=${PROJECT}`);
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

describe('asking for a release check', () => {
  const COVER = '7a1d4c80-2b5f-4e93-8d6a-1c9e0f3b5a27';
  const COVER_PAGE = `${DEFAULT_BASE_URL}/Cover/Index?coverId=${COVER}`;
  const SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  const release = ({ more = {}, ...options } = {}) => step({
    project: '',
    more: { INPUT_REQUEST: 'release-test', 'INPUT_COVER-ID': COVER, GITHUB_REF_NAME: 'v1.42.0', GITHUB_SHA: SHA, ...more },
    ...options,
  });
  const accepted = () => json(202, { requestId: REQUEST, state: 'accepted', link: COVER_PAGE });
  const failing = async (options, pattern, { calls = 1 } = {}) => {
    const r = await release(options);
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, calls);
    const errors = r.visible.filter((l) => l.startsWith('::error::'));
    assert.equal(errors.length, 1);
    assert.match(errors[0], pattern);
    assert.ok(!/project|fix check/i.test(errors[0]), 'a release check message names no project and no fix check');
    assertNoKey(r);
    assert.deepEqual(r.outputs, {});
    return r;
  };

  it('posts the version and the commit to the cover route; no project id is asked for', async () => {
    const r = await release({ answer: accepted() });
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].url, `${DEFAULT_BASE_URL}/api/v1/covers/${COVER}/release-tests`);
    assert.equal(r.calls[0].init.method, 'POST');
    assert.equal(r.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(r.calls[0].init.headers['Content-Type'], 'application/json');
    assert.equal(r.calls[0].init.redirect, 'error');
    assert.deepEqual(JSON.parse(r.calls[0].init.body), { version: 'v1.42.0', commit: SHA });
    assert.match(r.text, new RegExp(`Release check asked for cover ${COVER}\\.`));
    assert.match(r.text, /State: accepted — waiting to be recorded in the portal\./);
    assert.deepEqual(r.outputs, { 'request-id': REQUEST, state: 'accepted', link: COVER_PAGE });
    assertNoKey(r);
  });

  it('a project id given as well is not used', async () => {
    const r = await release({ project: PROJECT, answer: accepted() });
    assert.equal(r.code, 0);
    assert.ok(!r.calls[0].url.includes(PROJECT));
  });

  it('without request it is the fix check as before, also when a cover id is given', async () => {
    for (const more of [{ 'INPUT_COVER-ID': COVER }, { INPUT_REQUEST: '' }, { INPUT_REQUEST: 'fix-check' }]) {
      const r = await step({ more, answer: json(202, { requestId: REQUEST, state: 'waiting', link: HISTORY }) });
      assert.equal(r.code, 0);
      assert.equal(r.calls[0].url, `${DEFAULT_BASE_URL}/api/v1/projects/${PROJECT}/fix-checks`);
      assert.equal(r.calls[0].init.body, undefined);
      assert.equal(r.calls[0].init.headers['Content-Type'], undefined);
    }
  });

  for (const bad of ['release-check', 'release_test', 'release-tests', 'constructor', 'fix-check release-test']) {
    it(`the request "${bad}" is refused without a call`, async () => {
      const r = await release({ more: { INPUT_REQUEST: bad } });
      assert.equal(r.code, 1);
      assert.equal(r.calls.length, 0);
      assert.match(r.text, /request input must be fix-check \(the default\) or release-test\. Nothing was asked\./);
    });
  }

  for (const bad of ['', '1234', COVER.replace(/-/g, ''), `${COVER}/../me`, `${COVER}?a=1`, COVER.slice(1)]) {
    it(`the cover id "${bad}" is refused without a call`, async () => {
      await failing({ more: { 'INPUT_COVER-ID': bad } }, /cover-id input must be a cover ID/, { calls: 0 });
    });
  }

  it('releaseOf: the version input wins; a long branch name is cut, a long input is not; odd values are left out', () => {
    assert.deepEqual(releaseOf({ INPUT_VERSION: ' 1.42.0 ', GITHUB_REF_NAME: 'main', GITHUB_SHA: SHA }), { version: '1.42.0', commit: SHA });
    assert.deepEqual(releaseOf({ GITHUB_REF_NAME: 'b'.repeat(90) }), { version: 'b'.repeat(60) });
    assert.equal(releaseOf({ GITHUB_REF_NAME: `${'b'.repeat(59)}\u{1F600}x` }).version, 'b'.repeat(59)); // never half a character
    assert.equal(releaseOf({ INPUT_VERSION: 'v'.repeat(61) }).version.length, 61); // the portal answers 400 and names the field
    // invisible format characters: left out of the default name (before the cut), never of the version input
    assert.equal(releaseOf({ GITHUB_REF_NAME: 'fix\u200D-\u200Elogin\uFEFF' }).version, 'fix-login');
    assert.equal(releaseOf({ GITHUB_REF_NAME: `${'\u200D'.repeat(5)}${'b'.repeat(60)}` }).version, 'b'.repeat(60));
    assert.deepEqual(releaseOf({ GITHUB_REF_NAME: '\u200D\u200B' }), {});
    assert.equal(releaseOf({ GITHUB_REF_NAME: 'גרסה-\u{1F600}' }).version, 'גרסה-\u{1F600}');
    assert.equal(releaseOf({ INPUT_VERSION: '1\u200D2', GITHUB_REF_NAME: 'main' }).version, '1\u200D2'); // the portal answers 400
    assert.deepEqual(releaseOf({ GITHUB_SHA: 'not-a-commit' }), {});
    assert.deepEqual(releaseOf({}), {});
  });

  it('an odd branch name stays one JSON value and is never printed', async () => {
    const odd = 'x","note":"$(id)`id`\n::error::y';
    const r = await release({ more: { GITHUB_REF_NAME: odd }, answer: accepted() });
    assert.deepEqual(JSON.parse(r.calls[0].init.body), { version: odd, commit: SHA });
    assert.ok(!r.text.includes('$(id)') && !r.text.includes('::error::'));
  });

  for (const [status, code, message] of [
    [409, 'key_not_allowed', 'This API key may not start tests. The main contact can create a key that may, in Settings → Integrations.'],
    [409, 'not_available', 'Release checks are not set up for this system.'],
    [400, 'bad_request', 'version: one line of text, at most 60 characters.'],
  ]) {
    it(`${status} ${code}: the portal's reason, nothing asked`, async () => {
      const r = await failing({ answer: json(status, { error: code, message }) }, /^::error::The release check was not asked: /);
      assert.ok(r.text.includes(message) && r.text.includes(COVER_PAGE));
    });
    it(`${status} ${code} without a message still says why`, async () => {
      await failing({ answer: json(status, { error: code }) }, /The release check was not asked: \S.*\. Details in the portal: /);
    });
  }

  it('a code of the fix check is not one of the release check\'s, and the other way round', async () => {
    await failing({ answer: json(409, { error: 'already_waiting' }) }, /answered 409 \(already_waiting\)/);
    await failing({ answer: json(409, { error: 'gate_closed' }) }, /answered 409 \(gate_closed\)/);
    const fix = await step({ answer: json(409, { error: 'not_available' }) });
    assert.equal(fix.code, 1);
    assert.match(fix.text, /answered 409 \(not_available\)/);
  });

  it('401, 404, 429, 503 and 500', async () => {
    await failing({ answer: json(401, { error: 'unauthorized' }) }, /did not accept the API key/);
    await failing({ answer: json(404, { error: 'not_found' }) }, /No cover with the ID 7a1d4c80.* is visible.*Nothing was asked/);
    await failing({ answer: json(429, { error: 'rate_limited' }, { 'Retry-After': '1800' }) }, /or for this cover\. Nothing was asked — wait 1800 seconds/);
    await failing({ answer: json(503, { error: 'try_again' }) }, /Nothing was asked — run the step again/);
    await failing({ answer: json(500, { error: 'server_error', errorId: 'e-42' }) }, /error ID e-42.*Release checks of the cover: /);
  });

  for (const [label, body] of [
    ['the fix check\'s state', { requestId: REQUEST, state: 'waiting' }],
    ['no request id', { state: 'accepted' }],
    ['a later state', { requestId: REQUEST, state: 'not_recorded' }],
    ['not JSON', 'OK'],
  ]) {
    it(`a success answer with ${label} is a failure that says it may have been asked`, async () => {
      await failing({ answer: json(202, body) }, /unexpected way\. The release check may have been asked/);
    });
  }

  it('a timeout and a broken connection never say "nothing was asked"', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    for (const [err, pattern] of [[timeout, /did not answer within 30 seconds/], [reset, /broke off \(ECONNRESET\)/]]) {
      const r = await failing({ answer: () => { throw err; } }, pattern);
      assert.match(r.text, /may or may not have been asked.*Running the step again is safe/);
      assert.ok(!/Nothing was asked/.test(r.text));
    }
  });

  it('a missing or odd link falls back to the page of the cover', async () => {
    const r = await release({ answer: json(202, { requestId: REQUEST, state: 'accepted', link: '//evil.example/x' }) });
    assert.equal(r.outputs.link, COVER_PAGE);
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
    assert.equal(normalizeBaseUrl('https://localhost:8443//'), 'https://localhost:8443');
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

  it('runs index.js on Node 24 with its inputs and outputs; only the key is always required', () => {
    assert.match(action, /^runs:\n {2}using: 'node24'\n {2}main: 'index\.js'$/m);
    for (const name of ['api-key', 'request', 'project-id', 'cover-id', 'version', 'base-url', 'request-id', 'state', 'link']) {
      assert.match(action, new RegExp(`^ {2}${name}:$`, 'm'));
    }
    assert.match(action, /api-key:\n(?: {4}.*\n)+? {4}required: true/);
    assert.ok(!/api-key:\n(?: {4}.*\n)*? {4}default:/.test(action.split('  request:')[0]), 'the key has no default');
    assert.equal((action.match(/required: true/g) || []).length, 1);
    assert.match(action, /default: 'fix-check'/);
    assert.ok(action.match(/^description: '(.*)'$/m)[1].length < 125, 'GitHub Marketplace cuts a longer description');
    assert.match(action, /default: 'https:\/\/portal\.cyberapid\.com'/);
  });

  it('action.yml and the README say that a fix check uses a retest round', () => {
    for (const text of [action, readme]) {
      assert.match(text, /retest round/i);
    }
  });

  it('the README puts no ${{ }} value anywhere but a "name: value" line of a secret or a variable', () => {
    const lines = readme.split('\n').filter((l) => l.includes('${{'));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, /^\s+[\w-]+: \$\{\{ (secrets|vars)\.\w+ \}\}$/);
    assert.match(readme, /continue-on-error: true\n {2}uses: .*\n(?: {2}.*\n)*? {4}request: release-test\n {4}cover-id: /);
  });
});
