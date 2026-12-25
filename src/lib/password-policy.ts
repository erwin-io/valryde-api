// Shared human-account creation/change policy; existing credentials are verified
// separately and must not be rejected just for predating the new minimum.
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export function isValidNewPassword(password: string): boolean {
  // JSON Schema counts Unicode code points; match that rule for direct service
  // and CLI entry points as well. Never trim or normalize credential contents.
  const length = Array.from(password).length;
  return length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH;
}

export const PASSWORD_LENGTH_DESCRIPTION = `${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters`;
