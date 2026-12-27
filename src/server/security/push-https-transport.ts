/**
 * CoreERP Phase 2C — Hardened Shared Outbound HTTPS Transport for Web Push
 *
 * Resolves Phase 2B Audit Findings F-2 (DNS rebinding / TOCTOU) and F-3 (HTTP 3xx redirects):
 *
 * 1. Socket-Level Validated DNS IP Pinning:
 *    Passes a custom `lookup` hook directly into Node.js `https.request` / dedicated
 *    `https.Agent` (`keepAlive: false`). When Node dials the TCP socket, our hook resolves
 *    ALL A and AAAA records with `{ all: true, verbatim: true }` under a bounded timeout,
 *    validates EVERY returned IPv4/IPv6 address with `isPrivateOrReservedIpAddress()`,
 *    fails closed if ANY address is non-public/malformed/empty, and returns ONLY the
 *    validated public IP directly to the socket connect layer.
 * 2. Preserves Original Hostname for TLS SNI & Certificate Verification:
 *    Sets TLS `servername: parsed.hostname`, `rejectUnauthorized: true`, `minVersion: 'TLSv1.2'`,
 *    and HTTP `Host: parsed.hostname` while dialing the pinned validated IP.
 * 3. Unconditional HTTP 3xx Redirect Rejection:
 *    Uses native `node:https` (never auto-follows redirects) AND explicitly destroys any
 *    3xx response without following `Location` headers, failing with `PUSH_REDIRECT_BLOCKED`.
 * 4. HTTPS-Only & Zero Proxy Bypass:
 *    Re-validates endpoint URL via `validatePushEndpointUrl()`, ignores `HTTP_PROXY`/`HTTPS_PROXY`,
 *    and disallows arbitrary proxy configuration.
 * 5. Bounded Timeouts, Bounded Response Size (16 KB), and Bounded Concurrency:
 *    Prevents slowloris, oversized responses, and outbound connection storms.
 *
 * Works identically on Windows Server and Linux VPS using only Node.js built-ins.
 */

import { promises as dnsPromises, type LookupAddress } from 'node:dns';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import net from 'node:net';
import {
  PUSH_DNS_LOOKUP_TIMEOUT_MS,
  type PushDnsLookupAddress,
  type PushDnsLookupFn,
  isPrivateOrReservedIpAddress,
  validatePushEndpointUrl,
} from './push-endpoint-validator.js';

export const DEFAULT_PUSH_DELIVERY_TIMEOUT_MS = 5000;
export const MIN_PUSH_DELIVERY_TIMEOUT_MS = 1000;
export const MAX_PUSH_DELIVERY_TIMEOUT_MS = 15000;
export const MAX_PUSH_RESPONSE_BODY_BYTES = 16 * 1024; // 16 KB
export const DEFAULT_PUSH_MAX_CONCURRENCY = 8;

export class PushTransportError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly securityViolation: boolean;
  public readonly statusCode?: number;

  constructor(params: {
    code: string;
    message: string;
    retryable: boolean;
    securityViolation?: boolean;
    statusCode?: number;
  }) {
    super(params.message);
    this.name = 'PushTransportError';
    this.code = params.code;
    this.retryable = params.retryable;
    this.securityViolation = Boolean(params.securityViolation);
    this.statusCode = params.statusCode;
  }
}

export interface PushHttpsPostRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
  timeoutMs?: number;
  dnsTimeoutMs?: number;
}

export interface PushHttpsPostResponse {
  statusCode: number;
  retryAfterSeconds: number | null;
  bodyText: string;
  pinnedAddresses: string[];
}

export interface PushHttpsTransportOptions {
  maxConcurrency?: number;
  defaultTimeoutMs?: number;
  dnsTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Injectable DNS resolver for deterministic mocked unit tests */
  dnsLookupFn?: PushDnsLookupFn;
  /** Injectable https.request implementation for unit tests verifying lookup/SNI/redirect behavior */
  requestFn?: typeof https.request;
  /**
   * Optional override strictly for local loopback TLS unit tests when asserting real
   * certificate hostname verification against a self-signed test CA. Never used in production.
   */
  tlsCa?: string | Buffer | Array<string | Buffer>;
  /**
   * Optional override strictly for local TLS unit tests to connect to an ephemeral local port
   * AFTER validated IP pinning runs. Never exposed in production config.
   */
  testPortOverride?: number;
  /**
   * Optional flag strictly for local TLS unit tests where the validated test server binds loopback
   * after lookup hook verification. Always false in production.
   */
  allowTestLoopbackAfterValidation?: boolean;
}

