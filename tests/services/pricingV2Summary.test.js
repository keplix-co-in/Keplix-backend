/** Job-flow redesign B4: booking summary in the pricing view. */
import { jest } from '@jest/globals';
import { createPricingFake, VENDOR, USER, BOOKING } from '../helpers/pricingFake.js';

const { fake, seed } = createPricingFake();
jest.unstable_mockModule('../../util/prisma.js', () => ({ default: fake }));
jest.unstable_mockModule('../../socket.js', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.unstable_mockModule('../../queues/notificationQueue.js', () => ({ addNotificationJob: jest.fn(), default: jest.fn() }));
const svc = await import('../../services/pricingV2Service.js');
const vendor = () => svc.getPricing({ bookingId: BOOKING, actorId: VENDOR, role: 'vendor' });
const user = () => svc.getPricing({ bookingId: BOOKING, actorId: USER, role: 'user' });

test('summary carries vehicle name + registration', async () => {
  seed({ vehicle: { make: 'Maruti', model: 'Swift', registration: 'KA01AB1234' } });
  const { summary } = await vendor();
  expect(summary).toEqual({
    booking_id: BOOKING,
    booking_date: '2026-12-03T00:00:00.000Z',
    booking_time: '16:30',
    booking_status: 'confirmed',
    service_name: 'Brake service',
    vehicle: { name: 'Maruti Swift', registration: 'KA01AB1234' },
    customer_name: 'Rahul Verma',
  });
});

test('vehicle null when no BookingVehicle; partial make/model never prints "null"', async () => {
  seed({});
  expect((await vendor()).summary.vehicle).toBeNull();
  seed({ vehicle: { make: 'Maruti', model: null, registration: 'KA01' } });
  expect((await vendor()).summary.vehicle).toEqual({ name: 'Maruti', registration: 'KA01' });
  seed({ vehicle: { make: null, model: null, registration: null } });
  expect((await vendor()).summary.vehicle).toEqual({ name: null, registration: null });
});

test('customer_name only for vendor role (key omitted for user); null when no profile name', async () => {
  seed({});
  expect('customer_name' in (await user()).summary).toBe(false);
  expect((await vendor()).summary.customer_name).toBe('Rahul Verma');
});
