import { clampLimit } from "../../util/parsePagination.js"; // Security A-026: list limits capped at 100
import { SAFE_CUSTOMER_SELECT } from "../../util/publicVendor.js";
import prisma from "../../util/prisma.js";
import { isVendorVisible } from "../../util/subscription.js";
import { sendError } from "../../util/apiError.js";
import { addNotificationJob } from "../../queues/notificationQueue.js";
import { renderNotification, NOTIFICATION_TYPES } from "../../util/notificationTemplates.js";
import { resolveServiceAmount, V2_AMOUNT_INCLUDE } from "../../util/servicePricing.js";
import { isPricingV2ActiveFor } from "../../util/platformSettings.js";
import { buildQuoteSnapshot, PRICING_FLOW_INCLUDE, withPricingFlow } from "../../util/pricingV2.js";
import { executeCancellationRefund, resolveCancellationRefund } from "../../services/refundPolicy.js";
import { buildRefundView, REFUND_ETA_TEXT } from "../../util/refundView.js";
import {
  generateSlots,
  isHoliday,
  minutesToLabel,
  parseTimeToMinutes,
  toCanonicalTime,
  bookingDayKey,
  bookingDayRange,
  checkSlotBookable,
} from "../../util/slots.js";
import { getISTDate } from "../../util/time.js";
import { stripVendorSecrets, PUBLIC_VENDOR_INCLUDE } from "../../util/publicVendor.js";
import {
  isValidBookingStatus,
  USER_CANCELLABLE_STATUSES,
  USER_RESCHEDULABLE_STATUSES,
} from "../../util/bookingStatus.js";
import { parseIdParam } from "../../util/parseIdParam.js";

// The opening-hours fields checkSlotBookable needs -- the same three
// getVendorSlots reads, so "bookable" means exactly "was offered as a slot".
const SLOT_PROFILE_SELECT = { operating_hours: true, breaks: true, holidays: true };

// Every spelling a stored booking_time for this slot may have. Legacy rows
// hold the 12-hour label ("2:00 PM") while current rows hold "14:00", so a
// clash check that matched only one form let a new booking sit on top of an
// old one. Shared by every clash check in this file so they cannot drift.
const slotTimeVariants = (canonicalTime, ...extra) => {
  const variants = [canonicalTime];
  const legacyLabel = minutesToLabel(parseTimeToMinutes(canonicalTime));
  if (legacyLabel && !variants.includes(legacyLabel)) variants.push(legacyLabel);
  for (const value of extra) {
    if (typeof value === "string" && value.trim() && !variants.includes(value.trim())) {
      variants.push(value.trim());
    }
  }
  return variants;
};