/**
 * Resolves `PUSH_DELIVERY_TIMEOUT_MS` safely (default 5000ms, clamped 1000..15000ms).
 */
export function resolvePushDeliveryTimeoutMs(override?: number): number {
  if (
    typeof override === 'number' &&
    Number.isFinite(override) &&
    override >= MIN_PUSH_DELIVERY_TIMEOUT_MS &&
    override <= MAX_PUSH_DELIVERY_TIMEOUT_MS
  ) {
    return Math.trunc(override);
  }
  const rawEnv = process.env.PUSH_DELIVERY_TIMEOUT_MS?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_PUSH_DELIVERY_TIMEOUT_MS &&
      parsed <= MAX_PUSH_DELIVERY_TIMEOUT_MS
    ) {
      return parsed;
    }
  }
  return DEFAULT_PUSH_DELIVERY_TIMEOUT_MS;
}

/**
 * Creates a fail-closed Node.js socket `lookup` function that resolves ALL A and AAAA
 * addresses at TCP dial time, validates EVERY address against `isPrivateOrReservedIpAddress()`,
 * and hands ONLY validated public IP(s) directly to Node's socket connect step.
 *
 * This completely eliminates DNS rebinding and check-to-connection TOCTOU because no
 * separate system DNS lookup is performed after validation.
 */
