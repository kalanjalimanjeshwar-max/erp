import { describe, it, expect, afterEach, vi } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { AuthUser } from '../../src/shared/types.ts';

describe('Company Administration & Logo Security Tests', () => {
  const actor: AuthUser = {
    id: 'user-admin-1',
    userId: 'user-admin-1',
    companyId: 'company-uuid-1',
    email: 'admin@corp.local',
    fullName: 'Corporate Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should reject dangerous javascript: or data: URIs in logoUrl', async () => {
    // Malicious XSS vector in logo URL
    await expect(
      CompanyService.updateProfile(actor, {
        name: 'Safe Corp',
        timezone: 'UTC',
        currency: 'USD',
        logoUrl: 'javascript:alert(document.cookie)',
      })
    ).rejects.toThrowError(/Invalid logo URL|Dangerous URL scheme/);

    await expect(
      CompanyService.updateProfile(actor, {
        name: 'Safe Corp',
        timezone: 'UTC',
        currency: 'USD',
        logoUrl: 'data:text/html;base64,PHNjcmlwdD4=',
      })
    ).rejects.toThrowError(/Invalid logo URL|Dangerous URL scheme/);
  });

  it('should accept valid HTTPS URLs or clean relative asset paths for logo', async () => {
    // Mock company lookup so we prove URL validation succeeds and reaches DB lookup cleanly without real DB I/O
    const findCompanySpy = vi.spyOn(prisma.company, 'findUnique').mockResolvedValue(null as any);

    await expect(
      CompanyService.updateProfile(actor, {
        name: 'Safe Corp',
        timezone: 'UTC',
        currency: 'USD',
        logoUrl: 'https://images.example.com/branding/logo.png',
      })
    ).rejects.toThrowError(/Company not found/i);

    await expect(
      CompanyService.updateProfile(actor, {
        name: 'Safe Corp',
        timezone: 'UTC',
        currency: 'USD',
        logoUrl: '/assets/logos/corporate-header.png',
      })
    ).rejects.toThrowError(/Company not found/i);

    expect(findCompanySpy).toHaveBeenCalledTimes(2);
  });
});
