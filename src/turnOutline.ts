import { classifyV2ConversationEvent, isChatReminderEntry } from './mobileParity';
import type { ConversationEvent, ConversationTurnsPage } from './v2';

// Turn outline: where every user prompt of a conversation sits in its
// journal, so the chat's turn navigator can list and jump to turns whose
// history is not loaded (`GET /v2/conversations/{id}/turns`).

export type TurnOutline = {
  /** Every user prompt the backend listed, ascending. */
  sequences: readonly number[];
  /** Label per prompt sequence, once its event was read: the prompt text,
   * or `null` for a prompt the chat does not show (reminders). */
  previews: Readonly<Record<number, string | null>>;
};

export const EMPTY_TURN_OUTLINE: TurnOutline = { sequences: [], previews: {} };

/** A turn as the navigator lists it: `id` is the row's `data-message-id`
 * once the row is loaded; unloaded turns only have their `sequence`. */
export type OutlineTurn = { sequence?: number; id?: string; preview: string };

/** The label of a decrypted user prompt event; `undefined` for any other
 * event. */
export function turnOutlinePreview(event: ConversationEvent): string | null | undefined {
  const entry = classifyV2ConversationEvent(event, '');
  if (!entry || entry.kind !== 'outgoing') return undefined;
  return isChatReminderEntry(entry) ? null : entry.subtitle.trim();
}

/** Folds a decrypted turns page in: the backend's sequence list replaces
 * the old one; labels add up. */
export function mergeTurnOutline(outline: TurnOutline | undefined, page: Pick<ConversationTurnsPage, 'sequences' | 'events'>): TurnOutline {
  const sequences = page.sequences.filter((sequence) => Number.isInteger(sequence) && sequence > 0);
  const listed = new Set(sequences);
  const previews: Record<number, string | null> = {};
  for (const [key, value] of Object.entries(outline?.previews ?? {})) {
    if (listed.has(Number(key))) previews[Number(key)] = value;
  }
  for (const event of page.events) {
    const preview = listed.has(event.sequence) ? turnOutlinePreview(event) : undefined;
    if (preview !== undefined) previews[event.sequence] = preview;
  }
  return { sequences, previews };
}

/** The newest listed prompt below `below` still without a label (the next
 * page's `beforeSequence`), or 0 when every such prompt has one. */
export function newestUnlabeledTurn(outline: TurnOutline, below = Number.MAX_SAFE_INTEGER): number {
  for (let index = outline.sequences.length - 1; index >= 0; index--) {
    const sequence = outline.sequences[index];
    if (sequence < below && !(sequence in outline.previews)) return sequence;
  }
  return 0;
}

/** The newest prompt with a label: a refresh asks only for prompts after it. */
export function newestLabeledTurn(outline: TurnOutline | undefined): number {
  if (!outline) return 0;
  for (let index = outline.sequences.length - 1; index >= 0; index--) {
    if (outline.sequences[index] in outline.previews) return outline.sequences[index];
  }
  return 0;
}

/** The navigator's turns: the loaded user rows plus the outline's prompts
 * that are not loaded, in journal order. Loaded rows win (their text is
 * current); rows not in the journal yet (a prompt being sent) come last. */
export function outlineTurns(outline: TurnOutline | undefined, loaded: readonly { id: string; sequence?: number; preview: string }[]): OutlineTurn[] {
  const bySequence = new Map<number, OutlineTurn>();
  const pending: OutlineTurn[] = [];
  for (const sequence of outline?.sequences ?? []) {
    const preview = outline!.previews[sequence];
    if (preview !== null) bySequence.set(sequence, { sequence, preview: preview ?? '' });
  }
  for (const row of loaded) {
    if (row.sequence && row.sequence > 0) bySequence.set(row.sequence, { sequence: row.sequence, id: row.id, preview: row.preview });
    else pending.push({ id: row.id, preview: row.preview });
  }
  return [...[...bySequence.values()].sort((a, b) => a.sequence! - b.sequence!), ...pending];
}
