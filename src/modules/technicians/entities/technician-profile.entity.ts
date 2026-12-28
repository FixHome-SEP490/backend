// src/modules/technicians/entities/technician-profile.entity.ts
import {
  Entity,
  Column,
  OneToOne,
  JoinColumn,
  OneToMany,
  Index,
} from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { User } from '../../users/entities/user.entity';
import { VerificationStatus, OnboardingStatus } from '../../../shared/enums';
import { TechnicianSkill } from './technician-skill.entity';
import { TechnicianServiceArea } from './technician-service-area.entity';
import { TechnicianSchedule } from './technician-schedule.entity';
import { TechnicianTimeOff } from './technician-time-off.entity';

export type ProfileReviewMode = 'online' | 'in_person';

@Entity('technician_profiles')
@Index('idx_technician_profiles_user_id', ['userId'], { unique: true })
export class TechnicianProfile extends BaseEntity {
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @OneToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({
    name: 'verification_status',
    type: 'enum',
    enum: VerificationStatus,
    default: VerificationStatus.PENDING,
  })
  verificationStatus: VerificationStatus;

  @Column({ name: 'years_experience', type: 'int', default: 0 })
  yearsExperience: number;

  @Column({ name: 'personal_declaration_at', type: 'timestamptz', nullable: true })
  personalDeclarationAt?: Date | null;

  @Column({ name: 'personal_declaration_version', type: 'varchar', length: 32, nullable: true })
  personalDeclarationVersion?: string | null;

  @Column({ name: 'declaration_at', type: 'timestamptz', nullable: true })
  declarationAt?: Date | null;

  @Column({ name: 'declaration_version', type: 'varchar', length: 32, nullable: true })
  declarationVersion?: string | null;

  @Column({ type: 'text', nullable: true })
  bio?: string | null;

  @Column({
    name: 'average_rating',
    type: 'decimal',
    precision: 3,
    scale: 2,
    default: 0,
  })
  averageRating: number;

  @Column({ name: 'rating_count', type: 'int', default: 0 })
  ratingCount: number;

  @Column({ name: 'reliability_score', type: 'int', default: 100 })
  reliabilityScore: number;

  @Column({
    name: 'work_suspended_until',
    type: 'timestamptz',
    nullable: true,
  })
  workSuspendedUntil?: Date | null;

  /** PO 22/12/2026: no new jobs until then (an unjustified warranty decline). Warranty claims still reach the technician. */
  @Column({ name: 'new_job_banned_until', type: 'timestamptz', nullable: true })
  newJobBannedUntil?: Date | null;

  @Column({
    name: 'priority_boost_until',
    type: 'timestamptz',
    nullable: true,
  })
  priorityBoostUntil?: Date | null;

  /** Labor warranty the technician gives by default when a service has none of its own (PO 10/10/2026). */
  @Column({ name: 'default_labor_warranty_days', type: 'int', nullable: true })
  defaultLaborWarrantyDays?: number | null;

  /** "Tự nhận việc" (PO 10/10/2026): invitations that reach this technician are accepted for them. */
  @Column({ name: 'auto_accept_invitations', type: 'boolean', default: false })
  autoAcceptInvitations: boolean;

  @Column({ name: 'is_available', type: 'boolean', default: true })
  isAvailable: boolean;

  @Column({ name: 'service_radius_km', type: 'decimal', precision: 5, scale: 1, default: 10 })
  serviceRadiusKm: number;

  // ── Onboarding tracking ──────────────────────────────────────────────

  @Column({
    name: 'onboarding_status',
    type: 'varchar',
    length: 20,
    default: OnboardingStatus.NOT_STARTED,
  })
  onboardingStatus: OnboardingStatus;

  /** Lúc admin xác nhận danh tính (KYC); từ đây thợ được mời lên trụ sở. Chưa phải duyệt hồ sơ. */
  @Column({ name: 'identity_verified_at', type: 'timestamptz', nullable: true })
  identityVerifiedAt?: Date | null;

  @Column({ name: 'profile_review_rejection_reason', type: 'text', nullable: true })
  profileReviewRejectionReason?: string | null;

  /** Current profile-review attempt; NULL keeps legacy review history in its original bucket. */
  @Column({ name: 'review_attempt_id', type: 'uuid', nullable: true })
  reviewAttemptId?: string | null;

  /** Explicit path for the current profile-review attempt. NULL means legacy in-person flow. */
  @Column({ name: 'review_mode', type: 'varchar', length: 16, nullable: true })
  reviewMode?: ProfileReviewMode | null;

  /** Changes whenever current review context changes; used with the KYC ID for optimistic freshness. */
  @Column({ name: 'review_revision', type: 'int', default: 0 })
  reviewRevision: number;

  /** 1-5 representing the current wizard step. */
  @Column({ name: 'onboarding_step', type: 'int', default: 1 })
  onboardingStep: number;

  @Column({ name: 'full_address', type: 'text', nullable: true })
  fullAddress?: string | null;

  @Column({ name: 'latitude', type: 'decimal', precision: 10, scale: 7, nullable: true })
  latitude?: number | null;

  @Column({ name: 'longitude', type: 'decimal', precision: 10, scale: 7, nullable: true })
  longitude?: number | null;

  /** Last GPS position the app sent, for urgent bookings nearby (PO 08/10/2026). */
  @Column({ name: 'last_lat', type: 'decimal', precision: 10, scale: 7, nullable: true })
  lastLat?: number | null;

  @Column({ name: 'last_lng', type: 'decimal', precision: 10, scale: 7, nullable: true })
  lastLng?: number | null;

  @Column({ name: 'last_location_at', type: 'timestamptz', nullable: true })
  lastLocationAt?: Date | null;

  // ── Relations ────────────────────────────────────────────────────────

  @OneToMany(() => TechnicianSkill, (skill) => skill.technician)
  skills: TechnicianSkill[];

  @OneToMany(() => TechnicianServiceArea, (area) => area.technician)
  serviceAreas: TechnicianServiceArea[];

  @OneToMany(() => TechnicianSchedule, (schedule) => schedule.technician)
  schedules: TechnicianSchedule[];

  @OneToMany(() => TechnicianTimeOff, (timeOff) => timeOff.technician)
  timeOffs: TechnicianTimeOff[];
}
