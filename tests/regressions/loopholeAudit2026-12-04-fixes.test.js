import { jest } from '@jest/globals';

/**
 * Loophole audit 2026-12-03, second pass (fixes made 2026-12-04):
 * M-05, M-11, M-12, M-13, L-20. Style follows loopholeAudit2026-12-03.test.js.
 */
const mockPrisma = {
  booking: { findUnique: jest.fn() },
  payment: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  webhookEvent: { create: jest.fn(), delete: jest.fn() },
  platformSettings: { findFirst: jest.fn() },
  refund: { findFirst: jest.fn() },
  vendorProfile: { findUnique: jest.fn() },
  user: { findMany: jest.fn(), count: jest.fn() },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(),
};
const rz = { orders: { fetch: jest.fn() }, payments: { fetch: jest.fn() } };
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const addPayoutJob = jest.fn();
const recordCaptured = jest.fn();

jest.unstable_mockModule('../../util/prisma.js', () => ({ default: mockPrisma }));
jest.unstable_mockModule('razorpay', () => ({ default: jest.fn().mockImplementation(() => rz) }));
jest.unstable_mockModule('../../util/logger.js', () => ({ default: mockLogger }));
jest.unstable_mockModule('../../queues/payoutQueue.js', () => ({ addPayoutJob }));
jest.unstable_mockModule('../../util/notificationHelper.js', () => ({ createNotification: jest.fn() }));
jest.unstable_mockModule('../../util/webhookVerification.js', () => ({ verifyRazorpayWebhook: jest.fn().mockReturnValue(true) }));
jest.unstable_mockModule('../../util/cloudinary.js', () => ({ signPrivateUrl: (u) => u }));

process.env.RAZORPAY_WEBHOOK_SECRET = 'a_real_configured_secret';

const { recordCapturedPaymentFromWebhook } = await import('../../services/paymentService.js');
const { claimAndQueuePayout } = await import('../../services/payoutService.js');
const { billExceedsMax, buildBillLines, MAX_BILL_AMOUNT_RUPEES } = await import('../../util/billMath.js');
const { getVendorMetrics } = await import('../../controllers/Admin/vendorController.js');

const mockRes = () => { const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  mockPrisma.payment.findUnique.mockResolvedValue(null);
});

describe('M-05 webhook bookingId hint must be confirmed by the gateway order', () => {
  const call = () => recordCapturedPaymentFromWebhook({
    orderId: 'order_1', paymentId: 'pay_1', amountPaise: 100000, bookingIdHint: '1', notes: { bookingId: '1' },
  });
  test('order notes name a different booking -> ignored, booking never loaded', async () => {
    rz.orders.fetch.mockResolvedValue({ id: 'order_1', notes: { bookingId: '99' } });
    expect(await call()).toEqual({ created: false, unresolved: true });
    expect(mockPrisma.booking.findUnique).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring bookingId hint'));
  });
  test('order has no bookingId note -> ignored', async () => {
    rz.orders.fetch.mockResolvedValue({ id: 'order_1', notes: {} });
    expect(await call()).toMatchObject({ unresolved: true });
    expect(mockPrisma.booking.findUnique).not.toHaveBeenCalled();
  });
  test('order cannot be fetched -> payment notes alone are not trusted', async () => {
    rz.orders.fetch.mockRejectedValue(new Error('network'));
    expect(await call()).toMatchObject({ unresolved: true });
    expect(mockPrisma.booking.findUnique).not.toHaveBeenCalled();
  });
  test('order confirms the same booking -> the booking is looked up', async () => {
    rz.orders.fetch.mockResolvedValue({ id: 'order_1', notes: { bookingId: '1' } });
    mockPrisma.booking.findUnique.mockResolvedValue(null); // stops after the lookup
    expect(await call()).toMatchObject({ unresolved: true });
    expect(mockPrisma.booking.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1 } }));
  });
});

describe('M-12 webhook dedupe fallback key includes the entity status', () => {
  let handleRazorpayWebhook;
  beforeAll(async () => {
    jest.unstable_mockModule('../../services/paymentService.js', () => ({
      verifyAndRecordPayment: jest.fn(), recordCapturedPaymentFromWebhook: recordCaptured, PaymentError: class extends Error {},
    }));
    ({ handleRazorpayWebhook } = await import('../../controllers/user/paymentController.js'));
  });
  const send = async (status) => {
    mockPrisma.webhookEvent.create.mockResolvedValue({});
    recordCaptured.mockResolvedValue({ created: false });
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    await handleRazorpayWebhook({
      headers: {},
      body: { event: 'payment.captured', created_at: 1700000000, payload: { payment: { entity: { id: 'pay_1', order_id: 'o', amount: 1, status, notes: {} } } } },
    }, mockRes());
    return mockPrisma.webhookEvent.create.mock.calls.at(-1)[0].data.eventId;
  };
  test('failed and captured for the same payment/second get different keys', async () => {
    const failedKey = await send('failed');
    const capturedKey = await send('captured');
    expect(failedKey).not.toBe(capturedKey);
    expect(failedKey).toContain('failed');
    expect(capturedKey).toContain('captured');
  });
  test('the same event redelivered still collapses to one key', async () => {
    expect(await send('captured')).toBe(await send('captured'));
  });
  test('Razorpay delivery-id header, when present, is still preferred', async () => {
    mockPrisma.webhookEvent.create.mockResolvedValue({});
    await handleRazorpayWebhook({
      headers: { 'x-razorpay-event-id': 'evt_9' },
      body: { event: 'payment.failed', payload: { payment: { entity: { id: 'p', status: 'failed' } } } },
    }, mockRes());
    expect(mockPrisma.webhookEvent.create.mock.calls.at(-1)[0].data.eventId).toBe('evt_9');
  });
});

