import { describe, expect, it, vi } from 'vitest';
import {
  PUSH_DNS_LOOKUP_TIMEOUT_MS,
  type PushDnsLookupAddress,
  type PushDnsLookupFn,
  isPrivateOrReservedIpAddress,
  isPrivateOrReservedIpv4,
  isPrivateOrReservedIpv6,
  validatePushEndpointDns,
  validatePushEndpointUrl,
} from '../../src/server/security/push-endpoint-validator.js';
import { hashPushEndpoint } from '../../src/server/security/push-subscription-crypto.service.js';

function mockDnsWith(records: PushDnsLookupAddress[]): PushDnsLookupFn {
  return vi.fn(async () => records);
}

describe('CoreERP Phase 2B Remediation — Push Endpoint Validator (F-1, F-4, F-5)', () => {
  describe('F-4: Hardened IPv4 & IPv6 Special-Use Validation', () => {
    it('rejects IPv4 192.88.99.0/24 and all non-public/special-use IPv4 ranges while permitting public IPv4', () => {
      const blockedIpv4 = [
        '0.0.0.0',
        '0.10.20.30',
        '10.0.0.1',
        '10.255.255.254',
        '100.64.0.1',
        '100.127.255.254',
        '127.0.0.1',
        '127.255.255.254',
        '169.254.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.254',
        '192.0.0.1',
        '192.0.2.1',
        '192.88.99.0',
        '192.88.99.1',
        '192.88.99.255',
        '192.168.0.1',
        '192.168.255.254',
        '198.18.0.1',
        '198.19.255.254',
        '198.51.100.10',
        '203.0.113.42',
        '224.0.0.1',
        '239.255.255.250',
        '240.0.0.1',
        '255.255.255.255',
      ];

      for (const ip of blockedIpv4) {
        expect(isPrivateOrReservedIpv4(ip), `Expected IPv4 blocked: ${ip}`).toBe(true);
        expect(isPrivateOrReservedIpAddress(ip), `Expected IP blocked: ${ip}`).toBe(true);
      }

      const publicIpv4 = [
        '1.1.1.1',
        '8.8.8.8',
        '142.250.190.46', // Google / FCM
        '17.57.144.8', // Apple APNs
        '34.117.65.55', // Mozilla Autopush
        '40.77.226.250', // Microsoft WNS
        '192.88.98.1', // Adjacent to 192.88.99.0/24
        '192.88.100.1', // Adjacent to 192.88.99.0/24
      ];

      for (const ip of publicIpv4) {
        expect(isPrivateOrReservedIpv4(ip), `Expected public IPv4 allowed: ${ip}`).toBe(false);
        expect(isPrivateOrReservedIpAddress(ip), `Expected public IP allowed: ${ip}`).toBe(false);
      }
    });

    it('uses a fail-closed IPv6 global-unicast (2000::/3) allow strategy and blocks all special-use, NAT64, transition, and IPv4-mapped/translated ranges', () => {
      const blockedIpv6 = [
        // Unspecified & loopback
        '::',
        '::1',
        // IPv4-mapped (::ffff:0:0/96) — BOTH private and public IPv4 must be rejected (no bypass)
        '::ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:192.168.1.1',
        '::ffff:8.8.8.8',
        '::ffff:142.250.190.46',
        '::ffff:7f00:1',
        '::ffff:0808:0808',
        // Deprecated IPv4-compatible (::0:0/96)
        '::127.0.0.1',
        '::8.8.8.8',
        // IPv4-translated (::ffff:0:0:0/96)
        '::ffff:0:127.0.0.1',
        '::ffff:0:8.8.8.8',
        '::ffff:0:a9fe:a9fe',
        // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
        '64:ff9b::127.0.0.1',
        '64:ff9b::169.254.169.254',
        '64:ff9b::8.8.8.8',
        '64:ff9b:1::10.0.0.1',
        '64:ff9b:1::1',
        // Discard-only (100::/64)
        '100::1',
        // 2001::/23 (IETF protocol assignments, Teredo, Benchmarking, AMT, ORCHID, ORCHIDv2)
        '2001::1',
        '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo (2001:0000::/32)
        '2001:1::1',
        '2001:2::1', // Benchmarking (2001:2::/48)
        '2001:3::1', // AMT
        '2001:10::1', // ORCHID
        '2001:20::1', // ORCHIDv2
        '2001:01ff:ffff:ffff:ffff:ffff:ffff:ffff', // Upper edge of 2001::/23
        // Documentation (2001:db8::/32 and 3fff::/20)
        '2001:db8::1',
        '2001:db8:abcd:12::1',
        '3fff::1',
        '3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff',
        // 6to4 (2002::/16 — can embed loopback/RFC1918/metadata IPv4)
        '2002:7f00:0001::',
        '2002:0a00:0001::1',
        '2002:a9fe:a9fe::1',
        '2002:0808:0808::1',
        // Unique-local (fc00::/7)
        'fc00::1',
        'fd12:3456:789a::1',
        // Link-local (fe80::/10) & deprecated site-local (fec0::/10)
        'fe80::1',
        'fe80::1%eth0',
        'fec0::1',
        // Multicast (ff00::/8)
        'ff00::1',
        'ff02::1',
        // Unallocated / reserved non-global-unicast space (outside 2000::/3)
        '1fff:ffff::1',
        '4000::1',
        '8000::1',
        'e000::1',
        // Zone-scoped global unicast must still fail closed
        '2001:4860:4860::8888%eth0',
        // Malformed inputs
        '',
        'not-an-ip',
      ];

      for (const ip of blockedIpv6) {
        expect(isPrivateOrReservedIpv6(ip), `Expected IPv6 blocked: ${ip}`).toBe(true);
        expect(isPrivateOrReservedIpAddress(ip), `Expected IP blocked: ${ip}`).toBe(true);
      }

      const publicIpv6 = [
        '2001:0200::1', // Just above 2001::/23
        '2001:4860:4860::8888', // Google Public DNS
        '2607:f8b0:4005:80b::200a', // Google / FCM
        '2620:149:a44::10', // Apple
        '2606:4700:4700::1111', // Cloudflare
        '2a00:1450:4001:828::200a', // Europe Google
        '3fff:1000::1', // Just above 3fff::/20
      ];

      for (const ip of publicIpv6) {
        expect(isPrivateOrReservedIpv6(ip), `Expected public IPv6 allowed: ${ip}`).toBe(false);
        expect(isPrivateOrReservedIpAddress(ip), `Expected public IP allowed: ${ip}`).toBe(false);
      }
    });
  });

  describe('F-5: Safe Endpoint Authority Canonicalization & Opaque Token Preservation', () => {
    it('canonicalizes scheme case, hostname case, and explicit :443 while preserving opaque path and query token bytes verbatim', () => {
      const canonical =
        'https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bF_CaseSensitive-Token%2B1%3D%3D';
      const upperHostAndPort =
        'HTTPS://FCM.GOOGLEAPIS.COM:443/fcm/send/dQw4w9WgXcQ:APA91bF_CaseSensitive-Token%2B1%3D%3D';
      const mixedHost =
        'https://Fcm.GoogleApis.Com/fcm/send/dQw4w9WgXcQ:APA91bF_CaseSensitive-Token%2B1%3D%3D';
      const explicitPort =
        'https://fcm.googleapis.com:443/fcm/send/dQw4w9WgXcQ:APA91bF_CaseSensitive-Token%2B1%3D%3D';

      const r1 = validatePushEndpointUrl(canonical);
      const r2 = validatePushEndpointUrl(upperHostAndPort);
      const r3 = validatePushEndpointUrl(mixedHost);
      const r4 = validatePushEndpointUrl(explicitPort);

      expect(r1.valid).toBe(true);
      expect(r2.valid).toBe(true);
      expect(r3.valid).toBe(true);
      expect(r4.valid).toBe(true);

      if (r1.valid && r2.valid && r3.valid && r4.valid) {
        expect(r1.normalizedEndpoint).toBe(canonical);
        expect(r2.normalizedEndpoint).toBe(canonical);
        expect(r3.normalizedEndpoint).toBe(canonical);
        expect(r4.normalizedEndpoint).toBe(canonical);

        // Equivalent hostname case & explicit :443 produce the exact same SHA-256 endpointHash
        const expectedHash = hashPushEndpoint(canonical);
        expect(hashPushEndpoint(r2.normalizedEndpoint)).toBe(expectedHash);
        expect(hashPushEndpoint(r3.normalizedEndpoint)).toBe(expectedHash);
        expect(hashPushEndpoint(r4.normalizedEndpoint)).toBe(expectedHash);
      }
    });

    it('preserves legitimate FCM, Apple, Firefox, and Edge WNS endpoint tokens byte-for-byte', () => {
      const legitimateEndpoints = [
        'https://fcm.googleapis.com/fcm/send/c1A2b3:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx~token_99',
        'https://fcm.googleapis.com/wp/dGhpcy1pcy1hLXdlYi1wdXNoLXRva2Vu',
        'https://web.push.apple.com/QAA_1234567890-AbCdEfGhIjKlMnOpQrStUvWxYz',
        'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABl_opaque-token_v2.payload',
        'https://wns2-bl2p.notify.windows.com/w/?token=AwYAAAB%2B1234567890abc%3D%3D',
      ];

      for (const ep of legitimateEndpoints) {
        const res = validatePushEndpointUrl(ep);
        expect(res.valid, `Expected legitimate endpoint accepted: ${ep}`).toBe(true);
        if (res.valid) {
          expect(res.normalizedEndpoint).toBe(ep);
        }
      }

      // Edge WNS with explicit :443 strips only :443 while preserving %2B and %3D query token bytes verbatim
      const wnsWithPort =
        'https://WNS2-BL2P.NOTIFY.WINDOWS.COM:443/w/?token=AwYAAAB%2B1234567890abc%3D%3D';
      const wnsRes = validatePushEndpointUrl(wnsWithPort);
      expect(wnsRes.valid).toBe(true);
      if (wnsRes.valid) {
        expect(wnsRes.normalizedEndpoint).toBe(
          'https://wns2-bl2p.notify.windows.com/w/?token=AwYAAAB%2B1234567890abc%3D%3D'
        );
      }
    });
  });

  describe('F-1: Asynchronous DNS A / AAAA Validation (Mocked DNS — Zero Live Queries)', () => {
    it('accepts endpoints resolving exclusively to public IPv4 and/or public IPv6 addresses', async () => {
      const lookupV4 = mockDnsWith([{ address: '142.250.190.46', family: 4 }]);
      const resV4 = await validatePushEndpointDns(
        'https://fcm.googleapis.com/fcm/send/public-v4-token',
        { lookupFn: lookupV4 }
      );
      expect(resV4.valid).toBe(true);
      expect(lookupV4).toHaveBeenCalledWith('fcm.googleapis.com', { all: true, verbatim: true });
      if (resV4.valid) {
        expect(resV4.resolvedAddresses).toEqual(['142.250.190.46']);
      }

      const lookupDual = mockDnsWith([
        { address: '142.250.190.46', family: 4 },
        { address: '2607:f8b0:4005:80b::200a', family: 6 },
      ]);
      const resDual = await validatePushEndpointDns(
        'HTTPS://WEB.PUSH.APPLE.COM:443/QAA_DualStackToken',
        { lookupFn: lookupDual }
      );
      expect(resDual.valid).toBe(true);
      expect(lookupDual).toHaveBeenCalledWith('web.push.apple.com', { all: true, verbatim: true });
      if (resDual.valid) {
        expect(resDual.normalizedEndpoint).toBe('https://web.push.apple.com/QAA_DualStackToken');
        expect(resDual.resolvedAddresses).toEqual([
          '142.250.190.46',
          '2607:f8b0:4005:80b::200a',
        ]);
      }
    });

    it('rejects public-looking FQDNs resolving to private/reserved IPv4 or IPv6 addresses (including IPv4-mapped, NAT64, 6to4, 192.88.99.0/24)', async () => {
      const unsafeAnswers: PushDnsLookupAddress[] = [
        { address: '127.0.0.1', family: 4 },
        { address: '10.0.0.5', family: 4 },
        { address: '172.16.0.10', family: 4 },
        { address: '192.168.1.100', family: 4 },
        { address: '169.254.169.254', family: 4 },
        { address: '100.64.0.1', family: 4 },
        { address: '192.88.99.1', family: 4 },
        { address: '224.0.0.1', family: 4 },
        { address: '::1', family: 6 },
        { address: 'fe80::1', family: 6 },
        { address: 'fc00::1', family: 6 },
        { address: '::ffff:127.0.0.1', family: 6 },
        { address: '::ffff:8.8.8.8', family: 6 },
        { address: '::ffff:0:127.0.0.1', family: 6 },
        { address: '64:ff9b::169.254.169.254', family: 6 },
        { address: '64:ff9b:1::10.0.0.1', family: 6 },
        { address: '2001:db8::1', family: 6 },
        { address: '2001:0:4136:e378:8000:63bf:3fff:fdd2', family: 6 },
        { address: '2002:7f00:0001::', family: 6 },
      ];

      for (const answer of unsafeAnswers) {
        const secretToken = 'SUPER_SECRET_ENDPOINT_TOKEN_NEVER_ECHO';
        const res = await validatePushEndpointDns(
          `https://rebind.example.org/push/${secretToken}`,
          { lookupFn: mockDnsWith([answer]) }
        );
        expect(res.valid, `Expected DNS answer blocked: ${answer.address}`).toBe(false);
        if ('code' in res) {
          expect(res.code).toBe('UNSAFE_PUSH_ENDPOINT_HOST');
          expect(res.message).not.toContain(secretToken);
        }
      }
    });

    it('fails closed on mixed public + private DNS answers (both IPv4 and IPv6)', async () => {
      const mixedV4 = mockDnsWith([
        { address: '142.250.190.46', family: 4 },
        { address: '10.0.0.2', family: 4 },
      ]);
      const r1 = await validatePushEndpointDns('https://mixed-v4.example.org/push/tok1', {
        lookupFn: mixedV4,
      });
      expect(r1.valid).toBe(false);
      if ('code' in r1) expect(r1.code).toBe('UNSAFE_PUSH_ENDPOINT_HOST');

      const mixedV6 = mockDnsWith([
        { address: '2607:f8b0:4005:80b::200a', family: 6 },
        { address: '64:ff9b:1::1', family: 6 },
      ]);
      const r2 = await validatePushEndpointDns('https://mixed-v6.example.org/push/tok2', {
        lookupFn: mixedV6,
      });
      expect(r2.valid).toBe(false);
      if ('code' in r2) expect(r2.code).toBe('UNSAFE_PUSH_ENDPOINT_HOST');
    });

    it('fails closed on DNS timeout, DNS lookup failure, empty DNS answer, and malformed/ambiguous records', async () => {
      expect(PUSH_DNS_LOOKUP_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);
      expect(PUSH_DNS_LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(3000);

      // 1. Timeout
      const slowLookup: PushDnsLookupFn = () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([{ address: '142.250.190.46', family: 4 }]), 500);
        });
      const timeoutRes = await validatePushEndpointDns('https://slow.example.org/push/secret-tok', {
        lookupFn: slowLookup,
        timeoutMs: 100,
      });
      expect(timeoutRes.valid).toBe(false);
      if ('code' in timeoutRes) {
        expect(timeoutRes.code).toBe('PUSH_ENDPOINT_DNS_TIMEOUT');
        expect(timeoutRes.message).not.toContain('secret-tok');
      }

      // 2. DNS error (ENOTFOUND)
      const failingLookup: PushDnsLookupFn = async () => {
        const err = new Error('getaddrinfo ENOTFOUND nonexistent.example.org');
        (err as { code?: string }).code = 'ENOTFOUND';
        throw err;
      };
      const failRes = await validatePushEndpointDns(
        'https://nonexistent.example.org/push/secret-tok',
        { lookupFn: failingLookup }
      );
      expect(failRes.valid).toBe(false);
      if ('code' in failRes) {
        expect(failRes.code).toBe('PUSH_ENDPOINT_DNS_FAILED');
        expect(failRes.message).not.toContain('secret-tok');
      }

      // 3. Empty DNS response
      const emptyRes = await validatePushEndpointDns('https://empty.example.org/push/tok', {
        lookupFn: mockDnsWith([]),
      });
      expect(emptyRes.valid).toBe(false);
      if ('code' in emptyRes) {
        expect(emptyRes.code).toBe('PUSH_ENDPOINT_DNS_EMPTY');
      }

      // 4. Malformed / ambiguous DNS answers (mismatched family, non-IP string, null entry)
      const familyMismatch = mockDnsWith([{ address: '142.250.190.46', family: 6 }]);
      const mismatchRes = await validatePushEndpointDns('https://ambig.example.org/push/tok', {
        lookupFn: familyMismatch,
      });
      expect(mismatchRes.valid).toBe(false);
      if ('code' in mismatchRes) {
        expect(mismatchRes.code).toBe('PUSH_ENDPOINT_DNS_INVALID');
      }

      const malformedEntry = vi.fn(async () => [null as unknown as PushDnsLookupAddress]);
      const malformedRes = await validatePushEndpointDns('https://malformed.example.org/push/tok', {
        lookupFn: malformedEntry,
      });
      expect(malformedRes.valid).toBe(false);
      if ('code' in malformedRes) {
        expect(malformedRes.code).toBe('PUSH_ENDPOINT_DNS_INVALID');
      }

      // 5. Invalid URL syntax fails fast BEFORE invoking DNS lookup
      const neverCalledDns = vi.fn(async () => [{ address: '142.250.190.46', family: 4 }]);
      const badUrlRes = await validatePushEndpointDns('http://127.0.0.1/push/tok', {
        lookupFn: neverCalledDns,
      });
      expect(badUrlRes.valid).toBe(false);
      expect(neverCalledDns).not.toHaveBeenCalled();
    });
  });
});
