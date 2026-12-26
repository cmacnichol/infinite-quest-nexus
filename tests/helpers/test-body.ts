/**
 * Vitest reports a test that reaches its time limit and starts the next one, but the code of the first keeps running.
 * Where tests share a database or a provider, that code then takes the jobs of the tests after it.
 *
 * Start each test body with `run`, give `signal` to its long steps, and await `stopped` in `afterEach` before the
 * cleanup.
 */
export function createTestBodyControl() {
  let signal: AbortSignal | undefined;
  let body = Promise.resolve();
  return {
    /** Aborts when the running test has reached its time limit. */
    get signal(): AbortSignal {
      if (!signal) throw new Error("No test body was started with run().");
      return signal;
    },
    run(context: Readonly<{ signal: AbortSignal }>, execute: () => Promise<void>): Promise<void> {
      signal = context.signal;
      body = execute();
      return body;
    },
    async stopped(): Promise<void> {
      await body.catch(() => undefined);
    }
  };
}
