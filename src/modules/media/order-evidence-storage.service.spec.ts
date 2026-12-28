import { afterEach, describe, expect, it, vi } from 'vitest';
import { v2 as cloudinary } from 'cloudinary';
import { OrderEvidenceStorage } from './order-evidence-storage.service';

const mockUploadStream = vi.fn();
const mockDestroy = vi.fn();
const mockUrl = vi.fn();

const mockCloudinary = {
  uploader: {
    upload_stream: mockUploadStream,
    destroy: mockDestroy,
  },
  url: mockUrl,
} as any;

describe('Private order evidence storage boundary', () => {
  const service = new OrderEvidenceStorage(mockCloudinary);
  const serviceUnconfigured = new OrderEvidenceStorage(null);
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const file = { buffer: png, size: png.length, mimetype: 'image/png' };
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('rejects empty, oversized and forged image uploads', () => {
    for (const input of [undefined, { ...file, size: 11 * 1024 * 1024 }, { ...file, buffer: Buffer.from('<script>'), size: 8 }, { ...file, mimetype: 'image/svg+xml' }]) expect(() => service.validate(input)).toThrow();
    expect(() => service.validate(file)).not.toThrow();
  });

  it('takes the evidence size limit from the admin config, never above 10 MB (PO 23/12/2026)', () => {
    const big = { ...file, buffer: Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]), size: png.length + 3 * 1024 * 1024 };
    const withLimit = (mb: number) => new OrderEvidenceStorage(mockCloudinary, { peekInt: vi.fn(() => mb) } as any);
    expect(() => withLimit(2).validate(big)).toThrow('Chọn ảnh tối đa 2 MB.');
    expect(() => withLimit(5).validate(big)).not.toThrow();
    expect(withLimit(50).maxEvidenceMb()).toBe(10);
    expect(withLimit(0).maxEvidenceMb()).toBe(1);
    expect(new OrderEvidenceStorage(null).maxEvidenceMb()).toBe(10);
  });

  it('fails closed when Cloudinary is not configured', async () => {
    await expect(serviceUnconfigured.upload('order', 'owner', file)).rejects.toThrow('not configured');
  });

  it('uploads to Cloudinary and returns an opaque reference', async () => {
    mockUploadStream.mockImplementation((_opts: any, cb: any) => {
      const writable = new (require('stream').Writable)({
        write(_chunk: any, _encoding: any, callback: any) { callback(); },
      });
      writable.on('finish', () => cb(null, { secure_url: 'https://res.cloudinary.com/test/image/authenticated/fixhome/evidence/order/owner/uuid.png' }));
      return writable;
    });

    const ref = await service.upload('abcdef', '123456', file);
    expect(ref).toMatch(/^cloudinary:\/\/evidence\/fixhome\/evidence\/abcdef\/123456\//);
    expect(mockUploadStream).toHaveBeenCalledWith(
      expect.objectContaining({ resource_type: 'image', type: 'authenticated', overwrite: false }),
      expect.any(Function),
    );
  });

  it('issues a signed URL for valid references', async () => {
    const publicId = 'fixhome/evidence/order-1/owner-1/abc-def';
    const reference = `cloudinary://evidence/${publicId}`;
    mockUrl.mockReturnValue('https://res.cloudinary.com/signed');

    const url = await service.signedUrl(reference);
    expect(url).toBe('https://res.cloudinary.com/signed');
    expect(mockUrl).toHaveBeenCalledWith(publicId, expect.objectContaining({
      type: 'authenticated',
      sign_url: true,
      resource_type: 'image',
      secure: true,
    }));
  });

  it('rejects legacy Supabase references', async () => {
    await expect(service.signedUrl('storage://evidence/a/b/c')).rejects.toThrow('Legacy evidence');
  });

  it.each([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']])(
    'issues authenticated %s URLs with a signed five-minute expiry', async (mimeType, format) => {
      const privateDownload = (publicId: string, extension: string, options: Parameters<typeof cloudinary.utils.private_download_url>[2]) => {
        const fixtureOptions = { ...options, cloud_name: 'fixture', api_key: 'test-key', api_secret: 'test-secret' };
        return cloudinary.utils.private_download_url(publicId, extension, fixtureOptions);
      };
      const storage = new OrderEvidenceStorage({ utils: { private_download_url: privateDownload } } as any);
      const reference = 'cloudinary://evidence/fixhome/evidence/order/owner/photo';
      const now = vi.spyOn(Date, 'now').mockReturnValue(1797057900000);
      const url = new URL(await storage.expiringPhotoUrl(reference, mimeType));
      expect(url.protocol).toBe('https:');
      expect(url.pathname).toBe('/v1_1/fixture/image/download');
      expect(url.searchParams.get('expires_at')).toBe('1797058200');
      expect(url.searchParams.get('type')).toBe('authenticated');
      expect(url.searchParams.get('format')).toBe(format);
      expect(url.searchParams.get('attachment')).not.toBe('true');
      expect(url.searchParams.get('signature')).toBeTruthy();
      now.mockReturnValue(1797057901000);
      const renewed = new URL(await storage.expiringPhotoUrl(reference, mimeType));
      expect(renewed.searchParams.get('expires_at')).toBe('1797058201');
      expect(renewed.searchParams.get('signature')).not.toBe(url.searchParams.get('signature'));
    },
  );

  it('omits expiring photo URLs when format or private storage metadata is absent', async () => {
    const reference = 'cloudinary://evidence/fixhome/evidence/order/owner/photo';
    await expect(serviceUnconfigured.expiringPhotoUrl(reference, null)).resolves.toBe('');
    await expect(serviceUnconfigured.expiringPhotoUrl(reference, 'image/svg+xml')).resolves.toBe('');
    await expect(serviceUnconfigured.expiringPhotoUrl('storage://legacy', 'image/png')).resolves.toBe('');
  });

  it('rejects invalid references', async () => {
    await expect(service.signedUrl('https://untrusted.test/fake.png')).rejects.toThrow();
    await expect(service.signedUrl('cloudinary://evidence/../../../secret')).rejects.toThrow();
  });

  it('deletes from Cloudinary for valid references', async () => {
    const publicId = 'fixhome/evidence/order-1/owner-1/abc-def';
    mockDestroy.mockResolvedValue({ result: 'ok' });
    await service.delete(`cloudinary://evidence/${publicId}`);
    expect(mockDestroy).toHaveBeenCalledWith(publicId, { resource_type: 'image', type: 'authenticated' });
  });

  it('silently skips non-matching references on delete', async () => {
    await service.delete('storage://evidence/old-ref');
    expect(mockDestroy).not.toHaveBeenCalled();
  });
});
