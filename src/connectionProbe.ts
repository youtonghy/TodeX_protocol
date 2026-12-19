import { isIpcServerUrl, hasIpcScheme } from './ipcServerUrl';
import { normalizeServerUrl } from './todex';
import { jitteredBackoffMs } from './backoff';
import { ConnectionError, isAuthenticationFailure, parseBackendErrorBody, type ConnectionFailureCode } from './connectionError';
import type { SecureResponse, SecureTransport } from './secureTransport';
import { parseBackendDeployment, parsePathMappings, type BackendDeployment, type PathMapping } from './pathMapping';
import type { ProviderDescriptor } from './v2';

export type ServerVersionInfo = {
  name: string;
  version: string;
  dataDir?: string;
  workspaceRoot?: string;
  /** Parent of the folders the daemon creates for conversations started
   * without a workspace; trusted, so usable for discovery before the first. */
  scratchWorkspaceRoot?: string;
  /** `1` when the backend serves end-to-end encrypted history (§5.4). */
  historyEncryption?: number;
  /** `1` when the backend supports `history.keys.wrapsBatch`. */
  historyWrapsBatch?: number;
  /** `1` when the backend pushes global `conversation.list.updated` events. */
  listEvents?: number;
  /** Where the backend runs; `host` when an older backend omits it. */
  deployment: BackendDeployment;
  /** Host ↔ backend folder pairs (trusted part); empty when none. */
  pathMappings: PathMapping[];
  /** `1` when the backend can join device groups (mesh v1). */
  mesh?: number;
  /** `true` when, in a group, the backend can be a hub (mesh v1 "Hub"). */
  meshHub?: boolean;
  /** `1` when conversations carry a shared read position (`readSequence`,
   * `conversation.read`; readPositions.ts). */
  readSync?: number;
  /** `1` when the backend snapshots the workspace after each turn and can
   * roll it back (`conversation.rollback`). */
  checkpoints?: number;
  /** `1` when `PUT /v2/uploads?replace=true` replaces an upload in place. */
  uploadReplace?: number;
  /** `1` when this client runs on the backend's machine, whatever address it
   * uses, so `POST /v2/uploads/link` can name its files in place. */
  uploadLink?: number;
  /** `1` when the backend transcribes voice input (transcription.ts). */
  transcription?: number;
};

export type BackendProbeResult = {
  ok: boolean;
  origin: string;
  version: ServerVersionInfo | null;
  providers: ProviderDescriptor[];
  error: ConnectionError | null;
  code: ConnectionFailureCode | '';
};

const PROBE_TIMEOUT_MS = 4000;

export function inspectServerUrl(raw: string): { origin: string; error: ConnectionError | null } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { origin: normalizeServerUrl(trimmed), error: null };
  }
  if (/(^|[^\w])\/v1(\/|$)/i.test(trimmed) || /\/v1\/ws/i.test(trimmed)) {
    return {
      origin: normalizeServerUrl(trimmed),
      error: ConnectionError.protocolMismatch(trimmed),
    };
  }
  try {
    const origin = normalizeServerUrl(trimmed);
    if (isIpcServerUrl(origin)) return { origin, error: null };
    if (hasIpcScheme(origin)) return { origin, error: ConnectionError.invalidServerUrl('invalid IPC backend instance') };
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { origin, error: ConnectionError.invalidServerUrl(`unsupported scheme ${parsed.protocol}`) };
    }
    if (!parsed.hostname) {
      return { origin, error: ConnectionError.invalidServerUrl('missing hostname') };
    }
    return { origin, error: null };
  } catch (error) {
    return {
      origin: trimmed,
      error: ConnectionError.invalidServerUrl(error instanceof Error ? error.message : String(error)),
    };
  }
}

export function tokenMatchesOrigin(tokenOrigin: string, serverUrl: string): boolean {
  if (!tokenOrigin.trim()) {
    return true;
  }
  return normalizeServerUrl(tokenOrigin) === normalizeServerUrl(serverUrl);
}

/** Whether a stored credential (token or device secret) was issued for this
 * server origin. Empty stored origins are accepted for legacy imports. */
export function credentialMatchesOrigin(credentialOrigin: string, serverUrl: string): boolean {
  return tokenMatchesOrigin(credentialOrigin, serverUrl);
}

async function probeGet(transport: SecureTransport, path: string, timeoutMs: number): Promise<SecureResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await transport.fetch({
      method: 'GET',
      path,
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw ConnectionError.timeout(`Request timeout after ${timeoutMs}ms for ${path}`);
    }
    throw ConnectionError.unreachable(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timeoutId);
  }
}

function classifyHttp(status: number, endpoint: string, body?: Uint8Array): ConnectionError {
  const backendError = parseBackendErrorBody(body);
  if (isAuthenticationFailure(status, backendError?.code)) {
    return ConnectionError.authenticationFailed(status);
  }
  if (status === 403 || backendError?.code === 'UNAUTHORIZED') {
    // A permission refusal for a paired device: keep the server's message.
    return ConnectionError.apiRequestFailed(status, backendError?.code, backendError?.message);
  }
  let error: ConnectionError;
  if (status === 404 && endpoint.includes('/v2/')) {
    error = ConnectionError.protocolMismatch(`${endpoint} returned ${status}`);
  } else if (status >= 500) {
    error = ConnectionError.serverError(status);
  } else {
    error = ConnectionError.protocolError(status);
    // A generic refusal: the server's own words beat "check the network".
    const message = backendError?.message?.trim();
    if (message) error.userMessage = error.message = message;
  }
  // Every other failure keeps what the server said, without changing its code.
  error.httpStatus = status;
  error.backendCode = backendError?.code;
  error.technicalDetails = [error.technicalDetails, backendError?.code?.trim(), backendError?.message?.trim()]
    .filter(Boolean).join(' · ');
  return error;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Holds a request's outcome, so one the probe never reads cannot reject unhandled. */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  );
}

