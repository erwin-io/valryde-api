import type { ChallengeType } from '../domain/identity.js';

export const AUTH_CALLBACK_ORIGIN = 'https://valryde-api.vercel.app';
export const AUTH_CALLBACK_PATHS = {
  VERIFY_EMAIL: '/auth/verify-email',
  RESET_PASSWORD: '/auth/reset-password',
  VERIFY_EMAIL_CHANGE: '/account/confirm-email-change',
} as const satisfies Record<ChallengeType, string>;

/** Owned HTTPS pages accept only fragments, keeping the secret out of HTTP URLs. */
export function isHostedAuthCallback(url: URL, type: ChallengeType): boolean {
  return url.origin === AUTH_CALLBACK_ORIGIN && url.pathname === AUTH_CALLBACK_PATHS[type];
}
