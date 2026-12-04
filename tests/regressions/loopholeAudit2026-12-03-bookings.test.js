import { jest } from '@jest/globals';

/**
 * Loophole audit 2026-12-03: dedicated tests for the booking / customer fixes
 * B-01, B-03, B-04, B-06, B-09, C-02, C-07 and the push-token PUT/DELETE
 * endpoints (C-01). Style follows loopholeAudit2026-12-03.test.js.
 */
const mockPrisma = {
  booking: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  payment: { updateMany: jest.fn() },
  vehicle: { findUnique: jest.fn() },
  service: { findUnique: jest.fn(), groupBy: jest.fn() },
  conversation: { findUnique: jest.fn() },
  message: { create: jest.fn() },
  userProfile: { upsert: jest.fn() },
  user: { update: jest.fn(), updateMany: jest.fn() },
  platformSettings: { findFirst: jest.fn().mockResolvedValue(null) },
  $transaction: jest.fn(),
};
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: mockPrisma }));
jest.unstable_mockModule('../../util/logger.js', () => ({ default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../../util/payoutHelper.js', () => ({ initiateVendorPayout: jest.fn() }));
jest.unstable_mockModule('../../util/communication.js', () => ({ sendPushNotification: jest.fn() }));
jest.unstable_mockModule('../../util/notificationHelper.js', () => ({ createNotification: jest.fn() }));
jest.unstable_mockModule('../../services/healthSheetService.js', () => ({ assertHealthSheetPresent: jest.fn().mockResolvedValue({ ok: true }) }));
jest.unstable_mockModule('../../queues/notificationQueue.js', () => ({ addNotificationJob: jest.fn(), default: jest.fn() }));
jest.unstable_mockModule('../../queues/payoutQueue.js', () => ({ addPayoutJob: jest.fn() }));
jest.unstable_mockModule('../../util/ratingHelper.js', () => ({ updateVendorRatingStats: jest.fn() }));
jest.unstable_mockModule('../../socket.js', () => ({ getIO: () => null }));
jest.unstable_mockModule('../../util/cloudinary.js', () => ({ signPrivateUrl: (u) => u, acceptOwnCloudinaryUrl: (u) => u }));
jest.unstable_mockModule('../../services/accountErasureService.js', () => ({ eraseUserPii: jest.fn().mockResolvedValue({ ok: true }) }));
jest.unstable_mockModule('../../services/accountExportService.js', () => ({ getUserDataExport: jest.fn() }));

const { updateBookingStatus } = await import('../../controllers/vendor/bookingController.js');
const { createBooking, MAX_OPEN_PENDING_PER_USER } = await import('../../controllers/user/bookingController.js');
const { updateUserProfile, deleteUserAccount, OPEN_BOOKING_STATUSES } = await import('../../controllers/user/profileController.js');
const { sendMessage } = await import('../../controllers/user/interactionController.js');
const { getServiceCategories } = await import('../../controllers/user/serviceController.js');
const { confirmBookingAndQueuePayout } = await import('../../services/bookingConfirmationService.js');
const { updateFcmToken, removeFcmToken } = await import('../../controllers/user/notificationController.js');
const { CHAT_CLOSED_BOOKING_STATUSES, CHAT_MESSAGE_MAX } = await import('../../util/bookingStatus.js');

const mockRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });
const DAY = 864e5;

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.booking.updateMany.mockResolvedValue({ count: 1 });
});

