import { ParticipantProfile, Work } from '../types/prakerin';

export function slugifyParticipantName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80);
}

export function findProfileForMemberName(
  memberName: string,
  profiles: ParticipantProfile[]
): ParticipantProfile | undefined {
  const normalized = memberName.trim().toLowerCase();
  if (!normalized) return undefined;
  return profiles.find((p) => p.fullName.trim().toLowerCase() === normalized);
}

export function getWorksForProfile(
  profile: ParticipantProfile,
  works: Work[]
): Work[] {
  const targetName = profile.fullName.trim().toLowerCase();
  return works.filter(
    (w) =>
      w.submittedByUserId === profile.uid ||
      w.members.some((m) => m.name.trim().toLowerCase() === targetName)
  );
}

export const MOCK_PARTICIPANT_PROFILES: ParticipantProfile[] = [];
