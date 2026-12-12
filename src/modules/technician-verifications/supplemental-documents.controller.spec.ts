import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import {
  AdminSupplementalDocumentsController,
  OwnerSupplementalDocumentsController,
} from './supplemental-documents.controller';

const verificationId = '33333333-3333-4333-8333-333333333333';
const actor = { id: '11111111-1111-4111-8111-111111111111', role: Role.SERVICE_MANAGER };
const document = { id: '55555555-5555-4555-8555-555555555555', verificationId, source: 'SM_SUPPLEMENT' };

function responseMock() {
  const response: any = {
    status: vi.fn(),
    json: vi.fn(),
    setHeader: vi.fn(),
    send: vi.fn(),
  };
  response.status.mockReturnValue(response);
  return response;
}

describe('Supplemental document controllers', () => {
  it('returns 201 for a new append and 200 for an idempotent replay with the standard success envelope', async () => {
    const service = { create: vi.fn()
      .mockResolvedValueOnce({ data: document, replayed: false })
      .mockResolvedValueOnce({ data: document, replayed: true }) };
    const controller = new AdminSupplementalDocumentsController(service as never);
    const response = responseMock();

    await controller.create(verificationId, actor, { requestId: 'r', category: 'other' } as never, {} as never, response);
    expect(response.status).toHaveBeenLastCalledWith(201);
    expect(response.json).toHaveBeenLastCalledWith({ success: true, statusCode: 201, message: 'Success', data: document });

    await controller.create(verificationId, actor, { requestId: 'r', category: 'other' } as never, {} as never, response);
    expect(response.status).toHaveBeenLastCalledWith(200);
    expect(response.json).toHaveBeenLastCalledWith({ success: true, statusCode: 200, message: 'Success', data: document });
  });

  it('keeps Admin read-only and the owner routes technician-only', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AdminSupplementalDocumentsController)).toEqual([Role.ADMIN, Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(ROLES_KEY, AdminSupplementalDocumentsController.prototype.create)).toEqual([Role.SERVICE_MANAGER]);
    expect(Reflect.getMetadata(ROLES_KEY, OwnerSupplementalDocumentsController)).toEqual([Role.TECHNICIAN]);
  });

  it('documents paginated list metadata and private binary content in OpenAPI', () => {
    const responses = (method: Function) => Reflect.getMetadata('swagger/apiResponse', method) as Record<string, any>;
    expect(responses(AdminSupplementalDocumentsController.prototype.list)['200']).toMatchObject({
      isArray: true,
      description: expect.stringContaining('pagination metadata'),
    });
    expect(responses(OwnerSupplementalDocumentsController.prototype.list)['200']).toMatchObject({
      isArray: true,
      description: expect.stringContaining('pagination metadata'),
    });
    for (const method of [
      AdminSupplementalDocumentsController.prototype.content,
      OwnerSupplementalDocumentsController.prototype.content,
    ]) {
      expect(responses(method)['200'].content).toEqual({
        'image/jpeg': { schema: { type: 'string', format: 'binary' } },
        'image/png': { schema: { type: 'string', format: 'binary' } },
        'application/pdf': { schema: { type: 'string', format: 'binary' } },
      });
    }
  });

  it('streams private bytes with safe headers and strips an invalid stored filename', async () => {
    const service = { contentForStaff: vi.fn().mockResolvedValue({
      buffer: Buffer.from('synthetic'), mimeType: 'application/pdf', fileName: 'bad"\r\nX-Injected: yes.pdf',
    }) };
    const controller = new AdminSupplementalDocumentsController(service as never);
    const response = responseMock();
    await controller.content(verificationId, document.id, actor, response);

    expect(response.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(response.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(response.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="supplement"');
    expect(response.send).toHaveBeenCalledWith(Buffer.from('synthetic'));
  });
});