describe('B-01 vendor completion only from in_progress, v2 needs work completed', () => {
  const VENDOR = 42;
  const vreq = (status = 'service_completed') => ({ user: { id: VENDOR }, params: { id: '100' }, body: { status }, files: {}, app: { get: () => null } });
  const row = (over) => ({ id: 100, status: 'in_progress', createdAt: new Date(), bookingQuote: null, bookingJob: null, finalBills: [], ...over });
  beforeEach(() => {
    mockPrisma.booking.findUnique.mockResolvedValue({ id: 100, userId: 1, status: 'service_completed', service: { id: 7, vendorId: VENDOR, name: 'Brakes' } });
  });
  test.each(['confirmed', 'scheduled'])('%s -> 400, nothing written', async (status) => {
    mockPrisma.booking.findFirst.mockResolvedValue(row({ status }));
    const res = mockRes();
    await updateBookingStatus(vreq(), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
  });
  test('v2 booking in progress but work not completed -> 409 WORK_NOT_COMPLETED', async () => {
    mockPrisma.booking.findFirst.mockResolvedValue(row({ bookingQuote: { id: 9 }, finalBills: [{ id: 3 }] }));
    const res = mockRes();
    await updateBookingStatus(vreq(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'WORK_NOT_COMPLETED' }));
    expect(mockPrisma.booking.updateMany).not.toHaveBeenCalled();
  });
  test('v2 booking with work completed and a bill closes', async () => {
    mockPrisma.booking.findFirst.mockResolvedValue(row({ bookingQuote: { id: 9 }, bookingJob: { work_completed_at: new Date() }, finalBills: [{ id: 3 }] }));
    const res = mockRes();
    await updateBookingStatus(vreq(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(mockPrisma.booking.updateMany.mock.calls[0][0].data.status).toBe('service_completed');
  });
  test('legacy booking in progress still completes', async () => {
    mockPrisma.booking.findFirst.mockResolvedValue(row());
    const res = mockRes();
    await updateBookingStatus(vreq(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(mockPrisma.booking.updateMany).toHaveBeenCalled();
  });
});

describe('B-03 booking limits', () => {
  const FUTURE = new Date(Date.now() + 60 * DAY).toISOString();
  const breq = (userId = 1) => ({ user: { id: userId }, params: { userId: String(userId) }, body: { serviceId: 7, booking_date: FUTURE, booking_time: '2:00 PM', notes: 'x' } });
  beforeEach(() => {
    mockPrisma.service.findUnique.mockResolvedValue({ id: 7, vendorId: 42, name: 'D', price: 1000, segmentPrices: [], priceLines: [] });
    mockPrisma.booking.findMany.mockResolvedValue([]);
  });
  test('vendor booking their own service -> 403 SELF_BOOKING_NOT_ALLOWED', async () => {
    const res = mockRes();
    await createBooking(breq(42), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SELF_BOOKING_NOT_ALLOWED' }));
    expect(mockPrisma.booking.findMany).not.toHaveBeenCalled();
  });
  test('already pending for the same service -> 409 DUPLICATE_PENDING_BOOKING', async () => {
    mockPrisma.booking.findMany.mockResolvedValue([{ serviceId: 7 }]);
    const res = mockRes();
    await createBooking(breq(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'DUPLICATE_PENDING_BOOKING' }));
  });
  test('too many pending overall -> 429 TOO_MANY_PENDING_BOOKINGS', async () => {
    mockPrisma.booking.findMany.mockResolvedValue(Array.from({ length: MAX_OPEN_PENDING_PER_USER }, (_, i) => ({ serviceId: 100 + i })));
    const res = mockRes();
    await createBooking(breq(), res);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'TOO_MANY_PENDING_BOOKINGS' }));
    expect(mockPrisma.booking.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 1, status: 'pending' } }));
  });
  test('cap is 5', () => expect(MAX_OPEN_PENDING_PER_USER).toBe(5));
});

