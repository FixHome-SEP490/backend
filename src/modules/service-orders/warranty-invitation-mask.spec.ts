import { describe, expect, it } from 'vitest';
import { invitationArea } from './warranty-claim-read.service';

describe('warranty invitation before acceptance (bug 441)', () => {
  it('keeps only the ward and the province of the address', () => {
    expect(invitationArea('Đường Nội Bộ Chung Cư Cổng 1, Phường Dĩ An, Thành phố Hồ Chí Minh')).toBe('Phường Dĩ An, Thành phố Hồ Chí Minh');
    expect(invitationArea('Phường Đông Hòa')).toBe('Phường Đông Hòa');
    expect(invitationArea(null)).toBe('');
  });
});