describe('M-13 bill total and line cap', () => {
  const quoteLine = (unit_price, qty = 1) => ({ id: 1, kind: 'labour', name: 'x', qty, unit_price });
  test('constant is Rs 5,00,000', () => expect(MAX_BILL_AMOUNT_RUPEES).toBe(500000));
  test('exactly at the cap is allowed', () => {
    expect(billExceedsMax(buildBillLines({ quote: {}, quoteLines: [quoteLine(500000)] }))).toBe(false);
  });
  test('one paisa over on a single line is refused', () => {
    expect(billExceedsMax(buildBillLines({ quote: {}, quoteLines: [quoteLine(500000.01)] }))).toBe(true);
  });
  test('many small lines whose TOTAL passes the cap are refused', () => {
    const lines = Array.from({ length: 6 }, (_, i) => ({ ...quoteLine(100000), id: i + 1 }));
    const built = buildBillLines({ quote: {}, quoteLines: lines });
    expect(built.lines.every((l) => l.line_total <= 500000)).toBe(true);
    expect(billExceedsMax(built)).toBe(true);
  });
});

describe('M-11 NULL payoutHoldUntil is derived at read time, not release-now', () => {
  const H = 3600 * 1000;
  const payment = (over = {}, bookingOver = {}) => ({
    id: 5, status: 'success', vendorPayoutStatus: 'pending', vendorAmount: { toString: () => '900' },
    payoutHoldUntil: null, createdAt: new Date(Date.now() - 100 * H), bookingId: 7,
    booking: { status: 'user_confirmed', service_completed_at: new Date(Date.now() - 48 * H), service: { vendorId: 42 }, ...bookingOver },
    ...over,
  });
  beforeEach(() => {
    mockPrisma.$transaction.mockImplementation(async (cb) => cb({
      $queryRaw: mockPrisma.$queryRaw, payment: mockPrisma.payment, refund: mockPrisma.refund, vendorProfile: mockPrisma.vendorProfile,
    }));
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.refund.findFirst.mockResolvedValue(null);
    mockPrisma.vendorProfile.findUnique.mockResolvedValue({ payoutAccountChangedAt: null });
    mockPrisma.payment.update.mockResolvedValue({});
    mockPrisma.platformSettings.findFirst.mockResolvedValue({ payoutHoldHours: 24 });
    addPayoutJob.mockResolvedValue({});
  });
  test('legacy row completed 48h ago (past the 24h hold) still pays out', async () => {
    mockPrisma.payment.findUnique.mockResolvedValue(payment());
    await expect(claimAndQueuePayout(5)).resolves.toBeDefined();
    expect(addPayoutJob).toHaveBeenCalled();
  });
  test('NULL hold on a job completed 1h ago is held, not released', async () => {
    mockPrisma.payment.findUnique.mockResolvedValue(payment({}, { service_completed_at: new Date(Date.now() - 1 * H) }));
    await expect(claimAndQueuePayout(5)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('hold window') });
    expect(addPayoutJob).not.toHaveBeenCalled();
  });
  test('no service_completed_at: falls back to the payment createdAt', async () => {
    mockPrisma.payment.findUnique.mockResolvedValue(payment({ createdAt: new Date(Date.now() - 2 * H) }, { service_completed_at: null }));
    await expect(claimAndQueuePayout(5)).rejects.toMatchObject({ statusCode: 400 });
    mockPrisma.payment.findUnique.mockResolvedValue(payment({ createdAt: new Date(Date.now() - 80 * H) }, { service_completed_at: null }));
    await expect(claimAndQueuePayout(5)).resolves.toBeDefined();
  });
  test('a stored future hold still blocks; nothing is written back', async () => {
    mockPrisma.payment.findUnique.mockResolvedValue(payment({ payoutHoldUntil: new Date(Date.now() + 5 * H) }));
    await expect(claimAndQueuePayout(5)).rejects.toMatchObject({ statusCode: 400 });
    expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  });
  test('settings unreadable -> default 24h hold is used instead of none', async () => {
    mockPrisma.platformSettings.findFirst.mockRejectedValue(new Error('db'));
    mockPrisma.payment.findUnique.mockResolvedValue(payment({}, { service_completed_at: new Date(Date.now() - 1 * H) }));
    await expect(claimAndQueuePayout(5)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('L-20 pending-vendor KPI counts only complete onboardings', () => {
  const full = { business_name: 'G', owner_name: 'O', phone: '9', address: 'a', city: 'Pune', pincode: '1', latitude: 1, longitude: 2, operating_hours: '9-5', bank_account_number: '1', ifsc_code: 'X' };
  const docs = [{ document_type: 'pan_card' }];
  test('half-done signups are excluded', async () => {
    mockPrisma.user.count.mockResolvedValue(7);
    mockPrisma.user.findMany.mockResolvedValue([
      { vendorProfile: full, documents: docs },
      { vendorProfile: { ...full, city: '' }, documents: docs },
      { vendorProfile: full, documents: [] },
      { vendorProfile: null, documents: [] },
    ]);
    const res = mockRes();
    await getVendorMetrics({}, res);
    const body = res.json.mock.calls[0][0];
    expect(body.pendingVendors).toBe(1);
    expect(body.allVendors).toBe(7);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { role: 'vendor', vendorProfile: { is: { status: 'pending' } } },
    }));
  });
  test('no pending vendors -> 0', async () => {
    mockPrisma.user.count.mockResolvedValue(0);
    mockPrisma.user.findMany.mockResolvedValue([]);
    const res = mockRes();
    await getVendorMetrics({}, res);
    expect(res.json.mock.calls[0][0].pendingVendors).toBe(0);
  });
});