describe('B-04 customer profile validation', () => {
  const preq = (body) => ({ user: { id: 1 }, params: { userId: '1' }, body });
  beforeEach(() => mockPrisma.userProfile.upsert.mockImplementation(async ({ update }) => ({ userId: 1, ...update })));
  test.each([
    [{ name: '   ' }, /Name/],
    [{ name: 'x'.repeat(81) }, /Name/],
    [{ phone: '12345' }, /mobile/],
    [{ address: 'a'.repeat(301) }, /Address/],
  ])('%j -> 400 VALIDATION_ERROR, nothing saved', async (body, msg) => {
    const res = mockRes();
    await updateUserProfile(preq(body), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'VALIDATION_ERROR', message: expect.stringMatching(msg) }));
    expect(mockPrisma.userProfile.upsert).not.toHaveBeenCalled();
  });
  test('valid values are trimmed and saved', async () => {
    const res = mockRes();
    await updateUserProfile(preq({ name: '  Ravi  ', phone: ' 9876543210 ', address: ' 12 MG Road ' }), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(mockPrisma.userProfile.upsert.mock.calls[0][0].update).toMatchObject({ name: 'Ravi', phone: '9876543210', address: '12 MG Road' });
  });
  test('empty phone clears it to null', async () => {
    await updateUserProfile(preq({ phone: '' }), mockRes());
    expect(mockPrisma.userProfile.upsert.mock.calls[0][0].update.phone).toBeNull();
  });
});

