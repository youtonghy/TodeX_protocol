/**
 * Voice input: speech to text through the backend (`/v2/transcription/settings`
 * and `POST /v2/transcriptions`, backends whose `/v2/version` reports
 * `transcription`). The backend keeps the speech services' API keys and calls
 * them; a client only records a clip and sends it as 16-bit PCM WAV.
 */

export const TRANSCRIPTION_PROVIDERS = ['openai', 'gemini', 'deepseek'] as const;
export type TranscriptionProvider = (typeof TRANSCRIPTION_PROVIDERS)[number];

/** What the backend shows in place of a stored key; sent back, it keeps it. */
export const TRANSCRIPTION_MASKED_KEY = '__TODEX_MASKED__';

/** The model and address an empty field stands for. DeepSeek has no model choice. */
export const TRANSCRIPTION_DEFAULTS: Record<TranscriptionProvider, { baseUrl: string; model: string | null }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-transcribe' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.5-transcribe' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: null },
};

export type TranscriptionServiceSettings = { apiKey: string; baseUrl: string; model: string };

/** `PUT /v2/transcription/settings`. */
export type TranscriptionSettingsInput = {
  /** The service in use; `null` turns voice input off. */
  provider: TranscriptionProvider | null;
  /** Expected language code; empty detects it. */
  language: string;
} & Record<TranscriptionProvider, TranscriptionServiceSettings>;

/** `GET /v2/transcription/settings`; keys are masked. */
export type TranscriptionSettings = TranscriptionSettingsInput & {
  /** The picked service has an API key. */
  ready: boolean;
  /** Longest clip the picked service takes. */
  maxDurationMs: number;
};

export type Transcript = { text: string; provider: TranscriptionProvider; durationMs: number };

/** Sample rate of the clips: what speech models work at, and small to send. */
export const VOICE_SAMPLE_RATE = 16_000;

/** Mono samples (-1 to 1) at {@link VOICE_SAMPLE_RATE} as 16-bit PCM WAV, cut at `maxDurationMs`. */
export function encodeVoiceWav(samples: Float32Array, maxDurationMs: number): Uint8Array {
  const count = Math.min(samples.length, Math.floor((maxDurationMs * VOICE_SAMPLE_RATE) / 1000));
  const bytes = new Uint8Array(44 + count * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + count * 2, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, VOICE_SAMPLE_RATE, true);
  view.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, count * 2, true);
  for (let index = 0; index < count; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(44 + index * 2, Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff), true);
  }
  return bytes;
}