export function createPinnedSocketLookup(params: {
  expectedHostname: string;
  dnsTimeoutMs: number;
  dnsLookupFn?: PushDnsLookupFn;
  onValidatedAddresses?: (addresses: string[]) => void;
  allowTestLoopbackAfterValidation?: boolean;
}): LookupFunction {
  const expectedHost = params.expectedHostname.trim().toLowerCase();
  const dnsTimeoutMs = Math.min(Math.max(Math.trunc(params.dnsTimeoutMs), 100), 5000);
  const resolver: PushDnsLookupFn =
    params.dnsLookupFn ??
    ((host, opts) => dnsPromises.lookup(host, opts) as Promise<PushDnsLookupAddress[]>);

  return function pinnedLookup(
    hostname: string,
    optionsOrCallback: unknown,
    maybeCallback?: unknown
  ): void {
    const hasOptions = typeof optionsOrCallback === 'object' && optionsOrCallback !== null;
    const options = (hasOptions ? optionsOrCallback : {}) as { all?: boolean; family?: number };
    const callback = (hasOptions ? maybeCallback : optionsOrCallback) as (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void;

    const normalizedHost = typeof hostname === 'string' ? hostname.trim().toLowerCase() : '';
    if (!normalizedHost || normalizedHost !== expectedHost) {
      callback(
        new PushTransportError({
          code: 'PUSH_HOSTNAME_MISMATCH',
          message: 'Outbound push connection hostname did not match the validated endpoint host.',
          retryable: false,
          securityViolation: true,
        }) as NodeJS.ErrnoException,
        '',
        0
      );
      return;
    }

    const timeoutSentinel = Symbol('PUSH_SOCKET_DNS_TIMEOUT');
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async (): Promise<void> => {
      let records: PushDnsLookupAddress[] | typeof timeoutSentinel;
      try {
        const lookupPromise = Promise.resolve().then(() =>
          resolver(normalizedHost, { all: true, verbatim: true })
        );
        lookupPromise.catch(() => undefined);

        const timeoutPromise = new Promise<typeof timeoutSentinel>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), dnsTimeoutMs);
        });

        records = await Promise.race([lookupPromise, timeoutPromise]);
      } catch {
        callback(
          new PushTransportError({
            code: 'PUSH_ENDPOINT_DNS_FAILED',
            message: 'Push endpoint host could not be resolved at delivery time.',
            retryable: true,
          }) as NodeJS.ErrnoException,
          '',
          0
        );
        return;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }

      if (records === timeoutSentinel) {
        callback(
          new PushTransportError({
            code: 'PUSH_ENDPOINT_DNS_TIMEOUT',
            message: 'Push endpoint DNS resolution timed out at delivery time.',
            retryable: true,
          }) as NodeJS.ErrnoException,
          '',
          0
        );
        return;
      }

      if (!Array.isArray(records) || records.length === 0) {
        callback(
          new PushTransportError({
            code: 'PUSH_ENDPOINT_DNS_EMPTY',
            message: 'Push endpoint host resolved to zero IP addresses at delivery time.',
            retryable: true,
          }) as NodeJS.ErrnoException,
          '',
          0
        );
        return;
      }

      const validated: LookupAddress[] = [];
      const seen = new Set<string>();

      for (const entry of records) {
        if (!entry || typeof entry !== 'object') {
          callback(
            new PushTransportError({
              code: 'PUSH_ENDPOINT_DNS_INVALID',
              message: 'Push endpoint host returned a malformed DNS record.',
              retryable: false,
              securityViolation: true,
            }) as NodeJS.ErrnoException,
            '',
            0
          );
          return;
        }

        const rawAddr = (entry as { address?: unknown }).address;
        const rawFamily = (entry as { family?: unknown }).family;
        if (typeof rawAddr !== 'string' || (rawFamily !== 4 && rawFamily !== 6)) {
          callback(
            new PushTransportError({
              code: 'PUSH_ENDPOINT_DNS_INVALID',
              message: 'Push endpoint host returned an ambiguous DNS record.',
              retryable: false,
              securityViolation: true,
            }) as NodeJS.ErrnoException,
            '',
            0
          );
          return;
        }

        const trimmedAddr = rawAddr.trim();
        if (!trimmedAddr || trimmedAddr.includes('%')) {
          callback(
            new PushTransportError({
              code: 'PUSH_ENDPOINT_DNS_INVALID',
              message: 'Push endpoint host returned an invalid IP address.',
              retryable: false,
              securityViolation: true,
            }) as NodeJS.ErrnoException,
            '',
            0
          );
          return;
        }

        const detectedFamily = net.isIP(trimmedAddr);
        if (detectedFamily !== rawFamily) {
          callback(
            new PushTransportError({
              code: 'PUSH_ENDPOINT_DNS_INVALID',
              message: 'Push endpoint host returned an inconsistent DNS address family.',
              retryable: false,
              securityViolation: true,
            }) as NodeJS.ErrnoException,
            '',
            0
          );
          return;
        }

        const isUnsafeIp = isPrivateOrReservedIpAddress(trimmedAddr);
        if (isUnsafeIp && !params.allowTestLoopbackAfterValidation) {
          callback(
            new PushTransportError({
              code: 'UNSAFE_PUSH_ENDPOINT_HOST',
              message:
                'Push endpoint host resolved to a disallowed private or reserved IP address at delivery time.',
              retryable: false,
              securityViolation: true,
            }) as NodeJS.ErrnoException,
            '',
            0
          );
          return;
        }

        if (!seen.has(trimmedAddr)) {
          seen.add(trimmedAddr);
          validated.push({ address: trimmedAddr, family: detectedFamily });
        }
      }

      if (validated.length === 0) {
        callback(
          new PushTransportError({
            code: 'PUSH_ENDPOINT_DNS_EMPTY',
            message: 'Push endpoint host resolved to zero valid public IP addresses.',
            retryable: true,
          }) as NodeJS.ErrnoException,
          '',
          0
        );
        return;
      }

      const familyFiltered =
        options.family === 4 || options.family === 6
          ? validated.filter((a) => a.family === options.family)
          : validated;

      if (familyFiltered.length === 0) {
        callback(
          new PushTransportError({
            code: 'PUSH_ENDPOINT_DNS_EMPTY',
            message: 'No validated public IP address matched the requested socket address family.',
            retryable: true,
          }) as NodeJS.ErrnoException,
          '',
          0
        );
        return;
      }

      params.onValidatedAddresses?.(familyFiltered.map((a) => a.address));

      if (options.all) {
        callback(null, familyFiltered);
      } else {
        callback(null, familyFiltered[0].address, familyFiltered[0].family);
      }
    };

    void run();
  };
}

function parseRetryAfterHeader(raw: string | string[] | undefined): number | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(secs) && secs >= 0 ? secs : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 0;
  }
  return null;
}

/**
 * Simple bounded concurrency semaphore so outbound push deliveries never exhaust
 * sockets or file descriptors on Windows Server or Linux VPS.
 */
class ConcurrencySemaphore {
  private readonly maxConcurrency: number;
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, Math.trunc(maxConcurrency));
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeCount >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.activeCount += 1;
    try {
      return await task();
    } finally {
      this.activeCount -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  getActiveCount(): number {
    return this.activeCount;
  }
}

