import { describe, expect, it } from 'vitest';
import { aiServiceHttpOptions } from './ai-diagnosis.module';

const config = (values: Record<string, string | undefined>) => ({
  get: <T>(key: string) => values[key] as T,
});

describe('Key sent to the AI Service (05/12/2026)', () => {
  it('sends X-API-Key on every call when a key is configured', () => {
    const options = aiServiceHttpOptions(config({ AI_SERVICE_API_KEY: 'k-123' }) as never);
    expect(options.headers).toEqual({ 'X-API-Key': 'k-123' });
    expect(options.timeout).toBe(30000);
  });

  it('sends no header without a key, so a laptop and the tests run as before', () => {
    expect(aiServiceHttpOptions(config({}) as never).headers).toBeUndefined();
    expect(aiServiceHttpOptions(config({ AI_SERVICE_API_KEY: '   ' }) as never).headers).toBeUndefined();
  });

  it('keeps the 30 second timeout either way', () => {
    expect(aiServiceHttpOptions(config({}) as never).timeout).toBe(30000);
  });
});
