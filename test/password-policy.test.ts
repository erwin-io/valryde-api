import { describe, expect, it } from 'vitest';
import { isValidNewPassword } from '../src/lib/password-policy.js';

describe('human account password policy', () => {
  it('accepts eight to 128 characters without complexity or trimming', () => {
    expect(isValidNewPassword('12345678')).toBe(true);
    expect(isValidNewPassword('abcdefgh')).toBe(true);
    expect(isValidNewPassword(' '.repeat(8))).toBe(true);
    expect(isValidNewPassword('💙'.repeat(8))).toBe(true);
    expect(isValidNewPassword('a'.repeat(128))).toBe(true);
    expect(isValidNewPassword('💙'.repeat(7))).toBe(false);
    expect(isValidNewPassword('1234567')).toBe(false);
    expect(isValidNewPassword('a'.repeat(129))).toBe(false);
  });
});