export class PushHttpsTransport {
  private readonly semaphore: ConcurrencySemaphore;
  private readonly defaultTimeoutMs: number;
  private readonly dnsTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly dnsLookupFn?: PushDnsLookupFn;
  private readonly requestFn: typeof https.request;
  private readonly tlsCa?: string | Buffer | Array<string | Buffer>;
  private readonly testPortOverride?: number;
  private readonly allowTestLoopbackAfterValidation: boolean;

  constructor(options?: PushHttpsTransportOptions) {
    this.semaphore = new ConcurrencySemaphore(
      options?.maxConcurrency ?? DEFAULT_PUSH_MAX_CONCURRENCY
    );
    this.defaultTimeoutMs = resolvePushDeliveryTimeoutMs(options?.defaultTimeoutMs);
    this.dnsTimeoutMs = options?.dnsTimeoutMs ?? PUSH_DNS_LOOKUP_TIMEOUT_MS;
    this.maxResponseBytes = options?.maxResponseBytes ?? MAX_PUSH_RESPONSE_BODY_BYTES;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.requestFn = options?.requestFn ?? https.request;
    this.tlsCa = options?.tlsCa;
    this.testPortOverride = options?.testPortOverride;
    this.allowTestLoopbackAfterValidation = Boolean(options?.allowTestLoopbackAfterValidation);
  }

  public getActiveRequestCount(): number {
    return this.semaphore.getActiveCount();
  }

  /**
   * Sends a single HTTPS POST request to a Web Push endpoint using socket-level
   * validated DNS IP pinning, strict TLS hostname verification, zero-redirect
   * enforcement, bounded response size, and bounded timeouts.
   */
  public async post(reqParams: PushHttpsPostRequest): Promise<PushHttpsPostResponse> {
    const urlCheck = validatePushEndpointUrl(reqParams.endpoint);
    if ('code' in urlCheck) {
      throw new PushTransportError({
        code: urlCheck.code,
        message: urlCheck.message,
        retryable: false,
        securityViolation: true,
      });
    }

    const parsed = new URL(urlCheck.normalizedEndpoint);
    if (parsed.protocol !== 'https:') {
      throw new PushTransportError({
        code: 'INVALID_PUSH_ENDPOINT_PROTOCOL',
        message: 'Push delivery transport permits HTTPS endpoints only.',
        retryable: false,
        securityViolation: true,
      });
    }

    const expectedHostname = parsed.hostname.toLowerCase();
    const requestPath = `${parsed.pathname}${parsed.search}`;
    const timeoutMs = resolvePushDeliveryTimeoutMs(reqParams.timeoutMs ?? this.defaultTimeoutMs);
    const dnsTimeoutMs = Math.min(reqParams.dnsTimeoutMs ?? this.dnsTimeoutMs, timeoutMs);

    return this.semaphore.run(() =>
      this.executeSinglePinnedPost({
        expectedHostname,
        requestPath,
        headers: reqParams.headers,
        body: reqParams.body,
        timeoutMs,
        dnsTimeoutMs,
      })
    );
  }

