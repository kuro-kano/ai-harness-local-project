import { existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import type { Logger } from 'pino';

/**
 * Calls `onChange` once things are quiet after a change anywhere under `dir`. When watching
 * fails, or the folder itself goes away, it starts again and reports a change, because edits
 * may have been missed.
 */
export class FolderWatcher {
  readonly #dir: string;
  readonly #onChange: () => void;
  readonly #log: Logger;
  readonly #debounceMs: number;
  readonly #retryMs: number;
  #watcher: FSWatcher | null = null;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(dir: string, onChange: () => void, options: { log: Logger; debounceMs?: number; retryMs?: number }) {
    this.#dir = dir;
    this.#onChange = onChange;
    this.#log = options.log;
    this.#debounceMs = options.debounceMs ?? 200;
    this.#retryMs = options.retryMs ?? 2000;
    this.#start();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#watcher?.close();
  }

  #start(): boolean {
    try {
      const watcher = watch(this.#dir, { recursive: true }, () => this.#changed());
      watcher.on('error', (error) => {
        if (this.#watcher === watcher) this.#restart(error);
      });
      this.#watcher = watcher;
      return true;
    } catch (error) {
      this.#restart(error);
      return false;
    }
  }

  #changed(): void {
    if (this.#closed || !this.#watcher) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#onChange();
      // fs.watch says nothing more once its folder is gone, even if the folder comes back.
      if (!existsSync(this.#dir)) this.#restart(new Error('the folder is gone'));
    }, this.#debounceMs);
  }

  #restart(error: unknown): void {
    if (this.#closed) return;
    this.#log.warn({ err: error, dir: this.#dir }, 'watching the folder failed, trying again');
    this.#watcher?.close();
    this.#watcher = null;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (this.#start()) this.#onChange();
    }, this.#retryMs);
  }
}
