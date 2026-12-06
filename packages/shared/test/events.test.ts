import { describe, expect, it } from 'vitest';
import { createEvent, parsePayload, PoisonMessageError } from '../src/events';

const base = {
  applicantId: 'A1-0000001',
  appliedAt: 5,
  preferences: ['D01', 'D02', 'D03'] as [string, string, string],
  needsGroundFloor: false,
  needsScribe: true,
};
const profile = { fullName: 'Asha Rao', dateOfBirth: '2000-01-31', photoVersion: 1 };

describe('event versions: old and new shapes run side by side', () => {
  it('a version 1 message is read by a current consumer, which sees no profile', () => {
    const e = createEvent('registration', 'applicants.eligible', { applicants: [base] }, 't', 1);
    expect(e.version).toBe(1);
    const { applicants } = parsePayload('applicants.eligible', e);
    expect(applicants[0]).toEqual(base);
    expect('fullName' in applicants[0]!).toBe(false);
  });

  it('a version 2 message is read with its profile', () => {
    const e = createEvent('registration', 'applicants.eligible', { applicants: [{ ...base, ...profile }] });
    expect(e.version).toBe(2);
    expect(parsePayload('applicants.eligible', e).applicants[0]).toMatchObject(profile);
  });

  it('fields a newer producer adds are ignored, so an older reader of the same version does not break', () => {
    const e = createEvent('registration', 'applicants.eligible', { applicants: [{ ...base, ...profile, somethingNew: 42 } as never] });
    const read = parsePayload('applicants.eligible', e).applicants[0] as Record<string, unknown>;
    expect(read.applicantId).toBe(base.applicantId);
    expect('somethingNew' in read).toBe(false);
  });

  it('a version nobody knows is a poison message, never retried', () => {
    const e = { ...createEvent('registration', 'applicants.eligible', { applicants: [base] }), version: 3 };
    expect(() => parsePayload('applicants.eligible', e)).toThrow(PoisonMessageError);
  });

  it('a known version with a damaged payload is a poison message', () => {
    const e = createEvent('registration', 'applicants.eligible', { applicants: [{ ...base, ...profile, dateOfBirth: 'not a date' }] });
    expect(() => parsePayload('applicants.eligible', e)).toThrow(PoisonMessageError);
  });

  it('a message of another type cannot be mistaken for this one', () => {
    const e = createEvent('registration', 'applicants.eligible', { applicants: [base] }, 't', 1);
    expect(() => parsePayload('allocation.seats', e)).toThrow(PoisonMessageError);
  });
});
