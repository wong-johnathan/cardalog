import 'server-only';
import type { AuthMail } from './service';

export type MailDelivery = (mail: AuthMail, signal?: AbortSignal) => Promise<void>;

// Volatile single-instance PoC supervision, NOT an outbox. No queue/retries.
// Keep a slot until the actual transport settles, even after abort: a broken
// adapter that ignores cancellation must never create unlimited detached work.
export class ResetMailSupervisor {
  readonly #deliver: MailDelivery;
  readonly #active = new Map<AbortController, Promise<void>>();
  #closed = false;

  constructor(deliver: MailDelivery) { this.#deliver = deliver; }

  submit(mail: AuthMail): boolean {
    if (this.#closed || this.#active.size >= 4) {
      console.warn('AUTH_RESET_MAIL_UNAVAILABLE: volatile delivery dropped; database outcome retained');
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const task = Promise.resolve().then(() => this.#deliver(mail, controller.signal))
      .catch(() => { console.warn('AUTH_MAIL_DELIVERY_FAILED: database outcome retained; check local mail service'); })
      .finally(() => { clearTimeout(timer); this.#active.delete(controller); });
    this.#active.set(controller, task);
    return true;
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    for (const controller of this.#active.keys()) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(this.#active.values()),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
