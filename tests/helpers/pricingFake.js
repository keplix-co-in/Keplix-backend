/**
 * Small in-memory stand-in for Prisma, shared by the job-flow redesign tests
 * (check-in day guard, inspection complete, parts list, summary, user reads).
 * Implements only the calls services/pricingV2Service.js makes for them.
 */
import { jest } from '@jest/globals';

export const USER = 11;
export const VENDOR = 22;
export const BOOKING = 100;

export const createPricingFake = () => {
  const state = { db: null, nextId: 1000 };
  const newId = () => ++state.nextId;
  const upd = (rows, where, data) => {
    const hit = rows.filter((r) => Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
      if (k === 'service') return true;
      return (r[k] ?? null) === v;
    }));
    hit.forEach((r) => Object.assign(r, data));
    return { count: hit.length };
  };

  const assemble = () => {
    const d = state.db;
    const b = d.booking;
    if (!b) return null;
    return {
      ...b,
      service: { id: 3, name: 'Brake service', vendorId: b.vendorId, vendor: { vendorProfile: { business_name: 'Raj Motors' } } },
      user: { userProfile: d.customerName === undefined ? { name: 'Rahul Verma' } : { name: d.customerName } },
      payment: null,
      bookingVehicle: d.vehicle ? { vehicle: { ...d.vehicle } } : null,
      bookingQuote: d.quote ? { ...d.quote, lines: d.quoteLines.map((l) => ({ ...l })) } : null,
      bookingJob: d.job ? { ...d.job } : null,
      extraWorkRequests: d.requests.map((r) => ({ ...r, items: d.items.filter((i) => i.requestId === r.id).map((i) => ({ ...i })) })),
      finalBills: d.bills.filter((x) => ['issued', 'paid'].includes(x.status)).map((x) => ({ ...x, lines: d.billLines.filter((l) => l.billId === x.id) })),
      bookingPhotos: [],
      bookingEvents: d.events.filter((e) => e.type === 'parts_used').map((e) => ({ ...e })),
      bookingJobParts: [...d.parts].sort((a, c) => a.sort - c.sort).map((p) => ({ ...p })),
    };
  };

  const fake = {
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(async (_s, year) => {
      state.db.counter[year] = (state.db.counter[year] ?? 0) + 1;
      return [{ last: state.db.counter[year] }];
    }),
    booking: {
      findUnique: jest.fn(async ({ where }) => (state.db.booking?.id === where.id ? assemble() : null)),
      updateMany: jest.fn(async ({ where, data }) => upd(state.db.booking ? [state.db.booking] : [], where, data)),
    },
    bookingJob: {
      create: jest.fn(async ({ data }) => {
        state.db.job = { id: newId(), checked_in_at: new Date(), inspection_started_at: null, inspection_completed_at: null, work_started_at: null, work_completed_at: null, ...data };
        return state.db.job;
      }),
      updateMany: jest.fn(async ({ where, data }) => upd(state.db.job ? [state.db.job] : [], where, data)),
    },
    bookingEarlyStart: {
      updateMany: jest.fn(async ({ where, data }) => upd(state.db.earlyStarts, where, data)),
    },
    bookingEvent: {
      create: jest.fn(async ({ data }) => { state.db.events.push({ id: newId(), created_at: new Date(), ...data }); return data; }),
    },
    bookingJobPart: {
      deleteMany: jest.fn(async ({ where }) => {
        const before = state.db.parts.length;
        state.db.parts = state.db.parts.filter((p) => p.bookingId !== where.bookingId);
        return { count: before - state.db.parts.length };
      }),
      createMany: jest.fn(async ({ data }) => {
        for (const d of data) state.db.parts.push({ id: newId(), ...d });
        return { count: data.length };
      }),
    },
    extraWorkItem: { updateMany: jest.fn(async ({ where, data }) => upd(state.db.items, where, data)) },
    finalBill: {
      create: jest.fn(async ({ data }) => {
        const { lines, ...rest } = data;
        const bill = { id: newId(), issued_at: new Date(), paid_at: null, ...rest };
        state.db.bills.push(bill);
        for (const l of lines.create) state.db.billLines.push({ id: newId(), billId: bill.id, ...l });
        return bill;
      }),
    },
    // Emulates the exact where clause listPendingExtraWork sends.
    extraWorkRequest: {
      findMany: jest.fn(async ({ where, take }) => {
        const b = state.db.booking;
        const bw = where.booking ?? {};
        const bookingOk = b && (bw.userId === undefined || b.userId === bw.userId) &&
          (bw.vendor_status === undefined || b.vendor_status === bw.vendor_status) &&
          (!bw.status || bw.status.in.includes(b.status)) && (!bw.bookingQuote || Boolean(state.db.quote));
        if (!bookingOk) return [];
        return state.db.requests
          .filter((r) => where.status.in.includes(r.status))
          .map((r) => ({
            ...r,
            items: state.db.items.filter((i) => i.requestId === r.id).map((i) => ({ ...i })),
            booking: { id: b.id, service: { vendor: { vendorProfile: { business_name: 'Raj Motors' } } } },
          }))
          .filter((r) => r.items.some((i) => i.decision === 'pending'))
          .sort((a, c) => c.id - a.id)
          .slice(0, take);
      }),
    },
    healthSheet: {
      findFirst: jest.fn(async ({ where }) => (state.db.healthSheet && state.db.healthSheet.bookingId === where.bookingId ? state.db.healthSheet : null)),
    },
    $transaction: jest.fn(async (fn) => {
      const snap = structuredClone(state.db);
      try { return await fn(fake); } catch (e) { state.db = snap; throw e; }
    }),
  };

  const seed = ({ status = 'confirmed', booking_date = new Date('2026-12-03T00:00:00.000Z'), booking_time = '16:30', quote = true, vehicle = null, job = null, userId = USER } = {}) => {
    state.nextId = 1000;
    state.db = {
      booking: { id: BOOKING, userId, vendorId: VENDOR, status, vendor_status: 'accepted', booking_date, booking_time },
      quote: quote ? { id: 1, bookingId: BOOKING, pricing_type: 'fixed', inspection_fee: null, segment: null, inclusions: [], exclusions: [], tax_inclusive: true } : null,
      quoteLines: [{ id: 1, kind: 'labour', name: 'Brake service', qty: 1, unit_price: 3000, sort_order: 0 }],
      job, requests: [], items: [], bills: [], billLines: [], events: [], parts: [], earlyStarts: [], counter: {},
      vehicle, healthSheet: null,
    };
  };
  return { fake, state, seed };
};
