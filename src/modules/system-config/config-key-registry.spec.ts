import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { KEY_EFFECT } from './admin-config.service';

/** Every non-spec .ts file under src. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

// ADM-02: a key the code reads must not be marked STALE_REVIEW, or the admin page hides a setting
// that is really in use (additional_cost.approval_ttl_minutes was hidden that way).
describe('config key registry matches the keys the code reads', () => {
  const root = join(__dirname, '..', '..');
  const read = new Set<string>();
  for (const file of sources(root)) {
    if (file.includes(join('system-config', 'admin-config.service.ts'))) continue;
    for (const match of readFileSync(file, 'utf8').matchAll(/\.get(?:Int|String|Bool|Boolean|Number|Json)\(\s*'([a-z0-9_]+\.[a-z0-9_.]+)'/g)) {
      read.add(match[1]);
    }
  }

  it('finds the keys read by the business code', () => {
    expect(read.has('additional_cost.approval_ttl_minutes')).toBe(true);
    expect(read.size).toBeGreaterThan(10);
  });

  it('marks no key in use as STALE_REVIEW', () => {
    const hidden = [...read].filter((key) => KEY_EFFECT[key]?.status === 'STALE_REVIEW');
    expect(hidden).toEqual([]);
  });
});
