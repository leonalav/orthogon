export interface WordPacerOptions {
  intervalMs?: number;
  onUpdate: (displayedText: string) => void;
  signal?: AbortSignal;
}

export interface WordPacer {
  pushTarget: (fullTargetText: string) => void;
  drain: () => Promise<void>;
  flushNow: () => void;
  dispose: () => void;
}

const DEFAULT_INTERVAL_MS = 28;
const ADAPTIVE_THRESHOLD_WORDS = 18;

/**
 * Split text into lossless word+trailing-whitespace chunks so joining all chunks
 * reconstructs the original string verbatim (preserving newlines, spacing, and markdown).
 */
export function splitIntoWordChunks(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/\S+\s*|\s+/g);
  return matches ? Array.from(matches) : [text];
}

/**
 * Smoothly pace streamed text into UI callbacks word-by-word while scaling up
 * adaptively under heavy backlogs so long replies never lag behind.
 */
export function createWordPacer(options: WordPacerOptions): WordPacer {
  const intervalMs = Math.max(8, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  const { onUpdate, signal } = options;

  let targetText = '';
  let displayedLen = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let drainResolvers: Array<() => void> = [];

  const resolveDrainWaiters = () => {
    if (drainResolvers.length === 0) return;
    const waiters = drainResolvers;
    drainResolvers = [];
    for (const resolve of waiters) resolve();
  };

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const onAbort = () => {
    stopTimer();
    resolveDrainWaiters();
  };

  if (signal) {
    if (signal.aborted) {
      disposed = true;
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const tick = () => {
    if (disposed || signal?.aborted) {
      stopTimer();
      resolveDrainWaiters();
      return;
    }

    if (displayedLen >= targetText.length) {
      stopTimer();
      resolveDrainWaiters();
      return;
    }

    const remaining = targetText.slice(displayedLen);
    const chunks = splitIntoWordChunks(remaining);
    if (chunks.length === 0) {
      displayedLen = targetText.length;
      stopTimer();
      resolveDrainWaiters();
      return;
    }

    const releaseCount =
      chunks.length > ADAPTIVE_THRESHOLD_WORDS
        ? Math.max(1, Math.ceil(chunks.length / ADAPTIVE_THRESHOLD_WORDS))
        : 1;

    let advanceChars = 0;
    for (let i = 0; i < releaseCount && i < chunks.length; i++) {
      advanceChars += chunks[i].length;
    }

    displayedLen = Math.min(targetText.length, displayedLen + advanceChars);
    onUpdate(targetText.slice(0, displayedLen));

    if (displayedLen >= targetText.length) {
      stopTimer();
      resolveDrainWaiters();
    }
  };

  const ensureRunning = () => {
    if (disposed || signal?.aborted || timer !== null) return;
    timer = setInterval(tick, intervalMs);
  };

  const pushTarget = (fullTargetText: string) => {
    if (disposed || signal?.aborted) return;
    if (
      fullTargetText.length < displayedLen ||
      !fullTargetText.startsWith(targetText.slice(0, Math.min(displayedLen, targetText.length)))
    ) {
      displayedLen = 0;
    }
    targetText = fullTargetText;
    if (displayedLen < targetText.length) {
      ensureRunning();
    } else {
      resolveDrainWaiters();
    }
  };

  const drain = (): Promise<void> => {
    if (disposed || signal?.aborted || displayedLen >= targetText.length) {
      stopTimer();
      return Promise.resolve();
    }
    ensureRunning();
    return new Promise<void>((resolve) => {
      drainResolvers.push(resolve);
    });
  };

  const flushNow = () => {
    stopTimer();
    if (!disposed && displayedLen < targetText.length) {
      displayedLen = targetText.length;
      onUpdate(targetText);
    }
    resolveDrainWaiters();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    resolveDrainWaiters();
  };

  return {
    pushTarget,
    drain,
    flushNow,
    dispose,
  };
}
