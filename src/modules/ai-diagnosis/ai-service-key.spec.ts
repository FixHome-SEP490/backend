import { describe, expect, it } from 'vitest';
import { aiServiceHttpOptions } from './ai-diagnosis.module';
import { AiDiagnosisService } from './ai-diagnosis.service';

const config = (values: Record<string, string | undefined>) => ({
  get: <T>(key: string) => values[key] as T,
});

describe('Key sent to the AI Service (05/12/2026)', () => {
  it('sends X-API-Key on every call when a key is configured', () => {
    const options = aiServiceHttpOptions(config({ AI_SERVICE_API_KEY: 'k-123' }) as never);
    expect(options.headers).toEqual({ 'X-API-Key': 'k-123' });
    expect(options.timeout).toBe(60000);
  });

  it('sends no header without a key, so a laptop and the tests run as before', () => {
    expect(aiServiceHttpOptions(config({}) as never).headers).toBeUndefined();
    expect(aiServiceHttpOptions(config({ AI_SERVICE_API_KEY: '   ' }) as never).headers).toBeUndefined();
  });

  it("lets the per-call wait the admin sets (at most 60 s) apply, key or not", () => {
    expect(aiServiceHttpOptions(config({}) as never).timeout).toBe(60000);
  });
});

describe('AI wait the admin sets (ai.timeout_ms, PO 23/12/2026)', () => {
  const build = (value?: number) => new AiDiagnosisService(
    {} as never, {} as never, {} as never, config({}) as never, undefined, undefined,
    value === undefined ? undefined : ({ getInt: async () => value } as never),
  );
  it('uses the admin value, kept between 5 and 60 seconds, and 30 s without config', async () => {
    expect(await build(20000).requestTimeoutMs()).toBe(20000);
    expect(await build(1000).requestTimeoutMs()).toBe(5000);
    expect(await build(600000).requestTimeoutMs()).toBe(60000);
    expect(await build().requestTimeoutMs()).toBe(30000);
  });
});
