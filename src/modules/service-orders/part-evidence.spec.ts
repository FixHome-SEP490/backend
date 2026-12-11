import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ServiceOrdersService } from './service-orders.service';
import { ServiceOrder } from './entities/service-order.entity';
import { TechnicianAssignment } from './entities/technician-assignment.entity';
import { RepairEvidence } from './entities/repair-evidence.entity';
import { OrderPartDeclaration } from './entities/order-part-declaration.entity';
import { OrderEvidenceStorage } from '../media/order-evidence-storage.service';
import { EvidenceType, PartDeclarationStatus, Role, ServiceOrderStatus } from '../../shared/enums';

const technician = { id: 'tech-1', role: Role.TECHNICIAN };
const photo = { buffer: Buffer.from([255, 216, 255]), mimetype: 'image/jpeg', size: 3 };
const DECL = '11111111-1111-4111-8111-111111111111';

function setup(over: { status?: PartDeclarationStatus; photos?: number; orderStatus?: ServiceOrderStatus; completionRequestedAt?: Date | null } = {}) {
  const order: any = { id: 'order', code: 'FH-1', bookingId: 'b', status: over.orderStatus ?? ServiceOrderStatus.UNDER_REPAIR, completionRequestedAt: over.completionRequestedAt ?? null };
  const decl = { id: DECL, serviceOrderId: 'order', status: over.status ?? PartDeclarationStatus.APPROVED };
  const stored: any[] = [];
  const manager: any = {
    findOne: vi.fn(async (entity: unknown, opts: any) => entity === ServiceOrder ? order : entity === RepairEvidence ? stored.find(e => e.id === opts.where.id) ?? null : null),
    findOneBy: vi.fn(async (entity: unknown, where: any) => entity === TechnicianAssignment ? { technicianId: technician.id, isActive: true }
      : entity === OrderPartDeclaration ? (where.id === DECL ? decl : null) : null),
    count: vi.fn(async (_e: unknown, { where }: any) => where.partDeclarationId ? over.photos ?? 0 : 0),
    create: (_e: unknown, v: any) => v,
    save: vi.fn(async (_e: unknown, v: any) => { v.id = 'ev-' + stored.length; stored.push(v); return v; }),
    delete: vi.fn(),
  };
  const storage = { validate: vi.fn((f) => new OrderEvidenceStorage(null).validate(f)), upload: vi.fn(async () => 'cloudinary://evidence/x'), delete: vi.fn() };
  const service = Object.assign(Object.create(ServiceOrdersService.prototype), {
    dataSource: { manager, transaction: async (work: any) => work(manager) },
    orderRepo: { findOneBy: vi.fn(async () => order) },
    evidenceStorage: storage,
    configService: { getInt: vi.fn(async (_k: string, d: number) => d) },
    auditLogService: { logWithManager: vi.fn() },
  }) as ServiceOrdersService;
  return { service, manager, storage, stored, decl };
}

describe('part photos', () => {
  it('saves a photo against an approved part', async () => {
    const f = setup();
    await expect(f.service.uploadEvidence('order', { type: EvidenceType.PART_NEW, partDeclarationId: DECL }, technician, photo))
      .resolves.toMatchObject({ type: EvidenceType.PART_NEW, partDeclarationId: DECL });
  });

  it('needs the part the photo documents', async () => {
    const f = setup();
    await expect(f.service.uploadEvidence('order', { type: EvidenceType.PART_NEW }, technician, photo)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    expect(f.storage.upload).not.toHaveBeenCalled();
  });

  it('refuses a part id on any other kind of photo', async () => {
    const f = setup();
    await expect(f.service.uploadEvidence('order', { type: EvidenceType.AFTER, partDeclarationId: DECL }, technician, photo)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
  });

  it.each([PartDeclarationStatus.INSTALLED, PartDeclarationStatus.NOT_USED, PartDeclarationStatus.DECLARED])('is locked once the part is %s', async status => {
    const f = setup({ status });
    await expect(f.service.uploadEvidence('order', { type: EvidenceType.PART_OLD, partDeclarationId: DECL }, technician, photo)).rejects.toMatchObject({ status: 409, response: { code: 'PART_DECLARATION_LOCKED' } });
  });

  it('allows five photos per kind and refuses the sixth', async () => {
    await expect(setup({ photos: 4 }).service.uploadEvidence('order', { type: EvidenceType.PART_INSTALLED, partDeclarationId: DECL }, technician, photo)).resolves.toBeDefined();
    await expect(setup({ photos: 5 }).service.uploadEvidence('order', { type: EvidenceType.PART_INSTALLED, partDeclarationId: DECL }, technician, photo)).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
  });

  it('cannot be added after handover was requested', async () => {
    const f = setup({ completionRequestedAt: new Date() });
    await expect(f.service.uploadEvidence('order', { type: EvidenceType.PART_NEW, partDeclarationId: DECL }, technician, photo)).rejects.toMatchObject({ response: { code: 'ORDER_INVALID_TRANSITION' } });
  });

  it('cannot be deleted once the part is installed', async () => {
    const f = setup({ status: PartDeclarationStatus.INSTALLED });
    f.stored.push({ id: 'ev-1', serviceOrderId: 'order', type: EvidenceType.PART_NEW, partDeclarationId: DECL, mediaUrl: 'cloudinary://x' });
    await expect(f.service.deleteEvidence('order', 'ev-1', technician)).rejects.toMatchObject({ response: { code: 'PART_DECLARATION_LOCKED' } });
    expect(f.manager.delete).not.toHaveBeenCalled();
  });

  it('can be deleted while the part is approved', async () => {
    const f = setup();
    f.stored.push({ id: 'ev-1', serviceOrderId: 'order', type: EvidenceType.PART_NEW, partDeclarationId: DECL, mediaUrl: 'cloudinary://x' });
    await f.service.deleteEvidence('order', 'ev-1', technician);
    expect(f.manager.delete).toHaveBeenCalled();
  });
});
