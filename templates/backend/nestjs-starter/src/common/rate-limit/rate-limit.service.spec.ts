import { ConfigService } from '@nestjs/config';
import { RateLimitService } from './rate-limit.service';

type InspectableRateLimitService = { buckets: Map<string, unknown> };

function memoryService(): RateLimitService {
  const values: Record<string, unknown> = {
    NODE_ENV: 'test',
    RATE_LIMIT_ENABLED: true,
    RATE_LIMIT_REQUESTS: 30,
    RATE_LIMIT_WINDOW_SECONDS: 60,
    REDIS_URL: undefined,
  };
  const config = {
    get: <T>(key: string, fallback?: T): T | undefined => (key in values ? (values[key] as T) : fallback),
  } as ConfigService;
  return new RateLimitService(config);
}

describe('RateLimitService in-memory fallback', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('purges expired entries after the window while keeping active ones and enforcing the limit', async () => {
    let now = 100_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const service = memoryService();
    const buckets = (service as unknown as InspectableRateLimitService).buckets;

    await expect(service.consume('ip:short', 1, 10)).resolves.toBe('allowed');
    await expect(service.consume('ip:short', 1, 10)).resolves.toBe('limited');
    await expect(service.consume('ip:long', 1, 60)).resolves.toBe('allowed');
    expect([...buckets.keys()]).toEqual(['ip:short', 'ip:long']);

    now = 111_000;
    await expect(service.consume('ip:other', 1, 10)).resolves.toBe('allowed');
    expect(buckets.has('ip:short')).toBe(false);
    expect(buckets.has('ip:long')).toBe(true);
    expect(buckets.has('ip:other')).toBe(true);

    await expect(service.consume('ip:short', 1, 10)).resolves.toBe('allowed');
    await expect(service.consume('ip:short', 1, 10)).resolves.toBe('limited');
  });

  it('caps in-memory buckets at 10,000 entries and evicts the least recently used entry', async () => {
    const now = 100_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const service = memoryService();
    const buckets = (service as unknown as InspectableRateLimitService).buckets;

    for (let index = 0; index < 10_000; index += 1) {
      await service.consume(`ip:${index}`, 5, 60);
    }
    expect(buckets.size).toBe(10_000);

    // Touch ip:0 so ip:1 becomes the least recently used key before overflow.
    await expect(service.consume('ip:0', 5, 60)).resolves.toBe('allowed');
    await expect(service.consume('ip:overflow', 5, 60)).resolves.toBe('allowed');

    expect(buckets.size).toBe(10_000);
    expect(buckets.has('ip:0')).toBe(true);
    expect(buckets.has('ip:1')).toBe(false);
    expect(buckets.has('ip:overflow')).toBe(true);
  });
});
