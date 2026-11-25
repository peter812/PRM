// A small concurrency limiter: at most `max` of the functions passed to it run at once; the rest queue in order.

export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** Runs every function at once. The default where no limiter is given. */
export const unlimited: Limiter = (fn) => fn();

export function createLimiter(max: number): Limiter {
  const size = Math.max(1, Math.floor(max));
  let active = 0;
  const waiting: Array<() => void> = [];

  const release = () => {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  };

  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        let p: Promise<T>;
        try {
          p = fn();
        } catch (err) {
          p = Promise.reject(err);
        }
        p.then(resolve, reject).finally(release);
      };
      if (active < size) run();
      else waiting.push(run);
    });
}
