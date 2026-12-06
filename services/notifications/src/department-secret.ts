import { sign } from '../../../packages/shared/src/signature';

/** Must match simulators/src/departments.ts: both sides derive a department's secret from one master value. */
export const departmentSecretFor = (master: string, departmentId: string) => sign(`department:${departmentId}`, master);
