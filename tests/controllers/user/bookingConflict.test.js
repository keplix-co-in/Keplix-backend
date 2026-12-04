import { jest } from '@jest/globals';

jest.unstable_mockModule('../../../util/prisma.js', () => ({
  default: {
    vehicle: { findUnique: jest.fn() },
    service: { findUnique: jest.fn() },
    booking: { findFirst: jest.fn(), create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    bookingVehicle: { create: jest.fn() },
    bookingQuote: { create: jest.fn() },
    // createBooking now checks the requested time against the vendor's
    // opening hours before the transaction (see checkSlotBookable).
    vendorProfile: { findUnique: jest.fn() },
    // Subscription visibility (2026-11-22): an active subscription so createBooking is not blocked.
    vendorSubscription: { findUnique: async () => ({ ends_at: new Date('2099-01-01'), period: 'trial', plan_code: 'gold' }) },
    $transaction: jest.fn(),
  },
}));

jest.unstable_mockModule('../../../queues/notificationQueue.js', () => ({
  addNotificationJob: jest.fn(),
  default: jest.fn(),
}));

const { createBooking } = await import('../../../controllers/user/bookingController.js');
const prisma = (await import('../../../util/prisma.js')).default;

// Computed relative to "now" rather than hardcoded, so this suite does not
// silently start failing once the wall clock passes a fixed date -- it did,
// against 2026-08-25, once createBooking gained a past-date guard (audit:
// bookingcust flow, 2026-09-28).
const FUTURE_DATE_ISO = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();

describe('createBooking slot conflict', () => {
  let req, res, tx;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      user: { id: 1 },
      params: { userId: '1' },
      body: {
        serviceId: 7,
        booking_date: FUTURE_DATE_ISO,
        booking_time: '2:00 PM',
        notes: 'x',
      },
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    tx = {
      booking: { findFirst: jest.fn(), create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bookingVehicle: { create: jest.fn() },
      bookingQuote: { create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    prisma.$transaction.mockImplementation(async (cb) => cb(tx));
    prisma.service.findUnique.mockResolvedValue({
      id: 7,
      vendorId: 42,
      name: 'Detailing',
      price: 1000,
      segmentPrices: [],
    });
    // Open every day 9-6 with no breaks, so 2:00 PM is an offered slot and
    // these tests keep exercising the clash check, not the hours check.
    prisma.vendorProfile.findUnique.mockResolvedValue({
      status: 'approved', // audit 2026-11-07: createBooking refuses unapproved vendors
      operating_hours: '9:00 AM - 6:00 PM',
      breaks: '[]',
      holidays: '[]',
    });
    tx.booking.create.mockImplementation(async ({ data }) => ({
      id: 101,
      ...data,
      service: { id: 7, vendorId: 42, name: 'Detailing' },
      user: { userProfile: { name: 'Ann' } },
    }));
  });

  test('returns 409 when the vendor already has a booking at that date and time', async () => {
    tx.booking.findFirst.mockResolvedValue({ id: 55, booking_time: '14:00' });

    await createBooking(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/already booked|no longer available/i) })
    );
    expect(tx.booking.create).not.toHaveBeenCalled();
  });

  test('the conflict check runs inside the transaction, against the tx client', async () => {
    tx.booking.findFirst.mockResolvedValue(null);

    await createBooking(req, res);

    expect(tx.booking.findFirst).toHaveBeenCalled();
    expect(prisma.booking.findFirst).not.toHaveBeenCalled();
  });

  test('the conflict query is scoped to the vendor, the date and the canonical time', async () => {
    tx.booking.findFirst.mockResolvedValue(null);

    await createBooking(req, res);

    const where = tx.booking.findFirst.mock.calls[0][0].where;
    expect(where.service).toEqual(expect.objectContaining({ vendorId: 42 }));
    expect(where.booking_time).toBeDefined();
    // both canonical and legacy representations must be matched
    expect(JSON.stringify(where)).toContain('14:00');
    expect(JSON.stringify(where)).toContain('2:00 PM');
  });

  test('stores booking_time canonicalised to 24h', async () => {
    tx.booking.findFirst.mockResolvedValue(null);

    await createBooking(req, res);

    expect(tx.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ booking_time: '14:00' }) })
    );
    expect(res.status).toHaveBeenCalledWith(201);
  });
});
