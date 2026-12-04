import { jest } from '@jest/globals';

/**
 * Loophole audit 2026-12-03: dedicated tests for the admin fixes
 * B-07, L-01, L-06, L-08, L-10. Style follows loopholeAudit2026-12-03.test.js.
 */
const mockPrisma = {
  subscriptionPlan: { findUnique: jest.fn(), update: jest.fn() },
  subscriptionPayment: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }) },
  payment: { aggregate: jest.fn(), findMany: jest.fn() },
  refund: { aggregate: jest.fn() },
  walkInJob: { aggregate: jest.fn() },
  booking: { count: jest.fn(), findMany: jest.fn() },
  user: { count: jest.fn(), findUnique: jest.fn(), delete: jest.fn() },
};
const deleteSupabaseUser = jest.fn();
const eraseUserPii = jest.fn();
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: mockPrisma }));
jest.unstable_mockModule('../../util/logger.js', () => ({ default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../../util/supabaseAuth.js', () => ({ deleteSupabaseUser }));
jest.unstable_mockModule('../../services/accountErasureService.js', () => ({ eraseUserPii }));
jest.unstable_mockModule('../../services/payoutService.js', () => ({ claimAndQueuePayout: jest.fn(), PayoutError: class extends Error {} }));
jest.unstable_mockModule('../../services/refundService.js', () => ({
  issueRefund: jest.fn(), RefundError: class extends Error {}, GATEWAY_REACHED_STATUSES: [],
}));

const { updatePlan, PLAN_EDITABLE_FIELDS } = await import('../../controllers/Admin/subscriptionController.js');
const { getDashboardMetrics, getDashboardDetails } = await import('../../controllers/Admin/dashBoardController.js');
const { getFinanceKpis } = await import('../../controllers/Admin/financeController.js');
const { deleteUser } = await import('../../controllers/Admin/userController.js');
const { PAYOUT_DEAD_BOOKING_STATUSES } = await import('../../util/payoutRules.js');

const mockRes = () => { const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };

beforeEach(() => {
  jest.clearAllMocks();
  for (const m of [mockPrisma.payment.aggregate, mockPrisma.refund.aggregate, mockPrisma.walkInJob.aggregate]) m.mockResolvedValue({ _sum: {} });
  mockPrisma.booking.count.mockResolvedValue(0);
  mockPrisma.user.count.mockResolvedValue(0);
  mockPrisma.payment.findMany.mockResolvedValue([]);
  mockPrisma.booking.findMany.mockResolvedValue([]);
});

describe('B-07 admin plan update writes only whitelisted fields', () => {
  beforeEach(() => {
    mockPrisma.subscriptionPlan.findUnique.mockResolvedValue({ code: 'gold' });
    mockPrisma.subscriptionPlan.update.mockResolvedValue({ code: 'gold', name: 'N', monthly_price: 1, yearly_price: 0, features: [], sort_order: 1, is_active: true });
  });
  const call = (body) => { const res = mockRes(); return updatePlan({ params: { code: 'gold' }, body, user: { id: 1 } }, res).then(() => res); };
  test('code / id / timestamps in the body are dropped', async () => {
    await call({ monthly_price: 1200, code: 'hack', id: 9, createdAt: 'x', yearly_price: 5 });
    expect(mockPrisma.subscriptionPlan.update).toHaveBeenCalledWith({ where: { code: 'gold' }, data: { monthly_price: 1200 } });
  });
  test('every allowed field passes through', async () => {
    const body = { name: 'N', monthly_price: 1, features: ['a'], is_active: false, sort_order: 2 };
    await call(body);
    expect(mockPrisma.subscriptionPlan.update.mock.calls[0][0].data).toEqual(body);
    expect(PLAN_EDITABLE_FIELDS.sort()).toEqual(Object.keys(body).sort());
  });
  test('body with nothing editable -> 400, no write', async () => {
    const res = await call({ code: 'hack' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.subscriptionPlan.update).not.toHaveBeenCalled();
  });
  test('unknown plan -> 404', async () => {
    mockPrisma.subscriptionPlan.findUnique.mockResolvedValue(null);
    const res = await call({ name: 'x' });
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('L-01 dashboard pending payouts match the finance rule', () => {
  const pendingWhere = () => mockPrisma.payment.aggregate.mock.calls.map((c) => c[0]).find((c) => c._sum?.vendorAmount && c.where.vendorPayoutStatus);
  test('metrics: pending AND processing, never dead bookings', async () => {
    await getDashboardMetrics({}, mockRes());
    expect(pendingWhere().where).toEqual({
      vendorPayoutStatus: { in: ['pending', 'processing'] },
      status: 'success',
      booking: { status: { notIn: PAYOUT_DEAD_BOOKING_STATUSES } },
    });
    expect(PAYOUT_DEAD_BOOKING_STATUSES).toEqual(expect.arrayContaining(['cancelled', 'refunded', 'disputed']));
  });
  test('details list uses the same where', async () => {
    await getDashboardDetails({ query: { type: 'payouts' } }, mockRes());
    expect(mockPrisma.payment.findMany.mock.calls[0][0].where).toEqual({
      vendorPayoutStatus: { in: ['pending', 'processing'] },
      status: 'success',
      booking: { status: { notIn: PAYOUT_DEAD_BOOKING_STATUSES } },
    });
  });
});

describe('L-08 subscription payments stay out of booking money', () => {
  test('GMV and commission aggregates require a bookingId', async () => {
    await getDashboardMetrics({}, mockRes());
    const gmv = mockPrisma.payment.aggregate.mock.calls.map((c) => c[0]).filter((c) => c._sum.amount);
    const fee = mockPrisma.payment.aggregate.mock.calls.map((c) => c[0]).filter((c) => c._sum.platformFee);
    expect(gmv[0].where.bookingId).toEqual({ not: null });
    expect(fee[0].where.bookingId).toEqual({ not: null });
  });
  test('subscription income is its own additive line', async () => {
    mockPrisma.subscriptionPayment.aggregate.mockResolvedValueOnce({ _sum: { amount: 1998 } });
    const res = mockRes();
    await getDashboardMetrics({}, res);
    expect(res.json.mock.calls[0][0].subscriptionRevenue).toBe(1998);
    expect(mockPrisma.subscriptionPayment.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'paid' } }));
  });
  test('detail views (gmv, revenue) are booking-only', async () => {
    await getDashboardDetails({ query: { type: 'gmv' } }, mockRes());
    await getDashboardDetails({ query: { type: 'revenue' } }, mockRes());
    for (const c of mockPrisma.payment.findMany.mock.calls) expect(c[0].where.bookingId).toEqual({ not: null });
  });
  test('finance Total Collected requires a bookingId', async () => {
    await getFinanceKpis({}, mockRes());
    const collected = mockPrisma.payment.aggregate.mock.calls.map((c) => c[0]).find((c) => c._sum.amount);
    expect(collected.where).toEqual({ status: { in: ['success', 'refunded'] }, bookingId: { not: null } });
  });
});

describe('L-10 bookings today excludes cancelled', () => {
  test('count and detail list filter out cancelled/canceled and use the IST day start', async () => {
    await getDashboardMetrics({}, mockRes());
    expect(mockPrisma.booking.count.mock.calls[0][0].where.status).toEqual({ notIn: ['cancelled', 'canceled'] });
    await getDashboardDetails({ query: { type: 'bookings' } }, mockRes());
    expect(mockPrisma.booking.findMany.mock.calls[0][0].where.status).toEqual({ notIn: ['cancelled', 'canceled'] });
    const since = mockPrisma.booking.count.mock.calls[0][0].where.createdAt.gte;
    expect(since.toISOString()).toMatch(/T(18:30:00|00:00:00)\.000Z$/); // IST midnight = 18:30Z previous day
    expect(since.toISOString()).toMatch(/T18:30:00\.000Z$/);
  });
});

describe('L-06 admin delete user is customer-only and drops the login', () => {
  const dreq = (id = '9') => ({ params: { id }, app: { get: () => null } });
  test('bad id -> 400', async () => {
    const res = mockRes();
    await deleteUser(dreq('abc'), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
  test('unknown -> 404', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);
    const res = mockRes();
    await deleteUser(dreq(), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
  test.each(['vendor', 'admin', 'super_admin'])('%s -> 403 NOT_A_CUSTOMER, nothing deleted', async (role) => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 9, role, supabaseId: 's' });
    const res = mockRes();
    await deleteUser(dreq(), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'NOT_A_CUSTOMER' }));
    expect(mockPrisma.user.delete).not.toHaveBeenCalled();
    expect(eraseUserPii).not.toHaveBeenCalled();
    expect(deleteSupabaseUser).not.toHaveBeenCalled();
  });
  test('customer with open garage-side bookings -> 409', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 9, role: 'user', supabaseId: 's' });
    mockPrisma.booking.count.mockResolvedValueOnce(1);
    const res = mockRes();
    await deleteUser(dreq(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockPrisma.user.delete).not.toHaveBeenCalled();
  });
  test('customer with no history: hard delete, then Supabase login removed', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 9, role: 'user', supabaseId: 'sb_1' });
    mockPrisma.booking.count.mockResolvedValue(0);
    const res = mockRes();
    await deleteUser(dreq(), res);
    expect(mockPrisma.user.delete).toHaveBeenCalledWith({ where: { id: 9 } });
    expect(deleteSupabaseUser).toHaveBeenCalledWith('sb_1');
    expect(res.json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
  });
  test('customer with history: erased, login removed; a Supabase failure never blocks', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 9, role: 'user', supabaseId: 'sb_1' });
    mockPrisma.booking.count.mockResolvedValueOnce(0).mockResolvedValueOnce(3);
    eraseUserPii.mockResolvedValue({ ok: true });
    deleteSupabaseUser.mockRejectedValue(new Error('supabase down'));
    const res = mockRes();
    await deleteUser(dreq(), res);
    expect(eraseUserPii).toHaveBeenCalledWith(9, expect.anything());
    expect(deleteSupabaseUser).toHaveBeenCalledWith('sb_1');
    expect(res.status).not.toHaveBeenCalledWith(500);
  });
  test('no supabaseId -> no Supabase call', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 9, role: 'user', supabaseId: null });
    mockPrisma.booking.count.mockResolvedValue(0);
    await deleteUser(dreq(), mockRes());
    expect(deleteSupabaseUser).not.toHaveBeenCalled();
  });
});
