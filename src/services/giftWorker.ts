import { runGiftWorkerCycle } from './giftService';

/**
 * Background gift lifecycle: expiry refunds, interrupted funding, in-flight
 * claim settlement. Kept out of paymentWorkers so the TON hold never reverts
 * this wiring.
 */
export function startGiftWorker() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runGiftWorkerCycle();
    } catch (error) {
      console.error('Gift worker cycle failed', error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  }, 15_000);
  return timer;
}
