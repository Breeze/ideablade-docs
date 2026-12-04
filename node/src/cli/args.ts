import { parseArgs } from 'node:util';

/** --name value options, plus the rest as positional words. */
export function args<const T extends string>(names: T[]) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(names.map((n) => [n, { type: 'string' as const }])),
  });
  return { options: values as Partial<Record<T, string>>, rest: positionals };
}
