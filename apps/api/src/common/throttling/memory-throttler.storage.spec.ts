import { MemoryThrottlerStorage } from './memory-throttler.storage';

describe('MemoryThrottlerStorage', () => {
  let storage: MemoryThrottlerStorage;

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new MemoryThrottlerStorage();
  });

  afterEach(() => jest.useRealTimers());

  it('blocks over the limit and frees the key when its window ends', async () => {
    for (let i = 1; i <= 2; i += 1) expect((await storage.increment('a', 60_000, 2)).isBlocked).toBe(false);
    jest.advanceTimersByTime(20_000);
    expect(await storage.increment('a', 60_000, 2)).toMatchObject({ isBlocked: true, timeToBlockExpire: 40 });
    jest.advanceTimersByTime(40_000);
    expect(await storage.increment('a', 60_000, 2)).toMatchObject({ isBlocked: false, totalHits: 1 });
  });

  // El almacenamiento por defecto de @nestjs/throttler falla aquí: al desbloquear "a" deja de
  // descontar las solicitudes de "b".
  it('unblocking one key does not freeze the counter of another', async () => {
    await storage.increment('a', 60_000, 1);
    await storage.increment('a', 60_000, 1);
    jest.advanceTimersByTime(59_000);
    for (let i = 0; i < 3; i += 1) await storage.increment('b', 60_000, 3);
    jest.advanceTimersByTime(2_000);
    await storage.increment('a', 60_000, 1);
    jest.advanceTimersByTime(60_000);
    expect(await storage.increment('b', 60_000, 3)).toMatchObject({ isBlocked: false, totalHits: 1 });
  });

  it('forgets expired keys', async () => {
    for (let i = 0; i < 100; i += 1) await storage.increment(`k${i}`, 1_000, 5);
    expect(storage.size).toBe(100);
    jest.advanceTimersByTime(61_000);
    await storage.increment('nueva', 1_000, 5);
    expect(storage.size).toBe(1);
  });
});
