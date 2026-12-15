import { describe, expect, it } from 'vitest';
import { formatDatabaseError, sanitizeDatabaseErrorMessage } from '../../src/lib/db-error.js';

describe('database error formatting and sanitization', () => {
  it('exposes nested AggregateError causes, codes, and names when outer message is empty', () => {
    const innerIpv4 = Object.assign(new Error('connect ETIMEDOUT 198.51.100.1:5432'), {
      code: 'ETIMEDOUT',
      errno: -110,
      syscall: 'connect',
    });
    const innerIpv6 = Object.assign(new Error('connect ENETUNREACH 2001:db8::1:5432'), {
      code: 'ENETUNREACH',
      errno: -101,
      syscall: 'connect',
    });
    const agg = new AggregateError([innerIpv4, innerIpv6], '');

    const formatted = formatDatabaseError(agg);
    expect(formatted.name).toBe('AggregateError');
    expect(formatted.message).toBe('');
    expect(formatted.errors).toHaveLength(2);
    expect(formatted.errors?.[0]).toMatchObject({
      name: 'Error',
      code: 'ETIMEDOUT',
      errno: -110,
      syscall: 'connect',
    });
    expect(formatted.errors?.[1]).toMatchObject({
      name: 'Error',
      code: 'ENETUNREACH',
      errno: -101,
      syscall: 'connect',
    });
  });

  it('preserves nested cause chains and redacts connection URI credentials', () => {
    const root = Object.assign(
      new Error('Failed connecting to postgresql://neon_user:top_secret_pw@ep-example.neon.tech/neondb'),
      { code: 'ECONNREFUSED' },
    );
    const wrapped = new Error('Initialize failed', { cause: root });

    const formatted = formatDatabaseError(wrapped);
    expect(formatted.cause?.code).toBe('ECONNREFUSED');
    expect(formatted.cause?.message).not.toContain('top_secret_pw');
    expect(formatted.cause?.message).toContain('postgresql://***:***@ep-example.neon.tech/neondb');
    expect(
      sanitizeDatabaseErrorMessage('postgres://alice:s3cr3t@localhost:5432/db'),
    ).toBe('postgres://***:***@localhost:5432/db');
  });
});
