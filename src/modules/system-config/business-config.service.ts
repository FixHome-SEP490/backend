// src/modules/system-config/business-config.service.ts
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SystemConfig } from './entities/system-config.entity';

/**
 * P2.3: Business config service with 60s in-memory cache.
 * Service layer reads config via `getBusiness(key)` — never reads DB directly in loops,
 * never reads from .env for business values.
 */
@Injectable()
export class BusinessConfigService implements OnModuleInit {
  private readonly logger = new Logger(BusinessConfigService.name);
  private cache = new Map<string, string>();
  private cacheLoadedAt = 0;
  /** Bumped by every invalidation, so a read that started before it is never kept as fresh. */
  private generation = 0;
  private static readonly CACHE_TTL_MS = 60_000; // 60s

  constructor(
    @InjectRepository(SystemConfig)
    private readonly configRepo: Repository<SystemConfig>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refreshCache();
  }

  /**
   * Get a business config value by key.
   * Returns the raw string value. Caller is responsible for parsing.
   */
  async get(key: string): Promise<string | null> {
    if (this.isCacheStale()) {
      await this.refreshCache();
    }
    return this.cache.get(key) ?? null;
  }

  /** Get an integer config value with a fallback default. */
  async getInt(key: string, defaultValue: number): Promise<number> {
    const raw = await this.get(key);
    if (raw === null) return defaultValue;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : defaultValue;
  }

  /**
   * The cached integer for code that cannot wait (a synchronous file check): never reads the
   * database on the request; when the cache is older than 60 s it refreshes in the background,
   * so an admin change applies within about a minute, like every other key.
   */
  peekInt(key: string, defaultValue: number): number {
    if (this.isCacheStale()) void this.refreshCache().catch(() => undefined);
    const raw = this.cache.get(key);
    if (raw === undefined) return defaultValue;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : defaultValue;
  }

  /** Get a bigint config value (VND amounts — P3.4). */
  async getBigInt(key: string, defaultValue: bigint): Promise<bigint> {
    const raw = await this.get(key);
    if (raw === null) return defaultValue;
    try {
      return BigInt(raw);
    } catch {
      return defaultValue;
    }
  }

  /** Get a string config value with a fallback default. */
  async getString(key: string, defaultValue: string): Promise<string> {
    const raw = await this.get(key);
    return raw ?? defaultValue;
  }

  /**
   * Update a config value. Used by Admin config endpoint.
   * Invalidates cache immediately so next read gets fresh data.
   */
  async set(
    key: string,
    value: string,
    updatedByUserId: string,
  ): Promise<SystemConfig> {
    const config = await this.configRepo.findOneBy({ key });
    if (!config) {
      throw new Error(`Config key "${key}" not found`);
    }
    config.value = value;
    config.updatedByUserId = updatedByUserId;
    const saved = await this.configRepo.save(config);
    this.invalidateCache();
    return saved;
  }

  /** Get all configs (for admin UI). */
  async getAll(): Promise<SystemConfig[]> {
    return this.configRepo.find({ order: { key: 'ASC' } });
  }

  /** Force-refresh the cache (e.g., after role_permissions change). */
  invalidateCache(): void {
    this.generation += 1;
    this.cacheLoadedAt = 0;
  }

  private isCacheStale(): boolean {
    return (
      Date.now() - this.cacheLoadedAt > BusinessConfigService.CACHE_TTL_MS
    );
  }

  private async refreshCache(): Promise<void> {
    const generation = this.generation;
    try {
      // The cache keeps key -> value only; descriptions and audit columns are not read (PO 14/10/2026: egress).
      const configs = await this.configRepo.find({ select: { key: true, value: true } });
      const newCache = new Map<string, string>();
      for (const c of configs) {
        newCache.set(c.key, c.value);
      }
      const current = generation === this.generation;
      // Read before an admin change: never replaces a newer read, and is never kept for the next 60 s.
      if (!current && this.cacheLoadedAt > 0) return;
      this.cache = newCache;
      this.cacheLoadedAt = current ? Date.now() : 0;
      this.logger.debug(`Config cache refreshed: ${newCache.size} keys`);
    } catch (error) {
      this.logger.error('Failed to refresh config cache', error);
    }
  }
}
