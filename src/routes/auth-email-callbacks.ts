import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ChallengeType } from '../domain/identity.js';
import { AUTH_CALLBACK_PATHS } from '../lib/auth-email-links.js';
import { PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH } from '../lib/password-policy.js';

const pages = {
  VERIFY_EMAIL: {
    title: 'Verify your email',
    button: 'Verify email',
    success: 'Your email is verified. Return to VALRYDE and sign in.',
    endpoint: '/api/auth/verify-email',
  },
  RESET_PASSWORD: {
    title: 'Reset your password',
    button: 'Reset password',
    success: 'Your password has been updated. Return to VALRYDE and sign in.',
    endpoint: '/api/auth/reset-password',
  },
  VERIFY_EMAIL_CHANGE: {
    title: 'Confirm your new email',
    button: 'Confirm email change',
    success: 'Your email address has been updated. Return to VALRYDE and sign in.',
    endpoint: '/api/auth/confirm-email-change',
  },
} as const satisfies Record<ChallengeType, Record<string, string>>;

export function registerAuthEmailCallbacks(app: FastifyInstance): void {
  for (const type of Object.keys(AUTH_CALLBACK_PATHS) as ChallengeType[]) {
    app.get(AUTH_CALLBACK_PATHS[type], { schema: { hide: true } }, async (_request, reply) => {
      const nonce = randomBytes(18).toString('base64');
      // No network calls for GET/HEAD, no template interpolation of request data,
      // no third-party resources or query tokens, and no caching of callback pages.
      return reply
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Robots-Tag', 'noindex, nofollow')
        .header('Content-Security-Policy', [
          "default-src 'none'",
          "base-uri 'none'",
          "frame-ancestors 'none'",
          "form-action 'none'",
          "connect-src 'self'",
          "script-src 'nonce-" + nonce + "'",
          "style-src 'nonce-" + nonce + "'",
        ].join('; '))
        .type('text/html; charset=utf-8')
        .send(renderCallback(type, nonce));
    });
  }
}

function renderCallback(type: ChallengeType, nonce: string): string {
  const page = pages[type];
  const reset = type === 'RESET_PASSWORD';
  // All interpolated values are server-owned constants or a cryptographic CSP nonce.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · VALRYDE</title>
<style nonce="${nonce}">
:root { color-scheme:light; font:16px/1.5 system-ui,sans-serif; color:#17211d; background:#f4f6f5; }
* { box-sizing:border-box; }
body { margin:0; padding:24px 16px; display:grid; min-height:100vh; place-items:center; }
main { width:min(100%,440px); background:#fff; border:1px solid #d7deda; border-radius:16px; padding:24px; }
.brand { color:#0b6e4f; font-size:13px; font-weight:800; letter-spacing:.12em; }
h1 { font-size:25px; line-height:1.2; margin:12px 0; }
p { color:#43534b; }
label { display:block; font-size:14px; font-weight:600; margin:14px 0 6px; }
input { width:100%; border:2px solid #a9b0ab; border-radius:10px; padding:12px; font:inherit; }
input:focus { border-color:#0b6e4f; outline:2px solid #0b6e4f; outline-offset:2px; }
button { width:100%; border:0; border-radius:12px; min-height:48px; background:#0b6e4f; color:white; font:600 16px system-ui,sans-serif; padding:12px; margin-top:16px; }
button:disabled { opacity:.55; }
button:focus-visible { outline:2px solid #0b6e4f; outline-offset:3px; }
#status { overflow-wrap:anywhere; }
#status[data-error="true"] { color:#b42318; }
[hidden] { display:none !important; }
</style>
</head>
<body>
<main>
<div class="brand">VALRYDE</div>
<h1>${page.title}</h1>
<p>Continue only if you requested this email. Your link can be used once.</p>
<form id="callback" hidden>
${reset ? `<label for="password">New password</label><input id="password" type="password" autocomplete="new-password" aria-describedby="password-help" required><p id="password-help">Use ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters.</p><label for="confirm">Confirm password</label><input id="confirm" type="password" autocomplete="new-password" required>` : ''}
<button type="submit" id="continue">${page.button}</button>
</form>
<p id="status" role="status" aria-live="polite"></p>
<noscript>Enable JavaScript to complete this request, or request a new email from the VALRYDE app.</noscript>
</main>
<script nonce="${nonce}">
(function () {
  'use strict';
  const form = document.getElementById('callback');
  const button = document.getElementById('continue');
  const status = document.getElementById('status');
  const password = document.getElementById('password');
  const confirm = document.getElementById('confirm');
  const isReset = ${JSON.stringify(reset)};
  const fragment = new URLSearchParams(location.hash.slice(1));
  let token = fragment.get('token');
  // Never use query-string tokens or retain the fragment in browser history.
  history.replaceState(null, '', location.pathname);
  function show(message, error) {
    status.textContent = message;
    status.dataset.error = String(error);
  }
  if (fragment.getAll('token').length !== 1 || !token || token.length < 20 || token.length > 512 || !/^[A-Za-z0-9_.-]+$/.test(token)) {
    token = null;
    show('This link is missing or invalid. Request a new email in VALRYDE.', true);
    return;
  }
  form.hidden = false;
  let submitting = false;
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (submitting || !token) return;
    const body = { token };
    if (isReset) {
      const length = Array.from(password.value).length;
      if (length < ${PASSWORD_MIN_LENGTH} || length > ${PASSWORD_MAX_LENGTH}) {
        show('Use ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters for your password.', true);
        return;
      }
      if (password.value !== confirm.value) {
        show('Passwords do not match.', true);
        return;
      }
      body.password = password.value;
    }
    submitting = true;
    button.disabled = true;
    show('Please wait…', false);
    try {
      const response = await fetch(${JSON.stringify(page.endpoint)}, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(body),
      });
      if (response.ok) {
        token = null;
        form.reset();
        form.hidden = true;
        show(${JSON.stringify(page.success)}, false);
      } else if (response.status === 400 || response.status === 401 || response.status === 403) {
        token = null;
        form.reset();
        form.hidden = true;
        show('This link is invalid, expired or already used. Request a new email in VALRYDE.', true);
      } else {
        show('Unable to complete this request right now. Please try again.', true);
      }
    } catch {
      show('Could not connect. Check your internet connection and try again.', true);
    } finally {
      submitting = false;
      if (token) button.disabled = false;
    }
  });
}());
</script>
</body></html>`;
}
