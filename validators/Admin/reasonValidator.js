import { z } from 'zod';

// L-11 (audit 2026-12-03): admin free-text reasons were unbounded and end up in
// Booking.notes / refund records / logs. Bounded here; passthrough keeps every
// other field of the body (amount, idempotencyKey ...) for the controller.
export const adminReasonBodySchema = z.preprocess((v) => v ?? {}, z.object({
  reason: z.string().trim().max(500).optional(),
}).passthrough());

export const adminRefundBodySchema = z.preprocess((v) => v ?? {}, z.object({
  reason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().max(200).optional(),
}).passthrough());
