import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { WarrantyEvidenceType } from '../../../shared/enums';

/** Private field-proof photo (check-in face, before, after) attached to a warranty visit. */
@Entity('warranty_visit_evidences')
@Index('ix_warranty_visit_evidences_visit_type', ['warrantyVisitId', 'type'])
export class WarrantyVisitEvidence extends BaseEntity {
  @Column({ name: 'warranty_visit_id', type: 'uuid' })
  warrantyVisitId: string;

  @Column({ name: 'uploader_id', type: 'uuid' })
  uploaderId: string;

  @Column({ type: 'enum', enum: WarrantyEvidenceType, enumName: 'warranty_evidence_type_enum' })
  type: WarrantyEvidenceType;

  @Column({ name: 'media_url', type: 'varchar' })
  mediaUrl: string;

  @Column({ name: 'mime_type', type: 'varchar', length: 100, nullable: true })
  mimeType?: string | null;

  @Column({ name: 'file_size', type: 'int', nullable: true })
  fileSize?: number | null;

  @Column({ type: 'text', nullable: true })
  note?: string | null;

  @Column({ name: 'captured_at', type: 'timestamptz', nullable: true })
  capturedAt?: Date | null;
}
