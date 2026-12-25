import type {
  JWTSVID,
  JWTSVIDResponse,
  ValidateJWTSVIDResponse,
  X509SVID,
} from '../proto/workloadapi_pb.js';
import { SpiffeWorkloadAPI } from '../proto/workloadapi_pb.js';
import { BaseSpiffeClient } from './base.js';
import { SvidFilter } from './interface.js';
import { retry } from './retry.js';
import type { SpiffeClientOptions, SpiffeClientRetryOptions, ValidatedJwtSvid } from './types.js';
import type { Client, Transport } from '@connectrpc/connect';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport, Http2SessionManager } from '@connectrpc/connect-node';
import { connect as netConnect } from 'node:net';

/**
 * The SPIFFE Client provides convenience APIs for interacting with the SPIFFE Workload API.
 */
export class SpiffeClient extends BaseSpiffeClient implements AsyncDisposable {
  private readonly retryOptions: SpiffeClientRetryOptions | undefined;

  /**
   * Only set when this client created its own connection (i.e. was not given a transport), so
   * that `close()` never tears down a caller-owned transport.
   */
  private readonly sessionManager: Http2SessionManager | undefined;

  /**
   * The underlying gRPC client for the SPIFFE Workload API.
   */
  readonly api: Client<typeof SpiffeWorkloadAPI>;

  constructor(options: SpiffeClientOptions = {}) {
    super(options);

    if (typeof options.connection === 'object') {
      this.sessionManager = undefined;
      this.api = createClient(SpiffeWorkloadAPI, options.connection);
    } else {
      this.sessionManager = createSessionManagerFromSocket(resolveSocket(options.connection));
      this.api = createClient(SpiffeWorkloadAPI, createWorkloadGrpcTransport(this.sessionManager));
    }

    ({ retry: this.retryOptions } = options);
  }

  protected override async _getJwtSvid(
    aud: readonly string[],
    filter: SvidFilter | undefined,
    signal: AbortSignal,
  ): Promise<JWTSVID | undefined> {
    let res: JWTSVIDResponse;
    try {
      res = await retry(
        (retrySignal) =>
          this.api.fetchJWTSVID(
            {
              audience: [...aud],
              spiffeId: filter?.spiffeId ?? '',
            },
            retrySignal ? { signal: retrySignal } : undefined,
          ),
        this.retryOptions,
        (err) => err instanceof ConnectError && isRetriableFetchSvidError(err),
        signal,
      );
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
        // PERMISSION_DENIED means no SVID
        return undefined;
      }

      throw err;
    }

    return getFirstSvid(res.svids, filter);
  }

  protected override async _validateJwt(
    expectedAudience: string,
    token: string,
    signal: AbortSignal,
  ): Promise<ValidatedJwtSvid | null> {
    let res: ValidateJWTSVIDResponse;
    try {
      res = await retry(
        (retrySignal) =>
          this.api.validateJWTSVID(
            {
              audience: expectedAudience,
              svid: token,
            },
            retrySignal ? { signal: retrySignal } : undefined,
          ),
        this.retryOptions,
        (err) => err instanceof ConnectError && isRetriableValidateJwtError(err),
        signal,
      );
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.InvalidArgument) {
        // INVALID_ARGUMENT means the token is invalid or expired
        return null;
      }

      throw err;
    }

    return {
      spiffeId: res.spiffeId,
      // oxlint-disable-next-line typescript/no-non-null-assertion typescript/consistent-type-assertions -- The proto describes this field as required
      claims: res.claims! as Partial<Record<string, unknown>>,
    };
  }

  override async close(): Promise<void> {
    await super.close();

    this.sessionManager?.abort();
  }
}

function resolveSocket(socket?: string): string {
  return (
    socket ?? process.env['SPIFFE_ENDPOINT_SOCKET'] ?? 'unix:///tmp/spire-agent/public/api.sock'
  );
}

function createWorkloadGrpcTransport(sessionManager: Http2SessionManager): Transport {
  return createGrpcTransport({
    baseUrl: 'http://localhost:0',
    sessionManager,
    interceptors: [
      (next) => (req) => {
        req.header.set('workload.spiffe.io', 'true');
        return next(req);
      },
    ],
  });
}

function createSessionManagerFromSocket(socket: string): Http2SessionManager {
  if (socket.startsWith('unix://')) {
    const path = socket.slice('unix://'.length);

    // https://github.com/connectrpc/connect-es/issues/756#issuecomment-1700864148
    return new Http2SessionManager('http://localhost:0', undefined, {
      createConnection: () => netConnect(path),
    });
  }

  if (socket.startsWith('tcp://')) {
    return new Http2SessionManager(`http://${socket.slice('tcp://'.length)}`);
  }

  throw new Error(`Unsupported socket format: ${socket}. Only unix:// and tcp:// are supported.`);
}

function getFirstSvid<T extends JWTSVID | X509SVID>(
  svids: readonly T[],
  filter?: SvidFilter,
): T | undefined {
  // The Workload API can filter by SPIFFE ID already.
  return svids.find((s) => !filter?.hint || s.hint === filter.hint);
}

function isRetriableFetchSvidError(error: ConnectError): boolean {
  // PermissionDenied: workload not yet registered in SPIRE (transient at pod startup)
  return isSocketNotReadyYetError(error) || error.code === Code.PermissionDenied;
}

function isRetriableValidateJwtError(error: ConnectError): boolean {
  return isSocketNotReadyYetError(error);
}

function isSocketNotReadyYetError(error: ConnectError): boolean {
  // Unavailable: SPIRE Agent socket not ready yet
  // ENOENT: (either misconfiguration, which is unfortunate that we still retry, or in most cases):
  // the socket file does not exist yet because the Node process started before the SPIRE Agent did
  // (e.g. new Kubernetes Node spins up and the workload Pod is ready before SPIRE)
  return (
    error.code === Code.Unavailable ||
    // oxlint-disable-next-line typescript/consistent-type-assertions -- ErrnoException has only optional properties
    (error.cause instanceof Error && (error.cause as NodeJS.ErrnoException).code === 'ENOENT')
  );
}
