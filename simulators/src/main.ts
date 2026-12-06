import { env, envInt } from '../../packages/shared/src/config';
import { createLogger } from '../../packages/shared/src/logger';
import { createPaymentGateway } from './payment-gateway';
import { createDepartments } from './departments';
import { createScanningHub } from './scanning-hub';
import { createMessagingVendor } from './vendors';

const name = process.argv[2];
const log = createLogger(`simulator-${name}`);

if (name === 'payment-gateway') {
  const callbackUrl = env('CALLBACK_URL');
  const { app } = createPaymentGateway({
    secret: env('GATEWAY_SECRET'),
    callbackUrl: () => callbackUrl,
    operatorToken: env('OPERATOR_TOKEN'),
  });
  const port = envInt('PORT', 4001);
  app.listen(port, () => log.info({ port }, 'payment gateway simulator listening'));
} else if (name === 'scanning-hub') {
  // The hub logs in like any other client, with the demo hub account.
  let cached: { token: string; at: number } | undefined;
  const token = async () => {
    if (cached && Date.now() - cached.at < 3_600_000) return cached.token;
    const response = await fetch(`${env('REGISTRATION_URL')}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'hub', password: env('DEMO_PASSWORD') }),
    });
    if (!response.ok) throw new Error(`hub login failed: ${response.status}`);
    cached = { token: ((await response.json()) as { token: string }).token, at: Date.now() };
    return cached.token;
  };
  const { app } = createScanningHub({ evaluationUrl: () => env('EVALUATION_URL'), token, operatorToken: env('OPERATOR_TOKEN') });
  const port = envInt('PORT', 4002);
  app.listen(port, () => log.info({ port }, 'scanning hub simulator listening'));
} else if (name === 'sms' || name === 'whatsapp') {
  const { app } = createMessagingVendor({
    kind: name,
    receiptUrl: () => env('RECEIPT_URL'),
    secret: env('VENDOR_SECRET'),
    operatorToken: env('OPERATOR_TOKEN'),
  });
  const port = envInt('PORT', name === 'sms' ? 4003 : 4004);
  app.listen(port, () => log.info({ port }, `${name} vendor simulator listening`));
} else if (name === 'departments') {
  const { app } = createDepartments({ master: env('DEPARTMENT_SECRET_MASTER'), operatorToken: env('OPERATOR_TOKEN') });
  const port = envInt('PORT', 4005);
  app.listen(port, () => log.info({ port }, 'department simulator listening'));
} else {
  throw new Error(`Unknown simulator ${name}`);
}
