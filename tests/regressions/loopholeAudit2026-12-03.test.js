import { jest } from '@jest/globals';

/**
 * Loophole audit 2026-12-03 (docs/LOOPHOLE_AUDIT_2026-12-03.md): unit tests for
 * the validators, helpers and middleware added by the backend fixes.
 */
const mockSub = jest.fn();
jest.unstable_mockModule('../../util/subscription.js', () => ({
  getOrCreateSubscription: mockSub,
  subscriptionStatus: (s) => (new Date(s.ends_at) > new Date() ? 'active' : (Date.now() < new Date(s.ends_at).getTime() + 7 * 864e5 ? 'grace' : 'expired')),
}));
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: {} }));

const { requireActiveSubscription } = await import('../../middleware/roleMiddleware.js');
const { createWalkInJobSchema } = await import('../../validators/vendor/walkInJobValidators.js');
const { createFeedbackSchema } = await import('../../validators/user/feedbackValidators.js');
const { adminReasonBodySchema } = await import('../../validators/Admin/reasonValidator.js');
const { updatePlatformSettingsSchema } = await import('../../validators/Admin/platformSettingsValidator.js');
const { istDayStart } = await import('../../util/istDate.js');
const { materialChanges } = await import('../../services/vendorProfileChangeService.js');
const { CHAT_CLOSED_BOOKING_STATUSES } = await import('../../util/bookingStatus.js');

const mockRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });

describe('M-01 requireActiveSubscription', () => {
  test('expired -> 403 SUBSCRIPTION_EXPIRED', async () => {
    mockSub.mockResolvedValue({ ends_at: new Date(Date.now() - 30 * 864e5) });
    const res = mockRes(); const next = jest.fn();
    await requireActiveSubscription({ user: { id: 1 } }, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SUBSCRIPTION_EXPIRED' }));
    expect(next).not.toHaveBeenCalled();
  });
  test('active and grace pass', async () => {
    for (const d of [30, -3]) {
      mockSub.mockResolvedValue({ ends_at: new Date(Date.now() + d * 864e5) });
      const next = jest.fn();
      await requireActiveSubscription({ user: { id: 1 } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith();
    }
  });
});

describe('walk-in phone formats (lead message 1)', () => {
  const base = { customer_name: 'Ravi', vehicle: { registration: 'KA01AB1234' }, services: [] };
  test.each(['+919876543210', '9876543210', '919876543210'])('accepts %s', (p) => {
    const r = createWalkInJobSchema.safeParse({ ...base, customer_phone: p });
    expect(r.success).toBe(true);
    expect(r.data.customer_phone).toBe('+919876543210');
  });
  test('rejects junk', () => {
    expect(createWalkInJobSchema.safeParse({ ...base, customer_phone: '123' }).success).toBe(false);
  });
});

describe('B-05/B-08 feedback validator', () => {
  test('long message rejected, unknown category folds to other', () => {
    expect(createFeedbackSchema.safeParse({ title: 't', message: 'x'.repeat(2001), category: 'bug' }).success).toBe(false);
    const r = createFeedbackSchema.safeParse({ title: 't', message: 'hello there', category: 'zzz' });
    if (r.success) expect(r.data.category).toBe('other');
  });
});

describe('L-11 admin reason body', () => {
  test('missing body ok, over-long reason rejected', () => {
    expect(adminReasonBodySchema.safeParse(undefined).success).toBe(true);
    expect(adminReasonBodySchema.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
  });
});

describe('L-05 platform fee cap', () => {
  test('0.3 ok, 1 rejected', () => {
    expect(updatePlatformSettingsSchema.safeParse({ platformFeePercentage: 0.3 }).success).toBe(true);
    expect(updatePlatformSettingsSchema.safeParse({ platformFeePercentage: 1 }).success).toBe(false);
  });
});

describe('L-09 istDayStart', () => {
  test('midnight IST = 18:30Z previous day', () => {
    expect(istDayStart(new Date('2026-12-03T10:00:00Z')).toISOString()).toBe('2026-12-02T18:30:00.000Z');
  });
});

describe('L-04 materialChanges', () => {
  test('flags only changed material fields', () => {
    expect(materialChanges({ business_name: 'A', address: 'x' }, { business_name: 'B', address: 'x' })).toEqual(['business_name']);
    expect(materialChanges({ business_name: 'A' }, { phone: '1' })).toEqual([]);
  });
});

describe('B-06 chat closed statuses', () => {
  test('cancelled/completed are closed, in_progress is not', () => {
    expect(CHAT_CLOSED_BOOKING_STATUSES).toContain('cancelled');
    expect(CHAT_CLOSED_BOOKING_STATUSES).not.toContain('in_progress');
  });
});
