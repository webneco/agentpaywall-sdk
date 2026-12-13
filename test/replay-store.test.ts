import { describe, expect, it } from 'vitest';
import { createInMemoryReplayStore } from '../src/replay-store';

describe('createInMemoryReplayStore', () => {
  it('reports a signature as unseen once, then seen', async () => {
    const store = createInMemoryReplayStore();

    expect(await store.seen('sig-a')).toBe(false);
    expect(await store.seen('sig-a')).toBe(true);
    expect(await store.seen('sig-b')).toBe(false);
  });

  it('evicts the oldest signature when full', async () => {
    const store = createInMemoryReplayStore({ maxEntries: 2 });

    await store.seen('sig-1');
    await store.seen('sig-2');
    await store.seen('sig-3'); // evicts sig-1

    expect(await store.seen('sig-3')).toBe(true);
    expect(await store.seen('sig-1')).toBe(false);
  });

  it('treats concurrent first sightings atomically', async () => {
    const store = createInMemoryReplayStore();

    const results = await Promise.all([
      store.seen('sig-race'),
      store.seen('sig-race'),
      store.seen('sig-race'),
    ]);

    expect(results.filter((seen) => !seen)).toHaveLength(1);
  });
});
