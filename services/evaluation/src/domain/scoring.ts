/**
 * Scoring and normalisation. Pure functions: no clock, no database.
 *
 * Marks are kept in quarters (an integer) so that -0.25 per wrong answer never
 * suffers floating point drift: correct +4, wrong -1, blank 0, dropped +4.
 */
export const QUESTIONS = 150;
export const CORRECT_Q = 4;
export const WRONG_Q = -1;
export const DROPPED = '!';
export const NORMALISATION_VERSION = 'norm-1';

/**
 * An answer key is 150 entries. Each entry is the accepted answers as letters
 * ("B", or "AC" when two answers are correct), or "!" when the question is dropped.
 */
export type AnswerKeyAnswers = readonly string[];

/** A sheet is 150 characters: the marked option "A"-"D", or "-" for blank. */
export type SheetAnswers = string;

export interface Score {
  quarters: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
}

export function validateKey(key: AnswerKeyAnswers): string | undefined {
  if (key.length !== QUESTIONS) return `A key needs ${QUESTIONS} entries, got ${key.length}`;
  for (const [i, entry] of key.entries()) {
    if (entry !== DROPPED && !/^[A-D]{1,4}$/.test(entry)) return `Question ${i + 1}: "${entry}" is not valid`;
  }
  return undefined;
}

export function validateSheet(answers: string): string | undefined {
  if (!new RegExp(`^[A-D-]{${QUESTIONS}}$`).test(answers)) return `A sheet needs ${QUESTIONS} characters from A-D and "-"`;
  return undefined;
}

/** Marks for one question, in quarters. */
export function questionQuarters(answer: string, accepted: string): number {
  if (accepted === DROPPED) return CORRECT_Q;
  if (answer === '-') return 0;
  return accepted.includes(answer) ? CORRECT_Q : WRONG_Q;
}

export function scoreSheet(answers: SheetAnswers, key: AnswerKeyAnswers): Score {
  const score: Score = { quarters: 0, correct: 0, wrong: 0, blank: 0, dropped: 0 };
  for (let i = 0; i < QUESTIONS; i += 1) {
    const accepted = key[i]!;
    const answer = answers[i]!;
    score.quarters += questionQuarters(answer, accepted);
    if (accepted === DROPPED) score.dropped += 1;
    else if (answer === '-') score.blank += 1;
    else if (accepted.includes(answer)) score.correct += 1;
    else score.wrong += 1;
  }
  return score;
}

export interface QuestionChange {
  question: number;
  answer: string;
  before: string;
  after: string;
  /** Change in this candidate's marks, in quarters. */
  deltaQuarters: number;
  why: string;
}

/** Why a candidate's marks differ between two keys. Empty when the keys score them the same. */
export function explainKeyChange(answers: SheetAnswers, before: AnswerKeyAnswers, after: AnswerKeyAnswers): QuestionChange[] {
  const changes: QuestionChange[] = [];
  for (let i = 0; i < QUESTIONS; i += 1) {
    const b = before[i]!;
    const a = after[i]!;
    if (b === a) continue;
    const delta = questionQuarters(answers[i]!, a) - questionQuarters(answers[i]!, b);
    if (delta === 0) continue;
    changes.push({
      question: i + 1,
      answer: answers[i]!,
      before: b,
      after: a,
      deltaQuarters: delta,
      why:
        a === DROPPED
          ? 'Question dropped: everyone receives the mark'
          : b === DROPPED
            ? 'Question restored to the paper'
            : `Accepted answer changed from ${b} to ${a}`,
    });
  }
  return changes;
}

export interface Group {
  n: number;
  sumQ: bigint;
  sumSqQ: bigint;
}

export const emptyGroup = (): Group => ({ n: 0, sumQ: 0n, sumSqQ: 0n });

export function addToGroup(group: Group, quarters: number) {
  group.n += 1;
  group.sumQ += BigInt(quarters);
  group.sumSqQ += BigInt(quarters) * BigInt(quarters);
}

export interface Stats {
  n: number;
  /** In marks, not quarters. */
  mean: number;
  /** Population standard deviation, in marks. */
  sd: number;
}

/**
 * Population mean and standard deviation. The variance numerator
 * n*sum(x^2) - sum(x)^2 is computed exactly with integers.
 */
export function statsOf(group: Group): Stats {
  if (group.n === 0) return { n: 0, mean: 0, sd: 0 };
  const n = BigInt(group.n);
  const numerator = n * group.sumSqQ - group.sumQ * group.sumQ;
  const sdQuarters = Math.sqrt(Number(numerator)) / group.n;
  return { n: group.n, mean: Number(group.sumQ) / group.n / 4, sd: sdQuarters / 4 };
}

/** Rounds to 2 decimals, halves away from zero, as whole hundredths. */
export function roundCenti(value: number): number {
  const scaled = Math.abs(value) * 100 + 1e-7;
  return Math.sign(value) * Math.floor(scaled + 0.5);
}

/**
 * normalised = (raw - shift mean) / shift sd * overall sd + overall mean, to 2 decimals.
 * If a shift has no spread (everyone equal) the formula divides by zero; we then
 * place everyone at the overall mean. Returned as whole hundredths of a mark.
 */
export function normaliseCenti(rawQuarters: number, shift: Stats, overall: Stats): number {
  const raw = rawQuarters / 4;
  if (shift.sd === 0) return roundCenti(overall.mean);
  return roundCenti(((raw - shift.mean) / shift.sd) * overall.sd + overall.mean);
}

export interface MeritInput {
  applicantId: string;
  normalisedCenti: number;
  wrong: number;
  dateOfBirth: string;
}

/**
 * Merit order: higher normalised marks, then fewer wrong answers, then earlier
 * date of birth. Applicant ID only makes the order total and repeatable.
 */
export function compareMerit(a: MeritInput, b: MeritInput): number {
  // Plain code-point comparison, which is what the database's "C" collation does too.
  const text = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return (
    b.normalisedCenti - a.normalisedCenti ||
    a.wrong - b.wrong ||
    text(a.dateOfBirth, b.dateOfBirth) ||
    text(a.applicantId, b.applicantId)
  );
}
