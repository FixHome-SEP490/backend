import { MigrationInterface, QueryRunner } from 'typeorm';
import { resolveServiceArea } from '../../shared/utils/administrative-areas';

/** Technicians registered before onboarding mirrored their address get a default `addresses` row from the profile. */
export class BackfillTechnicianDefaultAddress1795800000000 implements MigrationInterface {
  name = 'BackfillTechnicianDefaultAddress1795800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const rows: { user_id: string; full_address: string; latitude: string; longitude: string; province_code: string; district_code: string }[] = await queryRunner.query(`
      SELECT tp.user_id, tp.full_address, tp.latitude, tp.longitude, sa.province_code, sa.district_code
      FROM technician_profiles tp
      JOIN LATERAL (SELECT province_code, district_code FROM technician_service_areas WHERE technician_id = tp.id ORDER BY created_at LIMIT 1) sa ON true
      WHERE tp.full_address IS NOT NULL AND tp.latitude IS NOT NULL AND tp.longitude IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM addresses a WHERE a.user_id = tp.user_id AND a.is_default)`);
    for (const r of rows) {
      const a = resolveServiceArea({ provinceCode: r.province_code, districtCode: r.district_code });
      await queryRunner.query(
        `INSERT INTO addresses (user_id, line1, province, district, province_code, district_code, lat, lng, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)`,
        [r.user_id, r.full_address, a.provinceName, a.districtName, a.provinceCode, a.districtCode, r.latitude, r.longitude],
      );
    }
  }

  public async down(): Promise<void> {
    // Data backfill; nothing to undo safely.
  }
}
