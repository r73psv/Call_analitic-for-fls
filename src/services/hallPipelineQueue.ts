/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type HallPipelineChannel = 's3_inbox' | 'manual_batch' | 'confirm' | 'system';

export interface HallPipelineQueueItem {
  callId: string;
  channel: HallPipelineChannel;
  enqueuedAt: string;
}

export function getHallConcurrency(): number {
  const raw =
    typeof process !== 'undefined' && process.env
      ? parseInt(process.env.HALL_CONCURRENCY || '', 10)
      : NaN;
  return Number.isFinite(raw) && raw >= 1 ? raw : 1;
}

export interface HallPipelineQueueStatus {
  running: boolean;
  concurrency: number;
  activeCallId: string | null;
  pendingCallIds: string[];
  pendingCount: number;
  processedCount: number;
  failedCount: number;
  peakConcurrent: number;
  lastError: string | null;
}

export interface HallSequentialPipelineQueue {
  enqueue: (
    callId: string,
    opts?: { channel?: HallPipelineChannel }
  ) => { queued: boolean; position: number; status: HallPipelineQueueStatus };
  waitForIdle: () => Promise<void>;
  getStatus: () => HallPipelineQueueStatus;
}

export interface CreateHallPipelineQueueOptions {
  onStart?: (item: HallPipelineQueueItem) => void | Promise<void>;
  onSuccess?: (item: HallPipelineQueueItem) => void | Promise<void>;
  onError?: (item: HallPipelineQueueItem, error: unknown) => void | Promise<void>;
}

/**
 * Строгая последовательная FIFO-очередь обработки зальных записей (HALL_CONCURRENCY=1 по умолчанию).
 * Исключает параллельный всплеск запросов к ffmpeg, STT-провайдерам (SpeechKit / T-Bank / GigaASR) и GigaChat
 * при одновременной загрузке пакета (/api/hall/audio/batch) или разборе накопившихся файлов в S3 hall-inbox/.
 */
export function createHallSequentialPipelineQueue(
  worker: (callId: string, item: HallPipelineQueueItem) => Promise<void> | void,
  options?: CreateHallPipelineQueueOptions
): HallSequentialPipelineQueue {
  const pending: HallPipelineQueueItem[] = [];
  const idleWaiters: Array<() => void> = [];

  let running = false;
  let activeCallId: string | null = null;
  let activeCount = 0;
  let peakConcurrent = 0;
  let processedCount = 0;
  let failedCount = 0;
  let lastError: string | null = null;

  const getStatus = (): HallPipelineQueueStatus => ({
    running,
    concurrency: getHallConcurrency(),
    activeCallId,
    pendingCallIds: pending.map((item) => item.callId),
    pendingCount: pending.length,
    processedCount,
    failedCount,
    peakConcurrent,
    lastError,
  });

  const resolveIdle = () => {
    if (running || pending.length > 0 || activeCallId !== null) return;
    while (idleWaiters.length > 0) {
      const resolve = idleWaiters.shift();
      resolve?.();
    }
  };

  const drain = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      // Уступаем текущий синхронный цикл (batch/poll), чтобы все элементы успели встать в очередь до старта
      await Promise.resolve();

      while (pending.length > 0) {
        const next = pending.shift()!;
        activeCallId = next.callId;
        activeCount += 1;
        if (activeCount > peakConcurrent) {
          peakConcurrent = activeCount;
        }

        try {
          await options?.onStart?.(next);
          await worker(next.callId, next);
          processedCount += 1;
          await options?.onSuccess?.(next);
        } catch (err: any) {
          failedCount += 1;
          lastError = err?.message || String(err);
          await options?.onError?.(next, err);
        } finally {
          activeCount = Math.max(0, activeCount - 1);
          activeCallId = null;
        }
      }
    } finally {
      running = false;
      if (pending.length > 0) {
        void drain();
      } else {
        resolveIdle();
      }
    }
  };

  const enqueue: HallSequentialPipelineQueue['enqueue'] = (callId, opts) => {
    const cleanId = String(callId || '').trim();
    if (!cleanId) {
      return { queued: false, position: 0, status: getStatus() };
    }

    if (activeCallId === cleanId) {
      return { queued: false, position: 0, status: getStatus() };
    }

    const existingIdx = pending.findIndex((p) => p.callId === cleanId);
    if (existingIdx !== -1) {
      return { queued: false, position: existingIdx + 1, status: getStatus() };
    }

    pending.push({
      callId: cleanId,
      channel: opts?.channel || 'system',
      enqueuedAt: new Date().toISOString(),
    });
    const position = pending.length;
    void drain();

    return { queued: true, position, status: getStatus() };
  };

  const waitForIdle = async (): Promise<void> => {
    if (!running && pending.length === 0 && activeCallId === null) {
      return;
    }
    await new Promise<void>((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  return {
    enqueue,
    waitForIdle,
    getStatus,
  };
}
