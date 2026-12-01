'use strict';

/**
 * Timer registry.
 *
 * Every periodic job lives here behind one uniform interface, because the
 * original's shutdown did not work:
 *
 *   * It pushed a mix of node-cron objects and hand-rolled `{ stop }` wrappers
 *     into one array, then called `job.destroy()` on all of them. The wrapper
 *     had no `destroy`, so it threw (caught and logged) and the 5-second
 *     movement interval was never actually cleared.
 *
 *   * CruiseService started its own three timers in its constructor, which were
 *     never registered anywhere and so could never be stopped at all.
 *
 * Jobs are also non-overlapping: a tick that runs long will not be re-entered,
 * which the original did not guard against.
 */

class Scheduler {
  constructor() {
    this.jobs = [];
    this.stopped = false;
  }

  /**
   * Register a job.
   * @param {string} name       label used in logs
   * @param {number} everyMs    interval
   * @param {Function} fn       async work
   * @param {object} [opts]     { runImmediately }
   */
  every(name, everyMs, fn, { runImmediately = false } = {}) {
    const job = { name, everyMs, fn, running: false, runs: 0, errors: 0, handle: null };

    const invoke = async () => {
      if (this.stopped || job.running) {
        // Skip rather than queue: overlapping runs of the same generator would
        // double-write.
        return;
      }
      job.running = true;
      try {
        await fn();
        job.runs += 1;
      } catch (err) {
        job.errors += 1;
        console.error(`Warning: Scheduled job "${name}" failed:`, err.message);
      } finally {
        job.running = false;
      }
    };

    job.handle = setInterval(invoke, everyMs);
    job.invoke = invoke;
    this.jobs.push(job);

    if (runImmediately) invoke();
    return job;
  }

  /** Stop every job. Uniform, so nothing is left running. */
  stop() {
    this.stopped = true;
    for (const job of this.jobs) {
      clearInterval(job.handle);
    }
    const names = this.jobs.map((j) => j.name);
    this.jobs = [];
    return names;
  }

  status() {
    return this.jobs.map(({ name, everyMs, runs, errors, running }) => ({
      name, everyMs, runs, errors, running,
    }));
  }
}

module.exports = { Scheduler };
