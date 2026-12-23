export async function withBackoff<T>(
  fn: () => Promise<T>,
  options: {
    delaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (err: unknown, attempt: number, delayMs: number) => Promise<void> | void;
    isTransient: (err: unknown) => boolean;
  }
): Promise<T> {
  const delays = options.delaysMs ?? [30000, 60000, 120000, 240000];
  const sleep = options.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!options.isTransient(err) || attempt >= delays.length) {
        throw err;
      }
      const delay = delays[attempt] ?? 240000;
      attempt++;
      if (options.onRetry) {
        await options.onRetry(err, attempt, delay);
      }
      await sleep(delay);
    }
  }
}
