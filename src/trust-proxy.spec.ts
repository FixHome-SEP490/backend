import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { TRUSTED_PROXIES } from './setup-app';

const appSeeing = () => {
  const app = express();
  app.set('trust proxy', TRUSTED_PROXIES);
  app.get('/ip', (req, res) => {
    res.json({ ip: req.ip });
  });
  return app;
};

describe('Caller address behind Caddy (05/12/2026)', () => {
  it('takes the address Caddy forwards, so each caller has their own limit', async () => {
    const res = await request(appSeeing()).get('/ip').set('X-Forwarded-For', '203.0.113.9');
    expect(res.body.ip).toBe('203.0.113.9');
  });

  it('trusts only loopback and private-network proxies', () => {
    const trust = appSeeing().get('trust proxy fn') as (addr: string, i: number) => boolean;
    expect(trust('127.0.0.1', 0)).toBe(true);
    expect(trust('172.18.0.3', 0)).toBe(true); // Caddy on the Docker network
    expect(trust('10.0.0.5', 0)).toBe(true);
    expect(trust('18.141.75.124', 0)).toBe(false);
    expect(trust('203.0.113.9', 0)).toBe(false);
  });

  it('ignores X-Forwarded-For sent by a caller on the internet', () => {
    const trust = appSeeing().get('trust proxy fn') as (addr: string, i: number) => boolean;
    // A public caller is not a trusted hop, so whatever it claims is never read.
    expect(trust('198.51.100.7', 0)).toBe(false);
  });

  it('two callers behind the same proxy are told apart', async () => {
    const app = appSeeing();
    const a = await request(app).get('/ip').set('X-Forwarded-For', '203.0.113.1');
    const b = await request(app).get('/ip').set('X-Forwarded-For', '203.0.113.2');
    expect(a.body.ip).not.toBe(b.body.ip);
  });
});
