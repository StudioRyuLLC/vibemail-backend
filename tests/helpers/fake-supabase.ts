import type { SupabaseClient } from '@supabase/supabase-js';

export type Call = { method: string; args: unknown[] };

/**
 * Chainable stand-in for a supabase-js query builder. Records every call and
 * resolves to the given result when awaited.
 */
export function fakeSupabase(result: { data?: unknown; error?: { message: string } | null } = {}) {
  const calls: Call[] = [];
  const tables: string[] = [];
  const builder: Record<string, unknown> = {};
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return builder;
    };
  for (const method of [
    'select', 'eq', 'in', 'contains', 'order', 'limit', 'or',
    'upsert', 'update', 'delete', 'returns', 'single', 'maybeSingle',
  ]) {
    builder[method] = record(method);
  }
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: result.data ?? null, error: result.error ?? null });

  const client = {
    from: (table: string) => {
      tables.push(table);
      return builder;
    },
  } as unknown as SupabaseClient;
  return { client, calls, tables };
}