describe('B-06 chat limits', () => {
  const mreq = (text = 'hi') => ({ user: { id: 1 }, body: { conversationId: 5, message_text: text } });
  test('over-long message -> 400 before any DB read', async () => {
    const res = mockRes();
    await sendMessage(mreq('x'.repeat(CHAT_MESSAGE_MAX + 1)), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.conversation.findUnique).not.toHaveBeenCalled();
  });
  test.each(CHAT_CLOSED_BOOKING_STATUSES)('closed booking (%s) -> 409 CHAT_CLOSED, no message created', async (status) => {
    mockPrisma.conversation.findUnique.mockResolvedValue({ booking: { userId: 1, status } });
    const res = mockRes();
    await sendMessage(mreq(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CHAT_CLOSED' }));
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });
  test('disputed stays open for chat; someone else is still 403', async () => {
    expect(CHAT_CLOSED_BOOKING_STATUSES).not.toContain('disputed');
    mockPrisma.conversation.findUnique.mockResolvedValue({ booking: { userId: 2, status: 'confirmed' } });
    const res = mockRes();
    await sendMessage(mreq(), res);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('B-09 public categories only from approved, visible vendors', () => {
  test('groupBy is filtered on active services of an approved, subscription-visible vendor', async () => {
    mockPrisma.service.groupBy.mockResolvedValue([{ category: 'Repair' }]);
    const res = mockRes();
    await getServiceCategories({}, res);
    const arg = mockPrisma.service.groupBy.mock.calls[0][0];
    expect(arg.where).toMatchObject({ is_active: true, vendor: { vendorProfile: { status: 'approved' } } });
    expect(arg.where.vendor.OR).toBeDefined();
    expect(res.json).toHaveBeenCalledWith([{ name: 'Repair' }]);
  });
});

describe('C-02 customer cannot confirm until the bill is settled', () => {
  const booking = (over) => ({
    id: 1, userId: 7, status: 'service_completed', service: { vendorId: 42, name: 'S' },
    payment: null, bookingQuote: { id: 9 }, finalBills: [], ...over,
  });
  const run = () => confirmBookingAndQueuePayout({ userId: 7, bookingId: 1 });
  beforeEach(() => mockPrisma.$transaction.mockRejectedValue(new Error('reached-transaction')));
  test('issued but unpaid bill -> 409, transaction never opened', async () => {
    mockPrisma.booking.findUnique.mockResolvedValue(booking({ finalBills: [{ status: 'issued', total: 500 }] }));
    await expect(run()).rejects.toMatchObject({ statusCode: 409 });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  test('no bill at all -> 409', async () => {
    mockPrisma.booking.findUnique.mockResolvedValue(booking());
    await expect(run()).rejects.toMatchObject({ statusCode: 409 });
  });
  test.each([
    ['paid at the garage', { finalBills: [{ status: 'paid', total: 500 }] }],
    ['Rs 0 bill', { finalBills: [{ status: 'issued', total: { toString: () => '0.00' } }] }],
    ['captured online payment', { payment: { status: 'success' }, finalBills: [{ status: 'issued', total: 500 }] }],
    ['legacy booking (no quote)', { bookingQuote: null }],
  ])('%s passes the gate', async (_n, over) => {
    mockPrisma.booking.findUnique.mockResolvedValue(booking(over));
    await expect(run()).rejects.not.toMatchObject({ statusCode: 409 });
    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });
});

describe('C-07 account delete blocked while bookings are open', () => {
  const dreq = () => ({ user: { id: 7 }, params: { userId: '7' }, app: { get: () => null } });
  test('open booking as customer or garage -> 409 ACTIVE_BOOKINGS, no erasure', async () => {
    mockPrisma.booking.count.mockResolvedValue(2);
    const res = mockRes();
    await deleteUserAccount(dreq(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ACTIVE_BOOKINGS', count: 2 }));
    const { eraseUserPii } = await import('../../services/accountErasureService.js');
    expect(eraseUserPii).not.toHaveBeenCalled();
    expect(mockPrisma.booking.count.mock.calls[0][0].where).toEqual({
      status: { in: OPEN_BOOKING_STATUSES },
      OR: [{ userId: 7 }, { service: { vendorId: 7 } }],
    });
  });
  test('open statuses include unpaid-bill states but not finished/cancelled', () => {
    expect(OPEN_BOOKING_STATUSES).toEqual(expect.arrayContaining(['pending', 'in_progress', 'service_completed', 'disputed']));
    expect(OPEN_BOOKING_STATUSES).not.toContain('cancelled');
    expect(OPEN_BOOKING_STATUSES).not.toContain('user_confirmed');
  });
  test('nothing open -> erasure proceeds', async () => {
    mockPrisma.booking.count.mockResolvedValue(0);
    const res = mockRes();
    await deleteUserAccount(dreq(), res);
    const { eraseUserPii } = await import('../../services/accountErasureService.js');
    expect(eraseUserPii).toHaveBeenCalledWith(7, expect.anything());
  });
});

describe('C-01 push token endpoints', () => {
  const treq = (fcmToken) => ({ user: { id: 7 }, body: { fcmToken } });
  beforeEach(() => {
    mockPrisma.user.update.mockResolvedValue({});
    mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.$transaction.mockImplementation(async (ops) => Promise.all(ops));
  });
  test('PUT null clears only the caller token', async () => {
    const res = mockRes();
    await updateFcmToken(treq(null), res);
    expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { fcmToken: null } });
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ message: 'FCM Token Updated' });
  });
  test('PUT empty string also clears', async () => {
    await updateFcmToken(treq('  '), mockRes());
    expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { fcmToken: null } });
  });
  test('PUT token removes it from every other user, then sets it on the caller', async () => {
    const res = mockRes();
    await updateFcmToken(treq(' tok_abc '), res);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({ where: { fcmToken: 'tok_abc', id: { not: 7 } }, data: { fcmToken: null } });
    expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { fcmToken: 'tok_abc' } });
    expect(mockPrisma.user.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.user.update.mock.invocationCallOrder[0]);
    expect(res.json).toHaveBeenCalledWith({ message: 'FCM Token Updated' });
  });
  test('PUT non-string or oversize token -> 400, nothing written', async () => {
    for (const bad of [123, { a: 1 }, 'x'.repeat(4097)]) {
      const res = mockRes();
      await updateFcmToken(treq(bad), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  test('DELETE clears the caller token', async () => {
    const res = mockRes();
    await removeFcmToken({ user: { id: 7 } }, res);
    expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { fcmToken: null } });
    expect(res.json).toHaveBeenCalledWith({ message: 'FCM Token Removed' });
  });
  test('DELETE DB failure -> 500', async () => {
    mockPrisma.user.update.mockRejectedValue(new Error('db'));
    const res = mockRes();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await removeFcmToken({ user: { id: 7 } }, res);
    expect(res.status).toHaveBeenCalledWith(500);
  });
});
