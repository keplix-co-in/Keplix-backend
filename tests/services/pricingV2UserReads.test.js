/** Job-flow redesign B5: customer read endpoints (pending extra work, health sheet). */
import { jest } from '@jest/globals';
import { createPricingFake, USER, BOOKING } from '../helpers/pricingFake.js';

const { fake, state, seed } = createPricingFake();
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: fake }));
jest.unstable_mockModule('../../socket.js', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.unstable_mockModule('../../queues/notificationQueue.js', () => ({ addNotificationJob: jest.fn(), default: jest.fn() }));
const svc = await import('../../services/pricingV2Service.js');

const addRequest = (id, status, items) => {
  state.db.requests.push({ id, bookingId: BOOKING, number: id, status, reason: 'r' });
  items.forEach(([iid, name, decision, total], n) => state.db.items.push({ id: iid, requestId: id, name, decision, line_total: total, sort_order: n }));
};

beforeEach(() => { jest.clearAllMocks(); seed({ status: 'in_progress' }); });

describe('listPendingExtraWork', () => {
  test('lists only own pending (first item, pending count and pending total only)', async () => {
    addRequest(1, 'pending', [[1, 'Brake pads', 'pending', 2800], [2, 'Wiper', 'pending', 200.5], [3, 'Oil', 'approved', 999]]);
    const mine = await svc.listPendingExtraWork(USER);
    expect(mine).toEqual({ items: [{ bookingId: BOOKING, requestId: 1, garage_name: 'Raj Motors', first_item_name: 'Brake pads', item_count: 2, total: 3000.5 }] });
    expect(await svc.listPendingExtraWork(999)).toEqual({ items: [] });
  });

  test('includes partially_approved that still has pending items; excludes decided requests', async () => {
    addRequest(1, 'partially_approved', [[1, 'A', 'approved', 10], [2, 'B', 'pending', 20]]);
    addRequest(2, 'approved', [[3, 'C', 'approved', 5]]);
    addRequest(3, 'rejected', [[4, 'D', 'rejected', 5]]);
    addRequest(4, 'superseded', [[5, 'E', 'superseded', 5]]);
    const { items } = await svc.listPendingExtraWork(USER);
    expect(items.map((i) => i.requestId)).toEqual([1]);
    expect(items[0]).toMatchObject({ first_item_name: 'B', item_count: 1, total: 20 });
  });

  test('not listed once the booking is not active, and newest first', async () => {
    addRequest(1, 'pending', [[1, 'A', 'pending', 1]]);
    addRequest(2, 'pending', [[2, 'B', 'pending', 2]]);
    expect((await svc.listPendingExtraWork(USER)).items.map((i) => i.requestId)).toEqual([2, 1]);
    state.db.booking.status = 'cancelled';
    expect((await svc.listPendingExtraWork(USER)).items).toEqual([]);
    state.db.booking.status = 'in_progress';
    state.db.quote = null; // legacy
    expect((await svc.listPendingExtraWork(USER)).items).toEqual([]);
  });
});

describe('getBookingHealthSheet', () => {
  test('403 for another user', async () => {
    state.db.healthSheet = { id: 5, bookingId: BOOKING, items: [] };
    await expect(svc.getBookingHealthSheet({ bookingId: BOOKING, actorId: 999 })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
  test('404 when none (and when the booking does not exist)', async () => {
    await expect(svc.getBookingHealthSheet({ bookingId: BOOKING, actorId: USER })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(svc.getBookingHealthSheet({ bookingId: 7, actorId: USER })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
  test('200 shape for owner, same as GET /garage/health-sheets/:id', async () => {
    state.db.healthSheet = { id: 5, bookingId: BOOKING, items: [{ id: 1, status: 'good', component: { name: 'Brakes' } }] };
    expect(await svc.getBookingHealthSheet({ bookingId: BOOKING, actorId: USER })).toEqual({ healthSheet: state.db.healthSheet });
  });
});
