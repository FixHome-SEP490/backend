import 'reflect-metadata';
import { ConflictException, ForbiddenException, PayloadTooLargeException } from '@nestjs/common';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountStatus, OnboardingStatus, Role, VerificationStatus } from '../../shared/enums';
import { SupplementalDocumentsService } from './supplemental-documents.service';

const actorId = '11111111-1111-4111-8111-111111111111';
const technicianId = '22222222-2222-4222-8222-222222222222';
const verificationId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const documentId = '55555555-5555-4555-8555-555555555555';
const now = new Date('2026-12-11T03:00:00.000Z');

const staff = { id: actorId, role: Role.SERVICE_MANAGER, status: AccountStatus.ACTIVE, isActive: true, fullName: 'Synthetic Manager' };
const technician = { id: technicianId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true };
const verification = { id: verificationId, technicianId, status: VerificationStatus.VERIFIED, submittedAt: now, createdAt: now };
const profile = { id: 'profile', userId: technicianId, verificationStatus: VerificationStatus.VERIFIED, onboardingStatus: OnboardingStatus.APPROVED, identityVerifiedAt: now };

function qb(getOne: () => unknown) {
  const builder: any = {};
  for (const method of ['select', 'addSelect', 'where', 'andWhere', 'orderBy', 'addOrderBy', 'setLock', 'leftJoin', 'innerJoin', 'skip', 'take']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.getOne = vi.fn(getOne);
  builder.getManyAndCount = vi.fn(async () => [[], 0]);
  builder.getMany = vi.fn(async () => []);
  return builder;
}

function harness(options: {
  latest?: object | null;
  profile?: object | null;
  currentActor?: object | null;
  firstRequest?: object | null;
  secondRequest?: object | null;
  transactionTarget?: object | null;
} = {}) {
  const actorRow = options.currentActor === undefined ? staff : options.currentActor;
  const profileRow = options.profile === undefined ? profile : options.profile;
  const latestRow = options.latest === undefined ? verification : options.latest;
  const requestRows = [options.firstRequest ?? null, options.secondRequest ?? null];
  const saved: any[] = [];
  const locks: string[] = [];

  const makeManager = (transaction: boolean) => {
    let userIndex = 0;
    const users = {
      createQueryBuilder: vi.fn(() => {
        const value = userIndex++ === 0 ? actorRow : transaction && options.transactionTarget !== undefined ? options.transactionTarget : technician;
        const builder = qb(() => value);
        const setLock = builder.setLock;
        builder.setLock = vi.fn((mode: string) => { locks.push(mode); return setLock(mode); });
        return builder;
      }),
    };
    const verifications = {
      findOne: vi.fn(async () => verification),
      createQueryBuilder: vi.fn(() => {
        const builder = qb(() => latestRow);
        const setLock = builder.setLock;
        builder.setLock = vi.fn((mode: string) => { locks.push(mode); return setLock(mode); });
        return builder;
      }),
    };
    const profiles = {
      createQueryBuilder: vi.fn(() => {
        const builder = qb(() => profileRow);
        const setLock = builder.setLock;
        builder.setLock = vi.fn((mode: string) => { locks.push(mode); return setLock(mode); });
        return builder;
      }),
    };
    const docs = {
      createQueryBuilder: vi.fn(() => qb(() => requestRows.shift() ?? null)),
      create: vi.fn((input) => ({ id: documentId, createdAt: now, ...input })),
      save: vi.fn(async (doc) => { saved.push(doc); return doc; }),
    };
    return {
      manager: { getRepository: (entity: any) => entity.name === 'User' ? users : entity.name === 'TechnicianVerification' ? verifications : entity.name === 'TechnicianProfile' ? profiles : docs },
      docs,
    };
  };

  const root = makeManager(false);
  const tx = makeManager(true);
  const userRepo = {
    findOne: vi.fn(async (): Promise<any> => staff),
  };
  const verificationRepo = { findOne: vi.fn(async () => verification) };
  const dataSource: any = {
    manager: root.manager,
    transaction: vi.fn(async (callback) => callback(tx.manager)),
    getRepository: (entity: any) => entity.name === 'User' ? userRepo : verificationRepo,
    query: vi.fn(async () => [{ referenced: false }]),
  };
  const storage = {
    uploadStaffSupplement: vi.fn(async () => ({ storageObjectPath: `kyc-staff/${technicianId}/${documentId}.jpg`, extension: 'jpg' })),
    downloadStaffSupplement: vi.fn(async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
    remove: vi.fn(async () => undefined),
  };
  const audit = { logWithManagerStrict: vi.fn(async () => undefined) };
  const service = new SupplementalDocumentsService(dataSource, root.docs as any, storage as any, audit as any);
  return { service, dataSource, docs: root.docs, txDocs: tx.docs, storage, audit, userRepo, locks, saved };
}

async function validFile(mime = 'image/jpeg', originalname = 'private-client-name.jpg') {
  const buffer = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).jpeg().toBuffer();
  return { buffer, size: buffer.length, mimetype: mime, originalname };
}

function validPdf() {
  const body = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  const xrefOffset = Buffer.byteLength(body, 'latin1');
  return Buffer.from(`${body}xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \ntrailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`, 'latin1');
}

function dto(overrides: object = {}) {
  return { requestId, category: 'identity_support' as const, internalNote: '  Staff only note  ', ...overrides };
}

describe('SupplementalDocumentsService', () => {
  let file: Awaited<ReturnType<typeof validFile>>;
  beforeEach(async () => { file = await validFile(); });

  it('appends an approved technician supplement without changing profile or KYC state', async () => {
    const h = harness();
    const result = await h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file);

    expect(result.replayed).toBe(false);
    expect(result.data).toMatchObject({
      id: documentId,
      verificationId,
      source: 'SM_SUPPLEMENT',
      category: 'identity_support',
      fileName: expect.stringMatching(/^supplement-[0-9a-f-]+\.jpg$/),
      uploaderDisplayName: 'Synthetic Manager',
      internalNote: 'Staff only note',
    });
    expect(result.data.fileName).not.toContain('private-client-name');
    expect(h.saved[0]).toMatchObject({
      verificationId,
      skillVerificationId: null,
      issuedById: null,
      documentType: 'other',
      isStaffSupplement: true,
      supplementedById: actorId,
      supplementRequestId: requestId,
      supplementContentSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(h.audit.logWithManagerStrict).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actorUserId: actorId,
      action: 'KYC_STAFF_SUPPLEMENT_ADDED',
      after: { documentId, category: 'identity_support', source: 'SM_SUPPLEMENT' },
    }));
    const auditText = JSON.stringify(h.audit.logWithManagerStrict.mock.calls);
    expect(auditText).not.toContain('Staff only note');
    expect(auditText).not.toContain('kyc-staff/');
    expect(h.locks).toEqual(['pessimistic_read', 'for_no_key_update', 'pessimistic_write', 'pessimistic_read']);
    expect(h.storage.remove).not.toHaveBeenCalled();
  });

  it('uses FOR NO KEY UPDATE on the target user and rechecks active status inside the write transaction', async () => {
    const h = harness({ transactionTarget: { ...technician, isActive: false } });
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file))
      .rejects.toThrow('Verification request not found');

    expect(h.locks).toEqual(['pessimistic_read', 'for_no_key_update']);
    expect(h.storage.uploadStaffSupplement).toHaveBeenCalledTimes(1);
    expect(h.txDocs.save).not.toHaveBeenCalled();
  });

  it('denies Admin write access before any storage upload', async () => {
    const h = harness();
    await expect(h.service.create(verificationId, { id: actorId, role: Role.ADMIN }, dto(), file)).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.storage.uploadStaffSupplement).not.toHaveBeenCalled();
  });

  it('allows the same intent to replay without a second upload', async () => {
    const expected = {
      id: documentId, verificationId, isStaffSupplement: true,
      supplementedById: actorId, supplementCategory: 'identity_support',
      internalNote: 'Staff only note', supplementContentSha256: 'f'.repeat(64),
      fileName: 'supplement-original.jpg', fileSize: 123, mimeType: 'image/jpeg', createdAt: now,
    };
    const h = harness({ firstRequest: expected });
    const pdfBytes = validPdf();
    const sameFile = { ...file, buffer: pdfBytes, size: pdfBytes.length, mimetype: 'application/pdf', originalname: 'same.pdf' };
    // Keep a valid request digest for the replay while avoiding a storage call.
    const { createHash } = await import('crypto');
    expected.supplementContentSha256 = createHash('sha256').update(sameFile.buffer).digest('hex');
    const result = await h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), sameFile);
    expect(result.replayed).toBe(true);
    expect(result.data.id).toBe(documentId);
    expect(h.storage.uploadStaffSupplement).not.toHaveBeenCalled();
  });

  it('rejects requestId reuse when intent differs', async () => {
    const expected = {
      id: documentId, verificationId, isStaffSupplement: true,
      supplementedById: actorId, supplementCategory: 'certificate',
      internalNote: 'Different', supplementContentSha256: 'f'.repeat(64),
    };
    const h = harness({ firstRequest: expected });
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file)).rejects.toBeInstanceOf(ConflictException);
    expect(h.storage.uploadStaffSupplement).not.toHaveBeenCalled();
  });

  it('rejects stale attempts and ineligible draft or rejected profiles before upload', async () => {
    const stale = harness({ latest: { ...verification, id: '66666666-6666-4666-8666-666666666666' } });
    await expect(stale.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file)).rejects.toBeInstanceOf(ConflictException);
    expect(stale.storage.uploadStaffSupplement).not.toHaveBeenCalled();

    const draft = harness({ profile: { ...profile, onboardingStatus: OnboardingStatus.NOT_STARTED } });
    await expect(draft.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file)).rejects.toBeInstanceOf(ConflictException);
    expect(draft.storage.uploadStaffSupplement).not.toHaveBeenCalled();
  });

  it('rejects MIME and extension mismatches and structurally invalid PDFs', async () => {
    const h = harness();
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), { ...file, originalname: 'spoof.pdf' })).rejects.toThrow(/extension/i);
    const malformedPdf = Buffer.from('%PDF-not-a-complete-file');
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), {
      buffer: malformedPdf, size: malformedPdf.length, mimetype: 'application/pdf', originalname: 'bad.pdf',
    })).rejects.toThrow(/PDF structure/i);
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), {
      buffer: Buffer.from('not a jpeg'), size: 10, mimetype: 'image/jpeg', originalname: 'fake.jpg',
    })).rejects.toThrow(/content does not match/i);
    expect(h.storage.uploadStaffSupplement).not.toHaveBeenCalled();
  });

  it('returns 413 before authorization or storage when the file exceeds 10 MiB', async () => {
    const h = harness();
    const bytes = Buffer.alloc(10 * 1024 * 1024 + 1);
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), {
      buffer: bytes, size: bytes.length, mimetype: 'image/jpeg', originalname: 'large.jpg',
    })).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(h.storage.uploadStaffSupplement).not.toHaveBeenCalled();
  });

  it('replays a concurrent same-intent insert and deletes only the confirmed unreferenced second upload', async () => {
    const { createHash } = await import('crypto');
    const expected = {
      id: documentId, verificationId, isStaffSupplement: true,
      supplementedById: actorId, supplementCategory: 'identity_support',
      internalNote: 'Staff only note', supplementContentSha256: createHash('sha256').update(file.buffer).digest('hex'),
      fileName: 'supplement-original.jpg', fileSize: 123, mimeType: 'image/jpeg', createdAt: now,
    };
    const h = harness({ secondRequest: expected });
    const result = await h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file);
    expect(result.replayed).toBe(true);
    expect(result.data.id).toBe(documentId);
    expect(h.dataSource.query).toHaveBeenCalledWith(expect.stringContaining('customer_verification_documents'), [expect.stringContaining('kyc-staff/')]);
    expect(h.storage.remove).toHaveBeenCalledWith([`kyc-staff/${technicianId}/${documentId}.jpg`]);
  });

  it('leaves a post-upload object for the sweeper when strict audit fails', async () => {
    const h = harness();
    h.audit.logWithManagerStrict.mockRejectedValueOnce(new Error('audit write failed'));
    await expect(h.service.create(verificationId, { id: actorId, role: Role.SERVICE_MANAGER }, dto(), file)).rejects.toThrow('audit write failed');
    expect(h.storage.uploadStaffSupplement).toHaveBeenCalledTimes(1);
    expect(h.storage.remove).not.toHaveBeenCalled();
  });

  it('does not include internal fields in the owner list projection', async () => {
    const h = harness();
    const row = {
      id: documentId, verificationId, supplementCategory: 'meeting_record',
      internalNote: 'never for owner', supplementedById: actorId,
      storageObjectPath: `kyc-staff/${technicianId}/${documentId}.jpg`,
      fileName: 'supplement-private.jpg', fileSize: 90, mimeType: 'image/jpeg', createdAt: now,
    };
    const ownerBuilder = qb(() => null);
    ownerBuilder.getManyAndCount = vi.fn(async () => [[row], 1]);
    h.docs.createQueryBuilder = vi.fn(() => ownerBuilder);
    h.userRepo.findOne.mockResolvedValue({ id: technicianId, role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true });
    const result = await h.service.listForOwner({ id: technicianId, role: Role.TECHNICIAN }, { page: 1, limit: 20, skip: 0 } as any);
    expect(result.data[0]).toEqual({
      id: documentId, verificationId, source: 'SM_SUPPLEMENT', category: 'meeting_record',
      fileName: 'supplement-private.jpg', fileSize: 90, mimeType: 'image/jpeg', createdAt: now,
    });
    expect(JSON.stringify(result)).not.toContain('never for owner');
    expect(JSON.stringify(result)).not.toContain('supplementedById');
    expect(JSON.stringify(result)).not.toContain('storageObjectPath');
  });

  it('returns 404 rather than allowing the owner to read another technician document', async () => {
    const h = harness();
    h.docs.createQueryBuilder = vi.fn(() => {
      const builder = qb(() => ({ id: documentId, verificationId, storageObjectPath: `kyc-staff/${technicianId}/${documentId}.jpg`, mimeType: 'image/jpeg', fileName: 'supplement.jpg' }));
      return builder;
    });
    h.userRepo.findOne.mockResolvedValue({ id: '77777777-7777-4777-8777-777777777777', role: Role.TECHNICIAN, status: AccountStatus.ACTIVE, isActive: true });
    h.dataSource.getRepository = (entity: any) => entity.name === 'User'
      ? h.userRepo
      : { findOne: vi.fn(async () => null) };
    await expect(h.service.contentForOwner(documentId, { id: '77777777-7777-4777-8777-777777777777', role: Role.TECHNICIAN })).rejects.toThrow('Supplemental document not found');
    expect(h.storage.downloadStaffSupplement).not.toHaveBeenCalled();
  });
});
