'use strict';

// CybeRapid by AppSec Labs — "Ask for a Fix Check" GitHub Action.
//
// One call to the portal API: POST /api/v1/projects/{project-id}/fix-checks. It prints the
// state of the request and the portal link, and sets the outputs request-id, state and link.
// No dependencies: Node's own fetch. The API key is a bearer token in the Authorization
// header only; it is masked in the job log and never written to output or error text.

const fs = require('node:fs');

const DEFAULT_BASE_URL = 'https://portal.cyberapid.com';
const KEY_PATTERN = /^crk_[A-Za-z0-9_-]{43}$/; // crk_ + 43 base64url characters
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE_URL_PATTERN = /^https:\/\/[^/?#@\s\\]+$/i; // https, a host (and port), no path, no user info
const REQUEST_TIMEOUT_MS = 30000;
const MAX_SERVER_TEXT = 500;
const MAX_BODY_CHARS = 64 * 1024;
const USER_AGENT = 'cyberapid-fix-check-action/1.0';

// A new request is always "waiting" (to be recorded in the portal); any other state in a POST answer is unexpected.
const WAITING_TEXT = 'waiting to be recorded in the portal';

// A 409 means nothing was asked; the portal's message says why. The words used when it sends none:
const NOT_ASKED_TEXT = {
  gate_closed: 'a fix check of this project cannot be asked now',
  nothing_to_check: 'no finding of this project is open for a fix check',
  use_portal: 'ask for this fix check in the portal',
};

const UNAUTHORIZED_TEXT =
  'The portal did not accept the API key. Check that the api-key input holds the complete key and that the key is '
  + 'still active in the portal under Settings → Integrations, or create a new key there and update the secret.';

// GitHub reads an input named "api-key" from the environment variable INPUT_API-KEY.
const readInput = (env, name) => {
  const value = env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return typeof value === 'string' ? value.trim() : '';
};

// Workflow-command data escaping: a server text can never start a new command line.
const escapeData = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

// A text the portal sent (the reason a fix check cannot be asked): one line, no control
// characters, at most MAX_SERVER_TEXT characters.
const cleanServerText = (value) => {
  if (typeof value !== 'string') {
    return '';
  }
  const flat = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_SERVER_TEXT ? `${flat.slice(0, MAX_SERVER_TEXT)}…` : flat;
};

// '' → the live portal; otherwise an https address with no path (a trailing "/" is dropped). null = refused.
const normalizeBaseUrl = (raw) => {
  const url = (raw || DEFAULT_BASE_URL).replace(/\/+$/, '');
  return BASE_URL_PATTERN.test(url) ? url : null;
};

const historyLink = (baseUrl, projectId) => `${baseUrl}/Retest/History?ProjectId=${projectId}`;

// The portal's link, absolute; a missing or odd one falls back to the project's fix check page.
const linkOf = (value, baseUrl, projectId) => {
  if (typeof value === 'string') {
    const link = cleanServerText(value);
    if (/^https:\/\/\S+$/i.test(link)) {
      return link;
    }
    if (/^\/[^/\s]\S*$/.test(link)) {
      return `${baseUrl}${link}`;
    }
  }
  return historyLink(baseUrl, projectId);
};

const parseJson = (text) => {
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch (e) {
    return null;
  }
};

const makeLog = ({ env, write, appendFile, key }) => {
  const inGitHub = env.GITHUB_ACTIONS === 'true';
  // Belt and braces: whatever we print, the key never appears in it.
  const redact = (text) => (key ? String(text).split(key).join('***') : String(text));
  const line = (text) => write(`${redact(text)}\n`);
  return {
    inGitHub,
    info: (text) => line(text),
    warning: (text) => line(inGitHub ? `::warning::${escapeData(redact(text))}` : `Warning: ${text}`),
    error: (text) => line(inGitHub ? `::error::${escapeData(redact(text))}` : `Error: ${text}`),
    setOutput: (name, value) => {
      const clean = redact(cleanServerText(String(value)));
      if (env.GITHUB_OUTPUT) {
        appendFile(env.GITHUB_OUTPUT, `${name}=${clean}\n`);
      }
    },
  };
};

const describeNetworkError = (err) => {
  const cause = err && err.cause;
  const code = (cause && (cause.code || cause.message)) || (err && (err.code || err.name)) || 'unknown error';
  return cleanServerText(String(code));
};

// Errors that happen before the request is sent: the address is unknown or refuses the
// connection, or its certificate is not trusted. Any other network error may come after
// the portal received the call.
const PRE_SEND_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT']);
const isBeforeSend = (code) => PRE_SEND_CODES.has(code) || /CERT|SELF_SIGNED|^ERR_TLS_/.test(code);

// Runs the step. Returns the exit code: 0 asked (or one already waiting), 1 failed.
const run = async ({ env, fetch, write, appendFile = fs.appendFileSync }) => {
  const key = readInput(env, 'api-key');
  if (env.GITHUB_ACTIONS === 'true' && key) {
    write(`::add-mask::${escapeData(key)}\n`); // the runner hides the key in every later log line
  }
  const log = makeLog({ env, write, appendFile, key });
  const fail = (text) => {
    log.error(text);
    return 1;
  };

  if (!key) {
    return fail('The api-key input is empty. Pass the key from a repository secret, for example '
      + 'api-key: ${{ secrets.CYBERAPID_API_KEY }}.');
  }
  if (!KEY_PATTERN.test(key)) {
    return fail('The api-key input is not a complete portal API key (a key starts with "crk_" and is 47 characters '
      + 'long). Copy the key again into the repository secret.');
  }

  const projectId = readInput(env, 'project-id');
  if (!GUID_PATTERN.test(projectId)) {
    return fail('The project-id input must be a project ID, a GUID such as 3f2c9a52-7b1e-4d6a-9c0e-5a8d1b2f4e77: '
      + 'the ProjectId= value in the address of the project\'s page in the portal.');
  }

  const baseUrl = normalizeBaseUrl(readInput(env, 'base-url'));
  if (!baseUrl) {
    return fail('The base-url input must be an https address with no path, for example https://portal.cyberapid.com.');
  }

  let response;
  let bodyText;
  try {
    response = await fetch(`${baseUrl}/api/v1/projects/${projectId}/fix-checks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
      redirect: 'error', // the key is never carried to another address
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    bodyText = (await response.text()).slice(0, MAX_BODY_CHARS);
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return fail(`The portal did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds. The fix check may or may `
        + 'not have been asked: check the fix checks of the project in the portal before running the step again (a '
        + `second request is refused while the first one is waiting): ${historyLink(baseUrl, projectId)}`);
    }
    const code = describeNetworkError(err);
    if (isBeforeSend(code)) {
      return fail(`Could not reach the portal at ${baseUrl} (${code}). Nothing was asked.`);
    }
    return fail(`The call to the portal at ${baseUrl} broke off (${code}). The fix check may or may not have been `
      + 'asked: check the fix checks of the project in the portal before running the step again (a second request is '
      + `refused while the first one is waiting): ${historyLink(baseUrl, projectId)}`);
  }

  const status = response.status;
  const data = parseJson(bodyText);
  const code = data && typeof data.error === 'string' ? cleanServerText(data.error) : '';

  if (status >= 200 && status < 300) {
    const requestId = data && typeof data.requestId === 'string' ? data.requestId.trim() : '';
    const state = data && typeof data.state === 'string' ? data.state.trim() : '';
    if (!GUID_PATTERN.test(requestId) || state !== 'waiting') {
      return fail(`The portal answered ${status} in an unexpected way. The fix check may have been asked — look at `
        + `the fix checks of the project before running again: ${historyLink(baseUrl, projectId)}`);
    }
    const link = linkOf(data.link, baseUrl, projectId);
    log.info(`Fix check asked for project ${projectId}.`);
    log.info(`State: ${state} — ${WAITING_TEXT}.`);
    log.info(`Request ID: ${requestId}`);
    log.info(`Follow it in the portal: ${link}`);
    log.setOutput('request-id', requestId);
    log.setOutput('state', state);
    log.setOutput('link', link);
    return 0;
  }

  if (status === 401) {
    return fail(UNAUTHORIZED_TEXT);
  }
  if (status === 404) {
    return fail(`No project with the ID ${projectId} is visible to this key's organization. Check the project-id `
      + 'input: the ProjectId= value in the address of the project\'s page in the portal. Nothing was asked.');
  }
  if (status === 409 && code === 'already_waiting') {
    const link = historyLink(baseUrl, projectId);
    log.warning(`A fix check of project ${projectId} is already waiting. No new one was asked.`);
    log.info(`Follow it in the portal: ${link}`);
    log.setOutput('state', 'already_waiting');
    log.setOutput('link', link);
    return 0;
  }
  if (status === 409 && Object.prototype.hasOwnProperty.call(NOT_ASKED_TEXT, code)) {
    // gate_closed, nothing_to_check, use_portal: nothing was asked; the portal's message says why.
    const reason = cleanServerText(data && data.message) || NOT_ASKED_TEXT[code];
    return fail(`The fix check was not asked: ${reason}`
      + `${/[.!?]$/.test(reason) ? '' : '.'} Details in the portal: ${historyLink(baseUrl, projectId)}`);
  }
  if (status === 429) {
    const retryAfter = parseInt(response.headers.get('retry-after') || '', 10);
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? `${retryAfter} seconds` : 'a minute';
    return fail(`Too many calls with this API key. Nothing was asked — wait ${wait} and run the step again.`);
  }
  if (status === 503 && code === 'try_again') {
    return fail('The portal could not take the request just now. Nothing was asked — run the step again in a minute.');
  }
  const errorId = data && typeof data.errorId === 'string' ? cleanServerText(data.errorId).slice(0, 64) : '';
  return fail(`The portal API answered ${status}${code ? ` (${code})` : ''}${errorId ? `, error ID ${errorId}` : ''}. `
    + `Please try again later. Fix checks of the project: ${historyLink(baseUrl, projectId)}`);
};

module.exports = {
  run,
  readInput,
  escapeData,
  cleanServerText,
  normalizeBaseUrl,
  linkOf,
  DEFAULT_BASE_URL,
  KEY_PATTERN,
  GUID_PATTERN,
  REQUEST_TIMEOUT_MS,
  UNAUTHORIZED_TEXT,
};

if (require.main === module) {
  run({ env: process.env, fetch: globalThis.fetch, write: (text) => process.stdout.write(text) })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      // Never the error's text: it could hold a header value. The name is enough to report it.
      process.stdout.write(`::error::The step failed unexpectedly (${escapeData(err && err.name ? err.name : 'Error')}).\n`);
      process.exitCode = 1;
    });
}