async function unsettle<T>(settled: Promise<Settled<T>>): Promise<T> {
  const outcome = await settled;
  if (outcome.ok) return outcome.value;
  throw outcome.error;
}

const isOk = (response: SecureResponse) => response.status >= 200 && response.status < 300;
const json = (response: SecureResponse) => JSON.parse(new TextDecoder().decode(response.body)) as unknown;

/**
 * Reads `/v2/version`, `/health` and `/v2/providers` through `transport`
 * (the profile's `SecureTransport`: signed, and tunnelled when a key is
 * pinned), so a probe never bypasses the transport rules.
 */
export async function probeBackendConnection(options: {
  serverUrl: string;
  transport: SecureTransport;
  timeoutMs?: number;
}): Promise<BackendProbeResult> {
  const inspected = inspectServerUrl(options.serverUrl);
  const origin = inspected.origin;
  const empty: BackendProbeResult = {
    ok: false,
    origin,
    version: null,
    providers: [],
    error: inspected.error,
    code: inspected.error?.code ?? '',
  };
  if (inspected.error) {
    return empty;
  }

  const { transport } = options;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;

  // The three reads are independent, so they go out together: each is a
  // round trip of its own (one `POST /v2/sealed`), which a relayed path pays
  // twice over. Results are still judged in order, so the first failing
  // endpoint is the one reported, as when they ran one after another.
  const versionRead = settle(probeGet(transport, '/v2/version', timeoutMs));
  const healthRead = settle(probeGet(transport, '/health', timeoutMs));
  const providersRead = settle(probeGet(transport, '/v2/providers', timeoutMs));
  try {
    const versionResponse = await unsettle(versionRead);
    if (!isOk(versionResponse)) {
      const error = classifyHttp(versionResponse.status, '/v2/version', versionResponse.body);
      return { ...empty, error, code: error.code };
    }
    const versionJson = json(versionResponse) as Record<string, unknown>;
    const version: ServerVersionInfo = {
      name: typeof versionJson.name === 'string' ? versionJson.name : '',
      version: typeof versionJson.version === 'string' ? versionJson.version : '',
      dataDir: typeof versionJson.data_dir === 'string' ? versionJson.data_dir : undefined,
      workspaceRoot: typeof versionJson.workspace_root === 'string' ? versionJson.workspace_root : undefined,
      scratchWorkspaceRoot:
        typeof versionJson.scratch_workspace_root === 'string' ? versionJson.scratch_workspace_root : undefined,
      historyEncryption: typeof versionJson.historyEncryption === 'number' ? versionJson.historyEncryption : undefined,
      ...(typeof versionJson.historyWrapsBatch === 'number' ? { historyWrapsBatch: versionJson.historyWrapsBatch } : {}),
      ...(typeof versionJson.listEvents === 'number' ? { listEvents: versionJson.listEvents } : {}),
      deployment: parseBackendDeployment(versionJson.deployment),
      pathMappings: parsePathMappings(versionJson.pathMappings),
      ...(typeof versionJson.mesh === 'number' ? { mesh: versionJson.mesh } : {}),
      ...(versionJson.meshHub === true ? { meshHub: true } : {}),
      ...(typeof versionJson.readSync === 'number' ? { readSync: versionJson.readSync } : {}),
      ...(typeof versionJson.checkpoints === 'number' ? { checkpoints: versionJson.checkpoints } : {}),
      ...(typeof versionJson.uploadReplace === 'number' ? { uploadReplace: versionJson.uploadReplace } : {}),
      ...(typeof versionJson.uploadLink === 'number' ? { uploadLink: versionJson.uploadLink } : {}),
      ...(typeof versionJson.transcription === 'number' ? { transcription: versionJson.transcription } : {}),
    };
    if (version.name && version.name !== 'todex-agentd') {
      const error = ConnectionError.protocolMismatch(`unexpected server name ${version.name}`);
      return { ...empty, version, error, code: error.code };
    }

    const healthResponse = await unsettle(healthRead);
    if (!isOk(healthResponse)) {
      const error = classifyHttp(healthResponse.status, '/health', healthResponse.body);
      return { ...empty, version, error, code: error.code };
    }

    const providersResponse = await unsettle(providersRead);
    if (!isOk(providersResponse)) {
      const error = classifyHttp(providersResponse.status, '/v2/providers', providersResponse.body);
      return { ...empty, version, error, code: error.code };
    }
    const providersJson = json(providersResponse) as { providers?: ProviderDescriptor[] };
    const providers = Array.isArray(providersJson.providers) ? providersJson.providers : [];

    return {
      ok: true,
      origin,
      version,
      providers,
      error: null,
      code: '',
    };
  } catch (error) {
    const connectionError = error instanceof ConnectionError
      ? error
      : ConnectionError.unreachable(error instanceof Error ? error.message : String(error));
    return { ...empty, error: connectionError, code: connectionError.code };
  }
}

/** Delay before reconnect attempt `attempt` (0-based): 2 s doubling up to
 * 30 s, with equal jitter so clients that dropped together (a daemon
 * restart, a network blip) do not reconnect in lockstep. */
export function nextReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  return jitteredBackoffMs(attempt, { baseMs: 2000, capMs: 30_000, random });
}
