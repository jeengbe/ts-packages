import type { JWTSVID } from '../proto/workloadapi_pb.js';
import { SpiffeCache, SpiffeCacheImpl } from './cache.js';
import { NoSvidError } from './error.js';
import { SpiffeIdentityClient, SpiffeJwtClient, SvidFilter } from './interface.js';
import type { BaseSpiffeClientOptions, JwtSvid, ValidatedJwtSvid } from './types.js';
import assert from 'node:assert/strict';

const JWT_SVID_CACHE_MAX_ENTRIES = 1_000;
const JWT_SVID_CACHE_MAX_TTL_MS = 60_000;
const SPIFFE_ID_CACHE_MAX_ENTRIES = 1_000;
const SPIFFE_ID_CACHE_MAX_TTL_MS = 60_000;
const VALIDATED_JWT_CACHE_MAX_ENTRIES = 1_000;
const VALIDATED_JWT_CACHE_MAX_TTL_MS = 60_000;

/**
 * The abstract Base SPIFFE Client provides convenience APIs for interacting with the SPIFFE Workload API.
 * Concrete implementations should provide the extract functionality for fetching JWT-SVIDs and validating JWTs.
 */
export abstract class BaseSpiffeClient
  implements SpiffeJwtClient, SpiffeIdentityClient, AsyncDisposable
{
  protected readonly jwtSvidCache: SpiffeCache<JwtSvid>;
  protected readonly spiffeIdCache: SpiffeCache<string>;
  protected readonly validatedJwtCache: SpiffeCache<ValidatedJwtSvid>;

  protected constructor(options: BaseSpiffeClientOptions = {}) {
    ({
      jwtSvidCache: this.jwtSvidCache = new SpiffeCacheImpl<JwtSvid>({
        maxEntries: JWT_SVID_CACHE_MAX_ENTRIES,
        maxTtlMs: JWT_SVID_CACHE_MAX_TTL_MS,
      }),
      spiffeIdCache: this.spiffeIdCache = new SpiffeCacheImpl<string>({
        maxEntries: SPIFFE_ID_CACHE_MAX_ENTRIES,
        maxTtlMs: SPIFFE_ID_CACHE_MAX_TTL_MS,
      }),
      validatedJwtCache: this.validatedJwtCache = new SpiffeCacheImpl<ValidatedJwtSvid>({
        maxEntries: VALIDATED_JWT_CACHE_MAX_ENTRIES,
        maxTtlMs: VALIDATED_JWT_CACHE_MAX_TTL_MS,
      }),
    } = options);
  }

  async getJwt(
    audience: string | readonly string[],
    filter?: SvidFilter,
    signal?: AbortSignal,
  ): Promise<string> {
    const svid = await this.getJwtSvid(audience, filter, signal);

    if (!svid) {
      throw new NoSvidError(filter);
    }

    return svid.token;
  }

  async getJwtSvid(
    audience: string | readonly string[],
    filter?: SvidFilter,
    signal?: AbortSignal,
  ): Promise<JwtSvid | null> {
    const aud = typeof audience === 'string' ? [audience] : audience;

    return this.jwtSvidCache.getOrCompute(
      [...aud.toSorted(), filter?.hint ?? '', filter?.spiffeId ?? ''],
      async (cacheSignal) => {
        const svid = await this._getJwtSvid(aud, filter, cacheSignal);

        if (!svid) {
          return null;
        }

        const expiresAtMs = getExpiresAtMs(getJwtClaims(svid.svid));
        // https://github.com/spiffe/spiffe/blob/f97c46dfd0ff0d4e412cce5c73846a9ca32a99a2/standards/JWT-SVID.md#33-expiration-time Required
        assert.ok(expiresAtMs !== null, 'JWT-SVID does not contain an "exp" claim');

        const jwt: JwtSvid = {
          spiffeId: svid.spiffeId,
          token: svid.svid,
          hint: svid.hint || undefined, // Empty hint -> gRPC undefined
          expiresAtMs,
        };

        return [jwt, Math.floor((expiresAtMs - Date.now()) / 2)];
      },
      signal,
    );
  }

  async validateJwt(
    expectedAudience: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<ValidatedJwtSvid | null> {
    return this.validatedJwtCache.getOrCompute(
      [token, expectedAudience],
      async (cacheSignal) => {
        const validated = await this._validateJwt(expectedAudience, token, cacheSignal);

        if (!validated) {
          return null;
        }

        const expiresAtMs = getExpiresAtMs(validated.claims);
        // https://github.com/spiffe/spiffe/blob/f97c46dfd0ff0d4e412cce5c73846a9ca32a99a2/standards/JWT-SVID.md#33-expiration-time Required
        assert.ok(expiresAtMs !== null, 'JWT-SVID does not contain an "exp" claim');

        return [validated, expiresAtMs - Date.now()];
      },
      signal,
    );
  }

  async getSpiffeId(filter?: SvidFilter, signal?: AbortSignal): Promise<string> {
    const spiffeId = await this.spiffeIdCache.getOrCompute(
      [filter?.hint ?? '', filter?.spiffeId ?? ''],
      async (cacheSignal) => {
        const svid = await this._getJwtSvid(['dummy'], filter, cacheSignal);

        if (!svid) {
          return null;
        }

        const expiresAtMs = getExpiresAtMs(getJwtClaims(svid.svid));
        // https://github.com/spiffe/spiffe/blob/f97c46dfd0ff0d4e412cce5c73846a9ca32a99a2/standards/JWT-SVID.md#33-expiration-time Required
        assert.ok(expiresAtMs !== null, 'JWT-SVID does not contain an "exp" claim');

        return [svid.spiffeId, Math.floor((expiresAtMs - Date.now()) / 2)];
      },
      signal,
    );

    if (!spiffeId) {
      throw new NoSvidError(filter);
    }

    return spiffeId;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async close(): Promise<void> {
    this.jwtSvidCache.close();
    this.spiffeIdCache.close();
    this.validatedJwtCache.close();
  }

  protected abstract _getJwtSvid(
    aud: readonly string[],
    filter: SvidFilter | undefined,
    signal: AbortSignal,
  ): Promise<JWTSVID | undefined>;

  protected abstract _validateJwt(
    expectedAudience: string,
    token: string,
    signal: AbortSignal,
  ): Promise<ValidatedJwtSvid | null>;
}

function getJwtClaims(token: string): Partial<Record<string, unknown>> {
  // oxlint-disable-next-line typescript/no-non-null-assertion typescript/consistent-type-assertions -- Expect a valid JWT from the Workload API
  return JSON.parse(Buffer.from(token.split('.').at(1)!, 'base64url').toString('utf-8')) as Partial<
    Record<string, unknown>
  >;
}

function getExpiresAtMs(claims: Partial<Record<string, unknown>>): number | null {
  const exp = claims['exp'];

  if (typeof exp !== 'number') {
    return null;
  }

  return exp * 1000;
}