  private executeSinglePinnedPost(params: {
    expectedHostname: string;
    requestPath: string;
    headers: Record<string, string>;
    body: Buffer;
    timeoutMs: number;
    dnsTimeoutMs: number;
  }): Promise<PushHttpsPostResponse> {
    return new Promise<PushHttpsPostResponse>((resolve, reject) => {
      let settled = false;
      let pinnedAddresses: string[] = [];

      const finishResolve = (res: PushHttpsPostResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        agent.destroy();
        resolve(res);
      };

      const finishReject = (err: PushTransportError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        agent.destroy();
        reject(err);
      };

      const pinnedLookup = createPinnedSocketLookup({
        expectedHostname: params.expectedHostname,
        dnsTimeoutMs: params.dnsTimeoutMs,
        dnsLookupFn: this.dnsLookupFn,
        allowTestLoopbackAfterValidation: this.allowTestLoopbackAfterValidation,
        onValidatedAddresses: (addrs) => {
          pinnedAddresses = addrs;
        },
      });

      // Dedicated non-pooled HTTPS agent:
      // - Never reuses sockets across different DNS TTL windows (prevents rebinding persistence)
      // - Never honors HTTP_PROXY/HTTPS_PROXY environment variables
      // - Forces TLS SNI + certificate identity verification against original FQDN
      const agent = new https.Agent({
        keepAlive: false,
        maxSockets: 1,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        servername: params.expectedHostname,
        lookup: pinnedLookup,
        ...(this.tlsCa ? { ca: this.tlsCa } : {}),
      });

      const requestHeaders: Record<string, string> = {
        ...params.headers,
        Host: params.expectedHostname,
        'Content-Length': String(params.body.length),
      };

      const req = this.requestFn(
        {
          protocol: 'https:',
          hostname: params.expectedHostname,
          port: this.testPortOverride ?? 443,
          path: params.requestPath,
          method: 'POST',
          headers: requestHeaders,
          agent,
          lookup: pinnedLookup,
          servername: params.expectedHostname,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          ...(this.tlsCa ? { ca: this.tlsCa } : {}),
          timeout: params.timeoutMs,
        },
        (res: IncomingMessage) => {
          const statusCode = res.statusCode ?? 0;

          // F-3: Unconditionally reject ALL HTTP 3xx redirects; never follow Location headers
          if (statusCode >= 300 && statusCode < 400) {
            res.destroy();
            req.destroy();
            finishReject(
              new PushTransportError({
                code: 'PUSH_REDIRECT_BLOCKED',
                message: `Push endpoint attempted HTTP ${statusCode} redirect, which is prohibited.`,
                retryable: false,
                securityViolation: true,
                statusCode,
              })
            );
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer | string) => {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            totalBytes += buf.length;
            if (totalBytes > this.maxResponseBytes) {
              res.destroy();
              req.destroy();
              finishReject(
                new PushTransportError({
                  code: 'PUSH_RESPONSE_TOO_LARGE',
                  message: `Push endpoint response exceeded maximum allowed size of ${this.maxResponseBytes} bytes.`,
                  retryable: false,
                  statusCode,
                })
              );
              return;
            }
            chunks.push(buf);
          });

          res.on('end', () => {
            finishResolve({
              statusCode,
              retryAfterSeconds: parseRetryAfterHeader(res.headers['retry-after']),
              bodyText: chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '',
              pinnedAddresses,
            });
          });

          res.on('error', () => {
            finishReject(
              new PushTransportError({
                code: 'PUSH_RESPONSE_STREAM_ERROR',
                message: 'Failed while reading response from push service.',
                retryable: true,
              })
            );
          });
        }
      );

      const overallTimer = setTimeout(() => {
        req.destroy();
        finishReject(
          new PushTransportError({
            code: 'PUSH_DELIVERY_TIMEOUT',
            message: 'Push delivery request timed out.',
            retryable: true,
          })
        );
      }, params.timeoutMs);

      req.on('timeout', () => {
        req.destroy();
        finishReject(
          new PushTransportError({
            code: 'PUSH_CONNECTION_TIMEOUT',
            message: 'Push delivery socket connection timed out.',
            retryable: true,
          })
        );
      });

      req.on('error', (err: Error & { code?: string }) => {
        if (err instanceof PushTransportError) {
          finishReject(err);
          return;
        }

        const errCode = typeof err?.code === 'string' ? err.code : '';
        const isTlsIdentityOrCertError =
          errCode === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
          errCode === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
          errCode === 'SELF_SIGNED_CERT_IN_CHAIN' ||
          errCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
          errCode === 'CERT_HAS_EXPIRED' ||
          errCode === 'CERT_NOT_YET_VALID' ||
          errCode === 'CERT_UNTRUSTED';

        if (isTlsIdentityOrCertError) {
          finishReject(
            new PushTransportError({
              code: 'PUSH_TLS_VERIFICATION_FAILED',
              message: 'Push service TLS certificate verification failed.',
              retryable: false,
              securityViolation: true,
            })
          );
          return;
        }

        finishReject(
          new PushTransportError({
            code: errCode ? `PUSH_NETWORK_${errCode}` : 'PUSH_NETWORK_ERROR',
            message: 'Transient network error while contacting push service.',
            retryable: true,
          })
        );
      });

      req.write(params.body);
      req.end();
    });
  }
}

/** Shared default outbound HTTPS transport singleton (zero proxies, pinned DNS, bounded concurrency). */
export const sharedPushHttpsTransport = new PushHttpsTransport();
