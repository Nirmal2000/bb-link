/** Runs tasks one after another; a failed task does not stop the next. */
export function createSerial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const result = tail.then(task, task);
    tail = result.catch(() => {});
    return result;
  };
}

/**
 * Runs `task` soon after `poke()`, never twice at once, and once more when
 * poked while running. At most one run starts per `gapMs`.
 */
export function createPoked(args: { gapMs: number; task: () => Promise<void>; onError: (error: unknown) => void }) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let stopped = false;
  let last = 0;
  function poke(): void {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(() => void run(), Math.max(0, last + args.gapMs - Date.now()));
  }
  async function run(): Promise<void> {
    timer = null;
    running = true;
    again = false;
    last = Date.now();
    try {
      await args.task();
    } catch (error) {
      if (!stopped) args.onError(error);
    }
    running = false;
    if (again) poke();
  }
  return {
    poke,
    stop(): void {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
