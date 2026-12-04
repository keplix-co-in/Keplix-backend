/**
 * createBooking double-booking guard, exercised against a tiny in-memory
 * stand-in for the Booking table rather than a hand-stubbed findFirst, so the
 * assertions test the WHERE the controller actually builds — vendor scoping,
 * date scoping, status exclusion and (critically) time normalisation of
 * legacy "2:00 PM" rows.
 */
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

// Minimal evaluator for the exact WHERE shape this controller builds.
const matches = (row, where) => {
  if (where.service?.vendorId !== undefined && row.vendorId !== where.service.vendorId) return false;
  // booking_date is now matched as a calendar-day range ({ gte, lt }), not
  // an exact timestamp: an exact match missed rows for the same day whose
  // stored value carried a time component. A bare value is still handled.
  if (where.booking_date?.gte || where.booking_date?.lt) {
    const t = row.booking_date.getTime();
    if (where.booking_date.gte && t < new Date(where.booking_date.gte).getTime()) return false;
    if (where.booking_date.lt && t >= new Date(where.booking_date.lt).getTime()) return false;
  } else if (where.booking_date && row.booking_date.getTime() !== new Date(where.booking_date).getTime()) {
    return false;
  }
  if (where.booking_time?.in && !where.booking_time.in.includes(row.booking_time)) return false;
  if (where.booking_time && !where.booking_time.in && where.booking_time !== row.booking_time) {
    return false;
  }
  if (where.NOT?.status?.in && where.NOT.status.in.includes(row.status)) return false;
  return true;
};

const VENDOR = 42;

// Computed relative to "now" rather than hardcoded, so this suite does not
// silently start failing once the wall clock passes a fixed date -- it did,
// against 2026-08-25, once createBooking gained a past-date guard (audit:
// bookingcust flow, 2026-09-28).
const FUTURE_DATE = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
const FUTURE_DATE_ISO = FUTURE_DATE.toISOString();
const FUTURE_DATE_PLUS_1_ISO = new Date(FUTURE_DATE.getTime() + 24 * 60 * 60 * 1000).toISOString();

describe('createBooking conflict matrix (fake booking table)', () => {
  let req, res, tx, table;

  const run = async (body = {}) => {
    req.body = { ...req.body, ...body };
    await createBooking(req, res);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    table = [];

    req = {
      user: { id: 1 },
      params: { userId: '1' },
      body: {
        serviceId: 7,
        booking_date: FUTURE_DATE_ISO,
        booking_time: '14:00',
        notes: 'x',
      },
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    tx = {
      booking: {
        findFirst: jest.fn(async ({ where }) => table.find((r) => matches(r, where)) ?? null),
        create: jest.fn(async ({ data }) => ({
          id: 101,
          ...data,
          service: { id: 7, vendorId: VENDOR, name: 'Detailing' },
          user: { userProfile: { name: 'Ann' } },
        })),
      },
      bookingVehicle: { create: jest.fn() },
      bookingQuote: { create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };

    prisma.$transaction.mockImplementation(async (cb) => cb(tx));
    prisma.service.findUnique.mockResolvedValue({
      id: 7,
      vendorId: VENDOR,
      name: 'Detailing',
      price: 1000,
      segmentPrices: [],
    });
    // Open every day 9-6 with no breaks, so both 14:00 and 15:00 are offered
    // slots and the matrix keeps testing the clash check, not the hours check.
    prisma.vendorProfile.findUnique.mockResolvedValue({
      status: 'approved', // audit 2026-11-07: createBooking refuses unapproved vendors
      operating_hours: '9:00 AM - 6:00 PM',
      breaks: '[]',
      holidays: '[]',
    });
  });

  const existing = (over = {}) => ({
    id: 55,
    vendorId: VENDOR,
    booking_date: new Date(FUTURE_DATE_ISO),
    booking_time: '14:00',
    status: 'confirmed',
    ...over,
  });

  test('the guard runs on the tx client, never on the outer prisma (a check outside the transaction is a race)', async () => {
    await run();
    expect(tx.booking.findFirst).toHaveBeenCalled();
    expect(prisma.booking.findFirst).not.toHaveBeenCalled();
    // and it must be read BEFORE the insert
    expect(tx.booking.findFirst.mock.invocationCallOrder[0]).toBeLessThan(
      tx.booking.create.mock.invocationCallOrder[0]
    );
  });

  test('an identical canonical booking collides -> 409, nothing written', async () => {
    table.push(existing());
    await run();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.booking.create).not.toHaveBeenCalled();
  });

  test('a cancelled booking does NOT hold the slot', async () => {
    table.push(existing({ status: 'cancelled' }));
    await run();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('a rejected booking does NOT hold the slot', async () => {
    table.push(existing({ status: 'rejected' }));
    await run();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('a pending booking DOES hold the slot', async () => {
    table.push(existing({ status: 'pending' }));
    await run();
    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('a different vendor at the same date/time does NOT collide', async () => {
    table.push(existing({ vendorId: 999 }));
    await run();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('a different date at the same time does NOT collide', async () => {
    table.push(existing({ booking_date: new Date(FUTURE_DATE_PLUS_1_ISO) }));
    await run();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('a different time on the same date does NOT collide', async () => {
    table.push(existing({ booking_time: '15:00' }));
    await run();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  // === The legacy-row case ===
  test('a legacy row stored as "2:00 PM" collides with a new "14:00" request', async () => {
    table.push(existing({ booking_time: '2:00 PM' }));
    await run({ booking_time: '14:00' });
    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('a canonical "14:00" row collides with a legacy "2:00 PM" request', async () => {
    table.push(existing({ booking_time: '14:00' }));
    await run({ booking_time: '2:00 PM' });
    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('unparseable booking_time is rejected before any write', async () => {
    await run({ booking_time: 'afternoon' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
