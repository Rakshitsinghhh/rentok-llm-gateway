const PG_URI_CREDENTIALS_RE = /(postgres(?:ql)?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi;

export function sanitizeDatabaseErrorMessage(message: string): string {
  return message.replace(PG_URI_CREDENTIALS_RE, '$1***:***@');
}

export interface FormattedDatabaseError {
  name: string;
  message: string;
  code?: string | number;
  errno?: string | number;
  syscall?: string;
  cause?: FormattedDatabaseError;
  errors?: FormattedDatabaseError[];
}

export function formatDatabaseError(err: unknown, depth = 0): FormattedDatabaseError {
  if (depth > 4) {
    return { name: 'Error', message: '[Max error cause depth reached]' };
  }

  if (!(err instanceof Error)) {
    return {
      name: 'NonError',
      message: sanitizeDatabaseErrorMessage(String(err)),
    };
  }

  const record = err as Error & {
    code?: unknown;
    errno?: unknown;
    syscall?: unknown;
    cause?: unknown;
    errors?: unknown[];
  };

  const formatted: FormattedDatabaseError = {
    name: err.name || 'Error',
    message: sanitizeDatabaseErrorMessage(err.message || ''),
  };

  if (typeof record.code === 'string' || typeof record.code === 'number') {
    formatted.code = record.code;
  }
  if (typeof record.errno === 'string' || typeof record.errno === 'number') {
    formatted.errno = record.errno;
  }
  if (typeof record.syscall === 'string') {
    formatted.syscall = record.syscall;
  }

  if (Array.isArray(record.errors) && record.errors.length > 0) {
    formatted.errors = record.errors.map((nested) => formatDatabaseError(nested, depth + 1));
  }

  if (record.cause !== undefined) {
    formatted.cause = formatDatabaseError(record.cause, depth + 1);
  }

  return formatted;
}
