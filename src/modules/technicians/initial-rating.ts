import { AccountStatus, OnboardingStatus, VerificationStatus } from '../../shared/enums';

/** Presentation only. Never use this value for matching, sorting or review aggregates. */
export function initialRating(profile: {
  ratingCount?: number;
  verificationStatus?: string;
  onboardingStatus?: string;
} | null | undefined, user?: { isActive?: boolean; status?: string } | null): number | null {
  return profile && Number(profile.ratingCount) === 0
    && profile.verificationStatus === VerificationStatus.VERIFIED
    && profile.onboardingStatus === OnboardingStatus.APPROVED
    && user?.isActive === true && user.status === AccountStatus.ACTIVE ? 5 : null;
}