// Exactly the vehicle fields the booking screens render. A select (rather than
// `vehicle: true`) keeps owner ids, odometer and internal flags out of a
// response that is sent to the customer app on every booking list load.
const VEHICLE_SUMMARY_SELECT = {
  id: true,
  registration: true,
  make: true,
  model: true,
  year: true,
  colour: true,
  fuel_type: true,
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Statuses that do NOT hold a slot. Everything else — pending, confirmed,
// scheduled, in_progress, completed … — occupies the vendor's time and must
// make the slot unavailable. Expressed as an exclusion list deliberately: a
// new status added later should default to "occupies the slot", because
// double-booking a vendor is far worse than hiding one slot too many.
const SLOT_FREEING_STATUSES = ["cancelled", "rejected"];

// @desc    Bookable 30-minute slots for a vendor on a given date
// @route   GET /service_api/user/vendors/:vendorId/slots?date=YYYY-MM-DD
export const getVendorSlots = async (req, res) => {
  try {
    const vendorId = parseInt(req.params.vendorId);
    if (isNaN(vendorId)) {
      return res.status(400).json({ success: false, message: "Invalid vendorId" });
    }

    const dateStr = String(req.query.date ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res
        .status(400)
        .json({ success: false, message: "date is required in YYYY-MM-DD format" });
    }

    // Parsed as UTC midnight, which is how booking_date rows are written
    // (`new Date("YYYY-MM-DD")`), so the day-window filter below lines up with
    // what is actually stored.
    const dayStart = new Date(`${dateStr}T00:00:00.000Z`);
    if (isNaN(dayStart.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid date" });
    }
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const profile = await prisma.vendorProfile.findUnique({
      where: { userId: vendorId },
      select: { operating_hours: true, breaks: true, holidays: true, status: true },
    });

    if (!profile) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    // Audit: same visibility rule as createBooking. An unapproved garage, or one
    // past its subscription grace, is hidden from customers, so its slot list
    // must not be readable by id either (stale page / deep link / scraping).
    if (profile.status !== 'approved' || !(await isVendorVisible(vendorId))) {
      return sendError(res, 403, "GARAGE_UNAVAILABLE", "This garage is not available right now.");
    }

    const weekday = WEEKDAYS[dayStart.getUTCDay()];

    // Closed: either the weekday is a declared holiday, or the hours string is
    // absent/unparseable. Both are reported the same way — an empty slot list
    // with closed:true — because from the customer's side "this garage has no
    // usable hours on record" and "this garage is shut" are the same outcome,
    // and guessing default hours for a vendor who never entered any would
    // create bookings nobody is there to honour.
    if (isHoliday(profile.holidays, weekday)) {
      return res.json({ success: true, data: { date: dateStr, closed: true, slots: [] } });
    }

    const generated = generateSlots(profile);
    if (generated.length === 0) {
      return res.json({ success: true, data: { date: dateStr, closed: true, slots: [] } });
    }

    // Bookings reach a vendor only through service.vendorId — Booking itself
    // carries no vendorId column.
    const taken = await prisma.booking.findMany({
      where: {
        service: { vendorId },
        booking_date: { gte: dayStart, lt: dayEnd },
        NOT: { status: { in: SLOT_FREEING_STATUSES } },
      },
      select: { booking_time: true },
    });

    // Normalise BOTH sides: legacy rows hold "2:00 PM" while new rows hold
    // "14:00", and a raw string comparison would silently mark every legacy
    // booking's slot as free.
    const takenTimes = new Set(
      taken.map((b) => toCanonicalTime(b.booking_time)).filter(Boolean)
    );

    // Past slots on today's date are not bookable. Compared in IST, the
    // timezone the business actually operates in — using server-local time
    // would open or close slots by hours depending on where this runs.
    const nowIST = getISTDate();
    const todayIST = `${nowIST.getFullYear()}-${String(nowIST.getMonth() + 1).padStart(2, "0")}-${String(nowIST.getDate()).padStart(2, "0")}`;
    const isToday = todayIST === dateStr;
    const nowMinutes = nowIST.getHours() * 60 + nowIST.getMinutes();

    const slots = generated
      .filter((slot) => {
        if (!isToday) return true;
        const [h, m] = slot.time.split(":").map(Number);
        return h * 60 + m > nowMinutes;
      })
      .map((slot) => ({ ...slot, available: !takenTimes.has(slot.time) }));

    res.json({ success: true, data: { date: dateStr, closed: false, slots } });
  } catch (error) {
    console.error("getVendorSlots error:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
};

// @desc    Get payment by bookingId
// @route   GET /service_api/bookings/:bookingId/payment
export const getPaymentByBooking = async (req, res) => {
  try {
    // parseIdParam, not parseInt: parseInt("12abc") is 12 and an id past
    // INT4 reached Prisma as a 500 (see util/parseIdParam.js).
    const bookingId = parseIdParam(req.params.bookingId);
    if (bookingId === null) {
      return res.status(400).json({ message: "Invalid bookingId" });
    }
    // Only allow if user owns the booking
    const booking = await prisma.booking.findFirst({
      where: { id: bookingId, userId: req.user.id },
      include: { payment: true }
    });
    if (!booking) {
      return res.status(404).json({ message: "Booking not found or not authorized" });
    }
    if (!booking.payment) {
      return res.status(404).json({ message: "No payment found for this booking" });
    }
    res.json(booking.payment);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Get bookings for logged in user
// @route   GET /service_api/user/bookings/
export const getUserBookings = async (req, res) => {
  try {
    // query params
    // limit is caller-supplied and had no ceiling -- unlike every sibling
    // list endpoint in this codebase (reviewController.getReviews, etc.) -- so
    // ?limit=999999 paged through a user's entire booking history in one
    // query (audit #25). Capped at 200 rather than the usual 100: BookingList
    // and Profile in user_keplix both explicitly request limit=200 today for
    // an unpaginated "all bookings" view, and this must not silently
    // truncate that.
    const { page: rawPage = 1, search } = req.query;
    const page = Math.max(1, parseInt(rawPage) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    let where = { userId: req.user.id };
    if (search) {
      where.OR = [
        {
          service: {
            name: { contains: search, mode: "insensitive" },
          },
        },
        {
          notes: { contains: search, mode: "insensitive" },
        },
        {
          status: { contains: search, mode: "insensitive" },
        },
      ];
    }

    const bookings = await prisma.booking.findMany({
      where,
      skip: Number(skip),
      // Review fix: `limit` is already capped at 200 above (deliberately, for
      // user_keplix BookingList/Profile which ask for 200). Re-clamping to 100
      // here silently truncated those screens.
      take: limit,
      include: {
        service: {
          include: { vendor: PUBLIC_VENDOR_INCLUDE }, // audit #65: fetch only public columns at the query level (also stripVendorSecrets'd below as belt-and-braces)
        },
        // Refunds ride along with the payment so the app can answer "where is
        // my money" without a second round trip — which is what most refund
        // support contacts actually are.
        payment: { include: { refunds: true } },
        // The customer app shows "which car is this for" on the booking card.
        // createBooking has always written this row, but no read path included
        // it, so the app had no way to render the vehicle at all.
        bookingVehicle: { include: { vehicle: { select: VEHICLE_SUMMARY_SELECT } } },
        // Without this the customer app cannot see that the vendor has asked to
        // start early, so respondToEarlyStart could never be reached and the
        // vendor-side request would dead-end.
        earlyStart: true,
        // Pricing v2: pricing_flow on every row (see withPricingFlow).
        ...PRICING_FLOW_INCLUDE,
      },
      orderBy: { booking_date: "desc" },
    });

    const total = await prisma.booking.count({ where });

    const formattedBookings = bookings.map((booking) => ({
      ...withPricingFlow(booking),
      service: {
        ...booking.service,
        image_url: booking.service.image_url
          ? `${req.protocol}://${req.get("host")}${booking.service.image_url}`
          : null,
        image: booking.service.image_url
          ? `${req.protocol}://${req.get("host")}${booking.service.image_url}`
          : null,
        vendor_name:
          booking.service.vendor?.vendorProfile?.business_name || "Vendor",
        vendor_image: booking.service.vendor?.vendorProfile?.image
          ? `${req.protocol}://${req.get("host")}${booking.service.vendor.vendorProfile.image}`
          : null,
        cover_image: booking.service.vendor?.vendorProfile?.cover_image
          ? `${req.protocol}://${req.get("host")}${booking.service.vendor.vendorProfile.cover_image}`
          : null,
      },
      refund: buildRefundView({ booking, payment: booking.payment }),
    }));

    // Strip vendor bank/contact/password: ...booking.service carries the
    // included vendor + vendorProfile even for the customer's own bookings.
    res.json(formattedBookings.map(stripVendorSecrets));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Get single booking
// @route   GET /service_api/user/:userId/bookings/:id
export const getSingleBooking = async (req, res) => {
  try {
    // A non-numeric id used to reach Prisma as NaN and come back as a 500.
    const bookingId = parseIdParam(req.params.id);
    if (bookingId === null) {
      return res.status(400).json({ message: "Invalid booking id" });
    }
    // Ownership must come from the authenticated user, not the URL param
    // (req.params.userId is attacker-controlled).
    const userId = req.user.id;

    const booking = await prisma.booking.findFirst({
      where: {
        id: bookingId,
        userId: userId // Ensure user owns this booking
      },
      include: {
        service: {
          include: { vendor: PUBLIC_VENDOR_INCLUDE }, // audit #65: fetch only public columns at the query level (also stripVendorSecrets'd below as belt-and-braces)
        },
        payment: { include: { refunds: true } },
        review: true,
        bookingVehicle: { include: { vehicle: { select: VEHICLE_SUMMARY_SELECT } } },
        // Without this the customer app cannot see that the vendor has asked to
        // start early, so respondToEarlyStart could never be reached and the
        // vendor-side request would dead-end.
        earlyStart: true,
        ...PRICING_FLOW_INCLUDE,
      },
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    res.json(stripVendorSecrets({ ...withPricingFlow(booking), refund: buildRefundView({ booking, payment: booking.payment }) }));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc    What a customer would get back if they cancelled this booking now
// @route   GET /service_api/user/:userId/bookings/:id/cancellation-preview
//
// Read-only. Exists so the cancel screen can state the exact figure BEFORE the
// customer commits, rather than letting them discover afterwards that the
// refund was short by the gateway fee. Same resolver the real cancellation
// uses, so the preview and the outcome cannot disagree.
export const getCancellationPreview = async (req, res) => {
  try {
    // A non-numeric id used to reach Prisma as NaN and come back as a 500.
    const bookingId = parseIdParam(req.params.id);
    if (bookingId === null) {
      return res.status(400).json({ message: "Invalid booking id" });
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { payment: true },
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (booking.userId !== req.user.id) {
      return res.status(403).json({ message: "Not authorized for this booking" });
    }

    const decision = await resolveCancellationRefund({
      booking,
      payment: booking.payment,
    });

    res.json({
      // false here covers both "nothing was paid" and "too late to
      // auto-refund" — the app decides which message to show from `code`.
      refundable: decision.eligible,
      amount: decision.amount ?? null,
      feeDeducted: decision.feeDeducted ?? 0,
      code: decision.code,
      message: decision.reason,
      etaText: REFUND_ETA_TEXT,
      // Distinguishes "no money involved at all" (show nothing) from "paid but
      // needs review" (show the review wording, never an amount).
      wasPaid: booking.payment?.status === 'success',
    });
  } catch (error) {
    console.error("Cancellation preview error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

export const MAX_OPEN_PENDING_PER_USER = 5;

// @desc    Create a new booking request (vendor must accept before payment)
// @route   POST /service_api/bookings/
export const createBooking = async (req, res) => {

    const { serviceId, booking_date, booking_time, notes, vehicleId } = req.body;

    try {
        // Resolve the vehicle (if one was sent) and its segment price BEFORE
        // creating anything, so a bad vehicleId fails the request cleanly
        // instead of leaving a half-formed booking.
        let vehicle = null;
        if (vehicleId) {
            vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
            // Ownership check: a vehicleId is only trustworthy if it actually
            // belongs to the caller. Without this, any authenticated user could
            // attach ANY vehicle row (and therefore its segment/history) to
            // their own booking.
            if (!vehicle || vehicle.ownerUserId !== req.user.id) {
                return res.status(403).json({ message: "Vehicle not found or not yours" });
            }
        }

        const service = await prisma.service.findUnique({
            where: { id: serviceId },
            include: { segmentPrices: true, priceLines: true },
        });
        if (!service) {
            return res.status(404).json({ message: "Service not found" });
        }

        // B-03 (audit 2026-12-03): a vendor cannot book their own service (fake
        // reviews/earnings), and a customer cannot flood a garage with pending
        // requests: max MAX_OPEN_PENDING_PER_USER overall, 1 per user+service.
        if (service.vendorId === req.user.id) {
            return res.status(403).json({ message: "You cannot book your own service.", code: "SELF_BOOKING_NOT_ALLOWED" });
        }
        {
            const pendingMine = await prisma.booking.findMany({
                where: { userId: req.user.id, status: "pending" },
                select: { serviceId: true },
                take: MAX_OPEN_PENDING_PER_USER + 1,
            });
            if (pendingMine.some((b) => b.serviceId === service.id)) {
                return res.status(409).json({ message: "You already have a pending request for this service.", code: "DUPLICATE_PENDING_BOOKING" });
            }
            if (pendingMine.length >= MAX_OPEN_PENDING_PER_USER) {
                return res.status(429).json({ message: "You have too many pending booking requests. Wait for garages to respond or cancel some.", code: "TOO_MANY_PENDING_BOOKINGS" });
            }
        }

        // Snapshot the price NOW, at the segment this vehicle resolves to. This
        // is what BookingVehicle.price_snapshot exists for: the vendor editing
        // segment prices tomorrow must not change what this booking charges.
        const priceSnapshot = resolveServiceAmount(service, vehicle?.segment ?? null);

        // booking_time arrives as free text ("2:00 PM" from older clients,
        // "14:00" from the current one). Everything downstream — the conflict
        // check below, the slots endpoint, the vendor's day view — compares
        // times as strings, so it is stored canonically and compared
        // canonically. Unparseable input is rejected here rather than written
        // as an uncomparable string that would silently never conflict with
        // anything.
        const canonicalTime = toCanonicalTime(booking_time);
        if (!canonicalTime) {
            return res.status(400).json({ message: "Invalid booking time" });
        }
        const bookingDate = new Date(booking_date);
        if (isNaN(bookingDate.getTime())) {
            return res.status(400).json({ message: "Invalid booking date" });
        }

        // Reject a booking whose date+time has already passed. updateBooking's
        // reschedule path has always had this guard (see the identical check
        // there), but createBooking never did, so a customer could POST a
        // booking_date days in the past and it would be accepted with status
        // 'pending' -- silently invisible to the vendor's day view and
        // impossible to ever fulfil (audit: bookingcust flow, 2026-09-28).
        // Compared in IST, same as the rest of the scheduling code, not the
        // container's clock.
        {
            const nowIst = getISTDate();
            const bookingMinutes = parseTimeToMinutes(canonicalTime);
            const target = new Date(bookingDate);
            if (Number.isFinite(bookingMinutes)) {
                target.setHours(Math.floor(bookingMinutes / 60), bookingMinutes % 60, 0, 0);
            }
            if (target < nowIst) {
                return res.status(400).json({ message: "Cannot book a time in the past." });
            }
        }

        // The calendar day this booking is for -- the same key getVendorSlots
        // filters on and the advisory lock below is keyed on.
        const bookingDateKey = bookingDayKey(bookingDate);

        // Opening-hours check. Without it any parseable time was accepted: a
        // client could book 14:15 (between two slots, so neither slot's clash
        // check ever saw it), 23:00, a lunch break, or a closed weekday. The
        // rule is exactly the slot list the customer is shown, so a booking
        // made through the slot picker always passes.
        {
            const profile = await prisma.vendorProfile.findUnique({
                where: { userId: service.vendorId },
                select: { ...SLOT_PROFILE_SELECT, status: true },
            });
            // Audit 2026-11-07: an unapproved (self-registered) vendor is
            // hidden from listings, and could never accept the booking
            // (requireApprovedVendor) -- refuse it here too rather than
            // leaving the customer's request stuck in pending.
            if (profile && profile.status !== 'approved') {
                return res.status(400).json({ message: "This garage is not accepting bookings yet.", code: "VENDOR_NOT_APPROVED" });
            }
            // Subscription (2026-11-22 decision): a garage past its 7-day grace is
            // hidden from customers, so it cannot take new bookings either.
            if (!(await isVendorVisible(service.vendorId))) {
                return sendError(res, 403, "GARAGE_UNAVAILABLE", "This garage is not available right now.");
            }
            const slotCheck = checkSlotBookable(profile, bookingDateKey, canonicalTime);
            if (!slotCheck.ok) {
                return res.status(400).json({ message: slotCheck.message, code: slotCheck.code });
            }
        }

        // Booking + BookingVehicle together: a booking that priced against a
        // vehicle but has no snapshot row (or vice versa) is an inconsistent
        // state neither payment code path can safely reason about.

        // Pricing v2 (docs/PRICING_V2_API.md section 2): a booking created at
        // or after PlatformSettings.pricingV2From gets a BookingQuote, which is
        // what makes it "v2". A settings read failure falls back to legacy:
        // the legacy flow is the one every existing client already handles,
        // so failing open to it never strands a booking.
        let quoteSnapshot = null;
        try {
            if (await isPricingV2ActiveFor(new Date())) {
                quoteSnapshot = buildQuoteSnapshot(service, vehicle?.segment ?? null, priceSnapshot);
            }
        } catch (settingsError) {
            console.error("createBooking: pricing v2 check failed, booking stays legacy:", settingsError?.message);
        }

        const booking = await prisma.$transaction(async (tx) => {
            // === DOUBLE-BOOKING GUARD ===
            // There is no unique constraint covering (vendor, date, time).
            //
            // The read (findFirst below) and the insert (create below) being
            // inside the SAME $transaction does NOT make them atomic against
            // each other — Postgres's default (and Prisma's default)
            // isolation is READ COMMITTED, not SERIALIZABLE. Two concurrent
            // transactions both take their snapshot before either commits its
            // insert, both see no clash, and both insert. A prior version of
            // this comment claimed this was "one atomic unit against the same
            // snapshot" -- it was not, and this class of bug (same slot, two
            // customers, vendor finds out on the day) was still reachable.
            //
            // pg_advisory_xact_lock serialises concurrent bookings for the
            // SAME (vendor, date, time) key for the lifetime of this
            // transaction: the second concurrent request blocks here until
            // the first commits or rolls back, so its findFirst below is
            // guaranteed to see the first request's insert (or its absence,
            // if it rolled back). Different slots use different lock keys and
            // never block each other. This is a code-only fix (no migration)
            // -- see the audit's preferred fix (a real partial unique index)
            // for the more robust alternative once the migration-history
            // cutover in prisma/MIGRATION_CUTOVER.md is complete.
            // $executeRaw, NOT $queryRaw: pg_advisory_xact_lock returns `void`, and
            // Prisma's $queryRaw cannot deserialize a void column — it throws
            // "Failed to deserialize column of type 'void'" (P2010). Through
            // $queryRaw this lock made EVERY booking creation, reschedule and
            // early-start respond 500 in production. $executeRaw discards the
            // result, which is all a lock needs. (Also true of the other two lock
            // sites below.)
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-slot:${service.vendorId}:${bookingDateKey}:${canonicalTime}`}))`;

            // Both time representations are matched because legacy rows still
            // hold "2:00 PM" — comparing only the canonical form would let a
            // new booking land on top of every pre-existing one.
            // The 12-hour label ("2:00 PM") is what legacy rows hold, so it
            // must be in the list even when the REQUEST arrived canonical
            // ("14:00") — matching only the canonical form and the raw request
            // string let a new "14:00" booking land straight on top of an
            // existing "2:00 PM" row.
            const timeVariants = slotTimeVariants(canonicalTime, booking_time);

            const clash = await tx.booking.findFirst({
                where: {
                    // Bookings reach a vendor only via service.vendorId —
                    // Booking has no vendorId column of its own.
                    service: { vendorId: service.vendorId },
                    // Whole calendar day, not an exact timestamp: a row stored
                    // with any time-of-day component never compared equal to a
                    // UTC-midnight one for the same day, so the clash went
                    // unseen. Same window getVendorSlots uses.
                    booking_date: bookingDayRange(bookingDateKey),
                    booking_time: { in: timeVariants },
                    NOT: { status: { in: ['cancelled', 'rejected'] } },
                },
                select: { id: true },
            });

            if (clash) {
                // Surfaced as 409 by the caller. Thrown rather than returned so
                // the transaction rolls back and nothing is written.
                const conflictError = new Error(
                    "That slot has just been booked and is no longer available. Please pick another time."
                );
                conflictError.statusCode = 409;
                throw conflictError;
            }

            const created = await tx.booking.create({
                data: {
                    userId: req.user.id,
                    serviceId: serviceId, // Already validated as number by Zod
                    booking_date: bookingDate,
                    booking_time: canonicalTime,
                    notes,
                    vendor_status: 'pending', // Vendor must accept/reject
                    status: 'pending', // Overall status
                    conversation: {
                        create: {} // Automatically create a conversation for this booking
                    }
                },
                include: {
                    service: true,
                    // Security A-022: customer fields only -- never the password hash, push tokens or ID-proof images.
                    user: { select: SAFE_CUSTOMER_SELECT },
                }
            });

            await tx.bookingVehicle.create({
                data: {
                    bookingId: created.id,
                    vehicleId: vehicle?.id ?? null,
                    segment: vehicle?.segment ?? null,
                    price_snapshot: priceSnapshot,
                },
            });

            // Same transaction as the BookingVehicle snapshot: a v2 booking
            // without its quote would silently behave as legacy.
            if (quoteSnapshot) {
                await tx.bookingQuote.create({
                    data: {
                        bookingId: created.id,
                        ...quoteSnapshot.quote,
                        lines: { create: quoteSnapshot.lines },
                    },
                });
            }

            return created;
        });

        // Notify Vendor about new request via Queue. The booking itself is
        // already committed above — a Redis/queue outage (e.g. the Upstash
        // request-quota errors seen in production) must not turn an already-
        // successful booking into a 500 for the user. Best-effort only.
        if (booking.service && booking.service.vendorId) {
            try {
                const newRequest = renderNotification(NOTIFICATION_TYPES.NEW_BOOKING_ALERT, {
                    customerName: booking.user?.userProfile?.name,
                    serviceName: booking.service?.name,
                    bookingDate: booking_date,
                    bookingId: booking.id,
                });
                await addNotificationJob({
                    type: newRequest.type,
                    recipientId: booking.service.vendorId,
                    title: newRequest.title,
                    body: newRequest.body,
                    metadata: { type: newRequest.type, data: newRequest.data, bookingId: booking.id },
                    socketEvent: "new_service_request",
                    socketData: {
                        bookingId: booking.id,
                        service: booking.service.name,
                        userName: booking.user.userProfile?.name || 'User',
                        date: booking_date,
                        time: booking_time,
                        message: "You have a new service request! Please accept or reject."
                    }
                });
            } catch (notifyError) {
                console.error('Failed to queue NEW_BOOKING_ALERT for booking', booking.id, notifyError);
            }
        }

        res.status(201).json({
            ...booking,
            message: "Service request sent to vendor. Waiting for acceptance."
        });
    } catch (error) {
        // The double-booking guard throws from inside the transaction so the
        // whole thing rolls back; it is a client-visible conflict, not a bug.
        if (error?.statusCode === 409) {
            return res.status(409).json({ message: error.message, code: 'SLOT_TAKEN' });
        }
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Check if booking request was accepted by vendor (for payment)
// @route   GET /service_api/user/:userId/bookings/:id/can-pay
export const canProceedToPayment = async (req, res) => {
  // A non-numeric id used to reach Prisma as NaN and come back as a 500.
  const bookingId = parseIdParam(req.params.id);
  if (bookingId === null) {
    return res.status(400).json({ message: "Invalid booking id" });
  }

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        service: true,
        payment: true,
        ...V2_AMOUNT_INCLUDE,
      }
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // Ensure user owns the booking
    if (booking.userId !== req.user.id) {
      return res.status(403).json({ message: "Not authorized" });
    }

    // PAY AT THE GARAGE (owner decision 2026-11-22): customers no longer pay
    // through the app, so this is always false. `reason` tells the app to show
    // "pay the garage" instead of a Pay button. The endpoint stays because
    // shipped app builds call it before showing payment UI.
    const canPay = false;
    const reason = 'PAY_AT_GARAGE';

    res.json({
      canPay,
      reason,
      vendor_status: booking.vendor_status,
      status: booking.status,
      hasPayment: !!booking.payment,
      booking
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Update/Cancel booking
// @route   PUT /service_api/user/:userId/bookings/update/:id
export const updateBooking = async (req, res) => {
  const { status, booking_date, booking_time, notes } = req.body;
  // A non-numeric id used to reach Prisma as NaN and come back as a 500.
  const bookingId = parseIdParam(req.params.id);
  if (bookingId === null) {
    return res.status(400).json({ message: "Invalid booking id" });
  }

  if (status && !isValidBookingStatus(status)) {
    return res.status(400).json({ message: `Invalid status: ${status}` });
  }

  // Same normalisation as createBooking: a reschedule must not reintroduce a
  // free-text time that the slot and conflict checks cannot see.
  let canonicalTime;
  if (booking_time) {
    canonicalTime = toCanonicalTime(booking_time);
    if (!canonicalTime) {
      return res.status(400).json({ message: "Invalid booking time" });
    }
  }

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      // Payment is needed to decide a cancellation refund below. Loaded here
      // rather than re-queried later so the refund decision sees the booking
      // exactly as it was BEFORE the cancellation was written.
      //
      // service is needed for the reschedule conflict check: bookings reach a
      // vendor only through service.vendorId, and an undefined vendorId in that
      // query would mean "no vendor filter" -- i.e. every vendor's bookings would
      // count as a clash.
      include: { payment: true, service: { select: { vendorId: true } } },
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // Ensure user owns the booking
    if (booking.userId !== req.user.id) {
      return res
        .status(403)
        .json({ message: "Not authorized to update this booking" });
    }

    // Defence in depth behind the validator's enum.
    //
    // The validator now permits only 'cancelled' here, but this endpoint is
    // reachable at two URLs and the enum has been widened before by accident, so
    // the invariant is restated where it is enforced rather than relying solely
    // on the schema. Anything a customer does not own belongs to the vendor
    // endpoint.
    if (status && status !== "cancelled") {
      return res.status(403).json({
        message: "Customers may only cancel a booking. Other status changes are made by the workshop.",
      });
    }

    // Which states a cancellation may still be made from.
    //
    // Owner-approved booking-flow plan (2026-10-20): only before work starts --
    // pending, confirmed, scheduled (USER_CANCELLABLE_STATUSES). This used to
    // be a block-list (completed/cancelled/service_completed/user_confirmed/
    // disputed), which left in_progress cancellable mid-job. 409 rather than
    // the old 400: the request is well-formed, it just conflicts with where the
    // booking now is -- the same answer the guarded write below gives when the
    // status changes underneath us.
    const isCancel = status === "cancelled";
    if (isCancel && !USER_CANCELLABLE_STATUSES.includes(booking.status)) {
      return res.status(409).json({
        message: `Cannot cancel a booking that is already ${booking.status}.`,
        code: "BOOKING_NOT_CANCELLABLE",
      });
    }

    // Reschedule guards.
    //
    // createBooking checks slot conflicts inside a transaction (see the
    // timeVariants/clash block above), but this path wrote booking_date and
    // booking_time with no equivalent check at all -- so a reschedule could land
    // on a slot another customer already held, or in the past. Same matching
    // rules as createBooking, including the legacy 12-hour label, because
    // existing rows store the time in either form and matching only the
    // canonical value lets a "14:00" reschedule sit on top of a "2:00 PM" row.
    //
    // A cancel is never also a reschedule: moving a booking that is being
    // cancelled is meaningless, and letting the date fields ride along used to
    // run a slot lock + clash check for a booking that was about to free its
    // slot anyway.
    const isReschedule = !isCancel && Boolean(booking_date || canonicalTime);
    if (isReschedule && !USER_RESCHEDULABLE_STATUSES.includes(booking.status)) {
      return res.status(409).json({
        message: `Cannot reschedule a booking that is already ${booking.status}.`,
        code: "BOOKING_NOT_RESCHEDULABLE",
      });
    }

    let updatedBooking;
    if (isReschedule) {
      const targetDate = booking_date ? new Date(booking_date) : booking.booking_date;
      // Canonicalise the stored time too: a legacy row holds "2:00 PM", and
      // using it raw as the lock key / slot check would never match the
      // canonical "14:00" a fresh createBooking locks on.
      const targetTime = canonicalTime || toCanonicalTime(booking.booking_time);

      if (Number.isNaN(targetDate.getTime())) {
        return res.status(400).json({ message: "Invalid booking date" });
      }
      if (!targetTime) {
        return res.status(400).json({ message: "Invalid booking time" });
      }

      // Compare against IST like the rest of the scheduling code, not the
      // container's clock.
      const nowIst = getISTDate();
      const targetMinutes = parseTimeToMinutes(targetTime);
      const target = new Date(targetDate);
      if (Number.isFinite(targetMinutes)) {
        target.setHours(Math.floor(targetMinutes / 60), targetMinutes % 60, 0, 0);
      }
      if (target < nowIst) {
        return res.status(400).json({ message: "Cannot reschedule to a time in the past." });
      }

      if (!booking.service?.vendorId) {
        // Cannot scope the conflict query without it; refusing beats running a
        // query that would match every vendor.
        return res.status(500).json({ message: "Could not verify slot availability." });
      }

      const targetDateKey = bookingDayKey(targetDate);

      // Same opening-hours rule as createBooking: a reschedule may only move a
      // booking onto a slot the customer could have picked in the first place.
      const profile = await prisma.vendorProfile.findUnique({
        where: { userId: booking.service.vendorId },
        select: SLOT_PROFILE_SELECT,
      });
      const slotCheck = checkSlotBookable(profile, targetDateKey, targetTime);
      if (!slotCheck.ok) {
        return res.status(400).json({ message: slotCheck.message, code: slotCheck.code });
      }

      const timeVariants = slotTimeVariants(targetTime);

      // Same check-then-act race createBooking already guards against
      // (audit #109): two concurrent reschedules onto the same free slot
      // both see no clash under READ COMMITTED and both commit. Reuses the
      // identical pg_advisory_xact_lock keyed on (vendor, date, time) so a
      // reschedule and a fresh createBooking targeting the same slot also
      // serialise against each other, not just two reschedules.
      try {
        updatedBooking = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-slot:${booking.service.vendorId}:${targetDateKey}:${targetTime}`}))`;

          const clash = await tx.booking.findFirst({
            where: {
              id: { not: bookingId },
              service: { vendorId: booking.service.vendorId },
              // Whole calendar day, same window as createBooking/getVendorSlots.
              booking_date: bookingDayRange(targetDateKey),
              booking_time: { in: timeVariants },
              NOT: { status: { in: ['cancelled', 'rejected'] } },
            },
            select: { id: true },
          });

          if (clash) {
            const err = new Error("That slot is already booked. Please pick another time.");
            err.statusCode = 409;
            throw err;
          }

          // Guarded write: the status check above was a pre-read, and the
          // vendor or the activation cron can move the booking on before this
          // commits. Without the WHERE, a reschedule landing after the job had
          // started would quietly move an in_progress booking to another day.
          const { count } = await tx.booking.updateMany({
            where: { id: bookingId, status: { in: USER_RESCHEDULABLE_STATUSES } },
            data: {
              booking_date: booking_date ? new Date(booking_date) : undefined,
              booking_time: canonicalTime || undefined,
              notes: notes || undefined,
            },
          });
          if (count === 0) {
            const err = new Error("This booking can no longer be rescheduled.");
            err.statusCode = 409;
            throw err;
          }

          return tx.booking.findUnique({
            where: { id: bookingId },
            include: { service: true },
          });
        });
      } catch (err) {
        if (err.statusCode === 409) {
          return res.status(409).json({ message: err.message });
        }
        throw err;
      }
    } else if (isCancel) {
      // Guarded write, for the same reason as the reschedule above: the
      // vendor starting the job or the expiry cron cancelling between the
      // pre-read and this write must win, not be overwritten. A 0 count means
      // the booking left the cancellable states in the meantime.
      const { count } = await prisma.booking.updateMany({
        where: { id: bookingId, status: { in: USER_CANCELLABLE_STATUSES } },
        data: {
          status: "cancelled",
          notes: notes || undefined,
        },
      });
      if (count === 0) {
        return res.status(409).json({
          message: "This booking can no longer be cancelled.",
          code: "BOOKING_NOT_CANCELLABLE",
        });
      }

      // A pending early-start offer belongs to a booking that no longer
      // exists. Left pending, the vendor's request still showed as awaiting
      // the customer and could be accepted later (the accept path now
      // re-checks the booking status too, but the offer itself should not
      // linger). Best-effort: the cancellation has already committed.
      try {
        await prisma.bookingEarlyStart.updateMany({
          where: { bookingId, status: "pending" },
          data: { status: "declined", responded_at: new Date() },
        });
      } catch (earlyStartError) {
        console.error('Failed to decline pending early-start for cancelled booking', bookingId, earlyStartError);
      }

      updatedBooking = await prisma.booking.findUnique({
        where: { id: bookingId },
        include: { service: true },
      });
    } else {
      // Notes-only edit: no status or schedule change, so there is no state
      // transition to guard.
      updatedBooking = await prisma.booking.update({
        where: { id: bookingId },
        data: {
          notes: notes || undefined,
        },
        include: { service: true }
      });
    }

    // === CANCELLATION REFUND ===
    // Uses `booking` (pre-update) deliberately: resolveCancellationRefund
    // decides from the status the booking had BEFORE it became 'cancelled'.
    // Reading updatedBooking here would make every cancellation look like it
    // came from 'cancelled' and nothing would ever qualify.
    //
    // Best-effort for the same reason as the notifications below: the
    // cancellation is already committed, and a gateway failure must not turn a
    // successful cancellation into a 500. executeCancellationRefund does not
    // throw, but the extra guard costs nothing and keeps the invariant local.
    let refundOutcome = null;
    if (status === "cancelled") {
      try {
        refundOutcome = await executeCancellationRefund({
          booking,
          payment: booking.payment,
        });

        // Tell the customer what is happening to their money.
        //
        // Three cases, and the distinction matters: a refund actually issued
        // (quote the amount and the ETA), a paid cancellation that was too
        // late to auto-refund (say it's under review, quote NO amount — we
        // have not committed to paying anything), and an unpaid cancellation
        // (say nothing about money at all).
        //
        // The deep link uses screen/params rather than bookingId: the
        // bookingId branch in services/pushNotifications.js navigates to
        // BookingDetails with only an id, and that screen renders null without
        // the full booking object.
        const refundNotification = refundOutcome?.refunded
          ? renderNotification(NOTIFICATION_TYPES.REFUND_ISSUED, {
              amount: refundOutcome.amount,
              etaText: REFUND_ETA_TEXT,
              bookingId: booking.id,
            })
          : booking.payment?.status === 'success'
            ? renderNotification(NOTIFICATION_TYPES.REFUND_UNDER_REVIEW, {
                bookingId: booking.id,
              })
            : null;

        if (refundNotification) {
          try {
            await addNotificationJob({
              type: refundNotification.type,
              recipientId: booking.userId,
              title: refundNotification.title,
              body: refundNotification.body,
              metadata: {
                type: refundNotification.type,
                data: refundNotification.data,
                bookingId: booking.id,
                screen: 'BookingList',
                params: { initialTab: 'cancelled' },
              },
              socketEvent: "refund_issued",
              socketData: { bookingId: booking.id, amount: refundOutcome?.amount ?? null },
            });
          } catch (notifyError) {
            console.error('Failed to queue REFUND_ISSUED for booking', booking.id, notifyError);
          }
        }

        // The vendor was already paid for this booking, so the refunded amount
        // is now owed back by them and there is no automatic mechanism for
        // that. Phase 2's payout hold makes this rare; when it does happen it
        // must be loud rather than silent.
        if (refundOutcome?.payoutAlreadySettled) {
          console.error(
            `[MANUAL ACTION] Booking ${booking.id} refunded after vendor payout was settled — ` +
            `₹${refundOutcome.amount} must be recovered from the vendor.`
          );
        }
      } catch (refundError) {
        console.error('Cancellation refund hook failed for booking', booking.id, refundError);
      }
    }

    // The booking row is already updated above at this point — a Redis/queue
    // outage must not turn an already-successful update into a 500 for the
    // user, so each notification is best-effort and independently caught.
    if (status === "cancelled") {
        // Queue cancellation notification for vendor
        try {
            const vendorCancelled = renderNotification(
                NOTIFICATION_TYPES.BOOKING_CANCELLED_BY_CUSTOMER,
                { serviceName: updatedBooking.service?.name, bookingId: updatedBooking.id }
            );
            await addNotificationJob({
                type: vendorCancelled.type,
                recipientId: updatedBooking.service.vendorId,
                title: vendorCancelled.title,
                body: vendorCancelled.body,
                metadata: { type: vendorCancelled.type, data: vendorCancelled.data },
                socketEvent: "booking_cancelled",
                socketData: {
                    bookingId: updatedBooking.id,
                    service: updatedBooking.service.name,
                    message: "This booking was cancelled by the user."
                }
            });
        } catch (notifyError) {
            console.error('Failed to queue BOOKING_CANCELLED for booking', updatedBooking.id, notifyError);
        }
    }

    // Queue update notification for user and vendor via Queue
    // Notify the user who made the change
    try {
        await addNotificationJob({
            type: 'BOOKING_UPDATED',
            recipientId: req.user.id,
            socketEvent: "booking_updated",
            socketData: {
                bookingId: updatedBooking.id,
                action: status === "cancelled" ? "cancelled" : "updated",
                message: status === "cancelled" ? "Your booking was cancelled" : "Your booking was updated"
            }
        });
    } catch (notifyError) {
        console.error('Failed to queue BOOKING_UPDATED for booking', updatedBooking.id, notifyError);
    }

    // Notify the vendor if it's not a cancellation (vendors get specific cancellation events)
    if (status !== "cancelled") {
        try {
            await addNotificationJob({
                type: 'BOOKING_RESCHEDULED',
                recipientId: updatedBooking.service.vendorId,
                socketEvent: "booking_updated",
                socketData: {
                    bookingId: updatedBooking.id,
                    action: "rescheduled",
                    message: `Booking for ${updatedBooking.service.name} was rescheduled by the user`
                }
            });
        } catch (notifyError) {
            console.error('Failed to queue BOOKING_RESCHEDULED for booking', updatedBooking.id, notifyError);
        }
    }

    // Surface the refund in the SAME shape the bookings list uses, so the
    // cancel screen and the booking list can't disagree about what the
    // customer is owed. Re-read the payment (with refunds) rather than
    // reconstructing it from refundOutcome — the refund row is the source of
    // truth, and this way a refund that failed shows as failed here too.
    let refundView = null;
    if (status === "cancelled") {
      try {
        const paymentWithRefunds = await prisma.payment.findFirst({
          where: { bookingId },
          include: { refunds: true },
        });
        refundView = buildRefundView({
          booking: updatedBooking,
          payment: paymentWithRefunds,
        });
      } catch (viewError) {
        console.error('Failed to build refund view for booking', bookingId, viewError);
      }
    }

    res.json(refundView ? { ...updatedBooking, refund: refundView } : updatedBooking);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};


// @desc    Customer accepts or declines the vendor's early-start request
// @route   POST /service_api/user/:userId/bookings/:id/early-start/respond
// @body    { accept: boolean }
export const respondToEarlyStart = async (req, res) => {
  try {
    // parseIdParam, not parseInt: parseInt("12abc") is 12 and an id past
    // INT4 reached Prisma as a 500 (see util/parseIdParam.js).
    const bookingId = parseIdParam(req.params.id);
    if (bookingId === null) {
      return res.status(400).json({ success: false, message: "Invalid booking id" });
    }

    const accept = req.body?.accept === true;

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { service: true, earlyStart: true },
    });

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    if (booking.userId !== req.user.id) {
      return res.status(403).json({ success: false, message: "Not authorized for this booking" });
    }
    if (!booking.earlyStart || booking.earlyStart.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: "There is no pending early-start request for this booking",
      });
    }

    if (!accept) {
      await prisma.bookingEarlyStart.update({
        where: { bookingId },
        data: { status: 'declined', responded_at: new Date() },
      });

      try {
        const esDeclined = renderNotification(NOTIFICATION_TYPES.EARLY_START_DECLINED, {
          serviceName: booking.service?.name,
          bookingId,
        });
        await addNotificationJob({
          type: esDeclined.type,
          recipientId: booking.service.vendorId,
          title: esDeclined.title,
          body: esDeclined.body,
          metadata: { type: esDeclined.type, data: esDeclined.data, bookingId },
          socketEvent: "early_start_declined",
          socketData: { bookingId },
        });
      } catch (notifyError) {
        console.error('Failed to queue EARLY_START_DECLINED for booking', bookingId, notifyError);
      }

      return res.json({
        success: true,
        booking,
        message: "Early start declined. Your original time stands.",
      });
    }

    const startedAt = new Date();

    // One transaction: moving the booking to in_progress and marking the
    // request accepted are the same decision. Half of it landing would leave a
    // job that is running against a request still showing as pending.
    //
    // Moving booking_time to the earlier slot is what "frees the original
    // slot": slot occupancy is derived from booking_time (see getVendorSlots),
    // so the later window becomes bookable again the moment this commits.
    //
    // The vendor's early-start request was created against a slot that was
    // free AT THAT TIME. Minutes or hours can pass before the customer
    // responds, in which case another booking may have already taken that
    // earlier slot for the same vendor -- accepting here would silently
    // double-book it (audit #110). Same advisory-lock pattern as
    // createBooking/reschedule, re-checked inside this transaction.
    // Canonicalised so the lock key matches the one createBooking takes for
    // the same slot even if the offer was stored in the 12-hour form.
    const requestedTime = toCanonicalTime(booking.earlyStart.requested_time) || booking.earlyStart.requested_time;
    const bookingDateKey = bookingDayKey(booking.booking_date);
    const timeVariants = slotTimeVariants(requestedTime, booking.earlyStart.requested_time);

    // The only states an early start can begin from: the vendor has accepted
    // and the job has not started or ended. Re-checked INSIDE the transaction
    // (not just against the pre-read above) because the booking may have been
    // cancelled -- by the customer, the vendor or the expiry cron -- between
    // the vendor's offer and this tap. Accepting then used to flip a cancelled
    // booking straight to in_progress.
    const EARLY_STARTABLE_STATUSES = ['confirmed', 'scheduled'];

    let updated;
    try {
      updated = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-slot:${booking.service.vendorId}:${bookingDateKey}:${requestedTime}`}))`;

        const current = await tx.booking.findUnique({
          where: { id: bookingId },
          select: { status: true, vendor_status: true },
        });
        if (
          !current ||
          current.vendor_status !== 'accepted' ||
          !EARLY_STARTABLE_STATUSES.includes(current.status)
        ) {
          const err = new Error(
            `This booking can no longer be started early (it is ${current?.status ?? 'missing'}).`
          );
          err.statusCode = 409;
          throw err;
        }

        const clash = await tx.booking.findFirst({
          where: {
            id: { not: bookingId },
            service: { vendorId: booking.service.vendorId },
            // Whole calendar day, same window as createBooking/getVendorSlots.
            booking_date: bookingDayRange(bookingDateKey),
            booking_time: { in: timeVariants },
            NOT: { status: { in: ['cancelled', 'rejected'] } },
          },
          select: { id: true },
        });

        if (clash) {
          const err = new Error("That earlier slot has since been booked by someone else.");
          err.statusCode = 409;
          throw err;
        }

        await tx.bookingEarlyStart.update({
          where: { bookingId },
          data: { status: 'accepted', responded_at: startedAt, started_at: startedAt },
        });

        // Guarded as well as re-read above: the re-read narrows the window,
        // the WHERE closes it, since READ COMMITTED re-evaluates it against
        // the latest committed row.
        const { count } = await tx.booking.updateMany({
          where: {
            id: bookingId,
            status: { in: EARLY_STARTABLE_STATUSES },
            vendor_status: 'accepted',
          },
          data: {
            status: 'in_progress',
            booking_time: requestedTime,
          },
        });
        if (count === 0) {
          const err = new Error("This booking can no longer be started early.");
          err.statusCode = 409;
          throw err;
        }

        return tx.booking.findUnique({
          where: { id: bookingId },
          include: {
            service: true,
            earlyStart: true,
            bookingVehicle: { include: { vehicle: { select: VEHICLE_SUMMARY_SELECT } } },
          },
        });
      });
    } catch (err) {
      if (err.statusCode === 409) {
        return res.status(409).json({ success: false, message: err.message });
      }
      throw err;
    }

    try {
      const esAccepted = renderNotification(NOTIFICATION_TYPES.EARLY_START_ACCEPTED, {
        serviceName: booking.service?.name,
        bookingId,
      });
      await addNotificationJob({
        type: esAccepted.type,
        recipientId: booking.service.vendorId,
        title: esAccepted.title,
        body: esAccepted.body,
        metadata: { type: esAccepted.type, data: esAccepted.data, bookingId },
        socketEvent: "early_start_accepted",
        socketData: { bookingId, booking_time: updated.booking_time },
      });
    } catch (notifyError) {
      console.error('Failed to queue EARLY_START_ACCEPTED for booking', bookingId, notifyError);
    }

    res.json({
      success: true,
      booking: updated,
      message: "Early start accepted. Your service is now in progress.",
    });
  } catch (error) {
    console.error("respondToEarlyStart error:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
};
