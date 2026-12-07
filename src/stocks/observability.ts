import { auditEvent } from '../services/securityAudit';

/**
 * Stock-order telemetry.
 *
 * Every line is JSON with the order id and Solana signature when they exist, so
 * an order can be followed from quote to confirmation by id alone. Alerts also
 * go to the security audit trail, which is what the incident queue watches.
 */
type FieldValue = string | number | boolean | null | undefined;

function clean(fields: Record<string, FieldValue>): Record<string, FieldValue> {
  const output: Record<string, FieldValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

const ALERT_PREFIXES = ['stock.alert', 'stock.stuck', 'stock.reconcile.failed'];

export function stockLog(event: string, fields: Record<string, FieldValue> = {}): void {
  const line = JSON.stringify({
    scope: 'stocks',
    event,
    at: new Date().toISOString(),
    ...clean(fields),
  });
  if (ALERT_PREFIXES.some(prefix => event.startsWith(prefix))) console.warn(line);
  else console.info(line);
}

/** `detail` must stay identifier-shaped: the audit store rejects free text. */
function auditDetail(event: string, fields: Record<string, FieldValue>): string {
  const parts = [event];
  for (const key of ['orderId', 'signature', 'symbol', 'code']) {
    const value = fields[key];
    if (value !== undefined && value !== null) parts.push(String(value));
  }
  return parts.join(':').replace(/[^a-zA-Z0-9:._/-]/g, '-').slice(0, 160);
}

export async function stockAlert(
  event: string,
  detail: string,
  fields: Record<string, FieldValue> = {},
): Promise<void> {
  stockLog(event, { ...fields, detail });
  try {
    await auditEvent({
      source: 'chain',
      action: event,
      outcome: 'observed',
      severity: 'high',
      transactionHash:
        typeof fields.signature === 'string' ? fields.signature : undefined,
      actorId: typeof fields.userId === 'string' ? fields.userId : undefined,
      detail: auditDetail(event, fields),
    });
  } catch (error) {
    // The alert itself must never break an order path.
    console.warn(
      JSON.stringify({
        scope: 'stocks',
        event: 'stock.alert.delivery_failed',
        alert: event,
        reason: error instanceof Error ? error.name : 'Error',
      }),
    );
  }
}
