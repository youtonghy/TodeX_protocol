/**
 * A live transcript link: a conversation (the "side" conversation, usually
 * opened in the workbench beside the main one) reads another conversation
 * (the source) through a Markdown file the client keeps current. The client
 * renders the source with `conversationTranscriptMarkdown`, uploads it once
 * (`PUT /v2/uploads`) and replaces it in place (`replace=true`) whenever the
 * source moves on, so the path the side agent was given always holds the
 * latest transcript. Only the client can render it: the backend cannot read
 * encrypted history.
 */

import type { PromptContentRef } from './v2';

/** Byte budget of the live transcript; one upload chunk, so a refresh is a
 * single atomic replace. Older messages are dropped first. */
export const LIVE_TRANSCRIPT_MAX_BYTES = 1024 * 1024;

/** Where the live transcript of a link is stored on the backend. */
export type LiveTranscriptUpload = {
  backendId: string;
  uploadId: string;
  /** Absolute path on the backend's machine, named in the side prompt. */
  path: string;
  /** Stored file name; a replace must name the same file. */
  name: string;
};

export type LiveTranscriptLink = {
  /** Client id of the conversation whose transcript is kept current. */
  sourceConversationId: string;
  /** Its title when linked, for the composer chip. */
  sourceTitle: string;
  upload?: LiveTranscriptUpload;
  /** The source's `lastSequence` the stored file was rendered from. */
  syncedSequence?: number;
  /** The path the side conversation's agent was last told about; the file
   * is announced again only when the path changes (a new upload). */
  announcedPath?: string;
};

/** The upload's file name for a source titled `title`: kept short and
 * free of path separators (the backend sanitizes it as well). */
export function liveTranscriptFileName(title: string): string {
  const base = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim();
  return `${base || 'conversation'} (live).md`;
}

/** The line that tells the side agent what the file is. */
export function liveTranscriptNotice(path: string, title: string): string {
  return [
    `Live transcript of the conversation "${title}": ${path}`,
    'TodeX rewrites this file as that conversation continues. Read it when you need its content, and read it again for its latest state instead of relying on an earlier read.',
  ].join('\n');
}

/** Prompt items that announce the live transcript, or none when the side
 * agent was already told about this path (or nothing is uploaded yet). */
export function liveTranscriptPromptContent(link: LiveTranscriptLink | undefined): PromptContentRef[] {
  const upload = link?.upload;
  if (!link || !upload || link.announcedPath === upload.path) return [];
  return [
    { type: 'text', text: liveTranscriptNotice(upload.path, link.sourceTitle) },
    { type: 'file', path: upload.path, name: upload.name },
  ];
}

/** Whether the stored file is behind the source (or missing). */
export function liveTranscriptStale(link: LiveTranscriptLink, sourceLastSequence: number | undefined): boolean {
  if (!link.upload) return true;
  return (sourceLastSequence ?? 0) !== (link.syncedSequence ?? -1);
}

/** Parses persisted links, dropping malformed entries. */
export function parseLiveTranscriptLinks(raw: unknown): Record<string, LiveTranscriptLink> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const links: Record<string, LiveTranscriptLink> = {};
  for (const [sideId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (typeof item.sourceConversationId !== 'string' || !item.sourceConversationId || item.sourceConversationId === sideId) continue;
    const link: LiveTranscriptLink = {
      sourceConversationId: item.sourceConversationId,
      sourceTitle: typeof item.sourceTitle === 'string' ? item.sourceTitle : '',
    };
    const upload = item.upload as Record<string, unknown> | undefined;
    if (
      upload && typeof upload === 'object'
      && typeof upload.backendId === 'string' && typeof upload.uploadId === 'string'
      && typeof upload.path === 'string' && typeof upload.name === 'string'
    ) {
      link.upload = { backendId: upload.backendId, uploadId: upload.uploadId, path: upload.path, name: upload.name };
      if (typeof item.syncedSequence === 'number') link.syncedSequence = item.syncedSequence;
      if (typeof item.announcedPath === 'string') link.announcedPath = item.announcedPath;
    }
    links[sideId] = link;
  }
  return links;
}
