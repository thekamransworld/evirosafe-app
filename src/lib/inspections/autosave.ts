// Saving while a record is conducted. A tap is handed to the database at once; typed text waits for a pause.
// `base` is what this screen loaded or last handed over. Writes are the difference from it, not from the live copy, so a
// quick change back is not lost and an answer recorded on another device is not deleted. No React: tested directly.
import type { AnswerRec, Finding } from './engine';

export interface Draft { answers: Record<string, AnswerRec>; findings: Finding[] }
export type Write = (next: Draft, base: Draft | null) => { ok: false; reason: string } | { ok: true; changed: boolean; synced: Promise<boolean> };
export type SaveState = 'idle' | 'typing' | 'sending' | 'saved' | 'failed';
export interface SaveView { draft: Draft; state: SaveState; problem: string }
export const TYPING_PAUSE_MS = 600;
export const REFUSED = 'The server refused a change. Close and reopen the record to see what is saved.';

export function createAutosave(initial: Draft, write: Write, onChange: (v: SaveView) => void, pause = TYPING_PAUSE_MS) {
  let draft = initial;
  let base: Draft | null = initial; // null = compare with the live copy (after a refusal the database has rolled back)
  let state: SaveState = 'idle';
  let problem = '';
  let waiting = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const view = (): SaveView => ({ draft, state, problem });
  const emit = () => onChange(view());
  const stop = () => { if (timer !== null) clearTimeout(timer); timer = null; };

  const send = () => {
    stop();
    const sent = draft;
    const r = write(sent, base);
    if (r.ok === false) { state = 'failed'; problem = r.reason; emit(); return; }
    base = sent;
    if (!r.changed) { state = waiting ? 'sending' : 'saved'; emit(); return; }
    waiting += 1;
    state = 'sending';
    emit();
    void r.synced.then(ok => {
      waiting -= 1;
      if (!ok) { base = null; state = 'failed'; problem = REFUSED; } else if (!waiting && state === 'sending') state = 'saved';
      emit();
    });
  };

  return {
    view,
    edit(change: (d: Draft) => Draft, typed = false) {
      draft = change(draft);
      problem = '';
      if (!typed) { send(); return; }
      stop();
      state = 'typing';
      timer = setTimeout(send, pause);
      emit();
    },
    /** Writes text still waiting for its pause. Call before leaving and before a step. */
    flush() { if (timer !== null) send(); },
  };
}
