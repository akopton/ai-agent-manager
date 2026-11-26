// Shared by repository context retrieval and conversation file mentions (C5.3).

/**
 * Validates a repository-relative path as the application stores and Git reports it: relative,
 * `/`-separated, normalized, without `.`/`..` segments, control characters or a trailing slash.
 */
export const isRepositoryRelativePath = (value: string): boolean =>
  value.length > 0 &&
  value.length <= 1_000 &&
  !value.startsWith('/') &&
  !value.endsWith('/') &&
  !/^[A-Za-z]:/.test(value) &&
  !value.includes('\\') &&
  !/\p{Default_Ignorable_Code_Point}/u.test(value) &&
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused.
  !/[\u0000-\u001f\u007f]/.test(value) &&
  value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
