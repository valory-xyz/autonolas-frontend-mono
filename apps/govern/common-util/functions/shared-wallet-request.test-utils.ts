/** A single lock manager shared by all simulated tabs on this origin. */
export const installSharedWalletTestBrowser = () => {
  window.localStorage.clear();
  const jobs = new Map<string, Promise<unknown>>();
  const request = <T>(
    name: string,
    options: LockOptions | ((lock: Lock | null) => T),
    cb?: (lock: Lock | null) => T,
  ) => {
    const callback = typeof options === 'function' ? options : cb!;
    const previous = jobs.get(name);
    if (previous && typeof options !== 'function' && options.ifAvailable) {
      return Promise.resolve(callback(null));
    }
    const job = Promise.resolve(previous)
      .catch(() => undefined)
      .then(() => callback({ name, mode: 'exclusive' }));
    jobs.set(name, job);
    return job.finally(() => {
      if (jobs.get(name) === job) jobs.delete(name);
    });
  };
  Object.defineProperty(window.navigator, 'locks', { configurable: true, value: { request } });
  let nextId = 0;
  Object.defineProperty(window.crypto, 'randomUUID', {
    configurable: true,
    value: () => String(++nextId),
  });
};
