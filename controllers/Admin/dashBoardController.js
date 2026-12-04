import prisma from "../../util/prisma.js";
import { istDayStart } from "../../util/istDate.js";
import { PAYOUT_DEAD_BOOKING_STATUSES } from "../../util/payoutRules.js";

// L-09: "today" is the IST day (server runs in UTC), not UTC midnight.
// L-10: cancelled bookings are not "bookings today".
const NOT_CANCELLED = { notIn: ["cancelled", "canceled"] };

export const getDashboardMetrics = async (req, res) => {
  try {

    const todayStart = istDayStart();

    const [
      todayGMV,
      platformRevenue,
      bookingsToday,
      activeVendors,
      newUsersToday,
      pendingPayouts,
      todayWalkInGMV,
      walkInCommissionRevenue,
      subscriptionRevenue
    ] = await Promise.all([

      // GMV (total booking value today)
      prisma.payment.aggregate({
        _sum: { amount: true },
        // L-08: booking payments only (subscription payments have no bookingId).
        where: {
          status: "success",
          bookingId: { not: null },
          createdAt: { gte: todayStart }
        }
      }),

      // Platform Revenue
      // 2026-11-06: fully refunded on-top payments kept their fee (see financeController).
      prisma.payment.aggregate({
        _sum: { platformFee: true },
        where: {
          bookingId: { not: null }, // L-08: subscription payments are not booking commission
          OR: [{ status: "success" }, { status: "refunded", feeModel: "on_top" }]
        }
      }),

      // Bookings Today
      prisma.booking.count({
        where: {
          status: NOT_CANCELLED,
          createdAt: { gte: todayStart }
        }
      }),

      // Active Vendors
      prisma.user.count({
        where: {
          role: "vendor",
          is_active: true,
          vendorProfile: {
            status: "approved"
          }
        }
      }),

      // New Users Today
      prisma.user.count({
        where: {
          createdAt: { gte: todayStart },
          role: "user"
        }
      }),

      // Pending payouts
      prisma.payment.aggregate({
        _sum: { vendorAmount: true },
        // L-01 (audit 2026-12-03): same rule as the finance KPI: pending AND
        // processing, and never for cancelled/refunded/disputed bookings.
        where: {
          vendorPayoutStatus: { in: ["pending", "processing"] },
          status: "success",
          booking: { status: { notIn: PAYOUT_DEAD_BOOKING_STATUSES } }
        }
      }),

      // Walk-in GMV today. Walk-in jobs are a second, parallel revenue
      // channel (in-person garage visits, no app booking/Payment row) that
      // was previously invisible to this dashboard entirely -- a vendor
      // routing volume through walk-ins rather than app bookings paid zero
      // platform fee AND showed up nowhere here, with no way to tell the two
      // apart. `status: 'completed'` mirrors Payment's `status: 'success'`.
      prisma.walkInJob.aggregate({
        _sum: { amount_collected: true },
        where: {
          status: "completed",
          createdAt: { gte: todayStart }
        }
      }),

      // Walk-in commission revenue, all-time. `commission_rate`/`commission_amount`
      // default to null for every row today (v1: no commission applied to
      // walk-ins yet, per schema.prisma's own comment) -- this will correctly
      // read as 0 until that's turned on, which is honest, not a bug. Once it
      // is, this line needs no further change.
      prisma.walkInJob.aggregate({
        _sum: { commission_amount: true },
        where: { status: "completed" }
      }),

      // L-08: vendor subscription income, reported on its own line so it never
      // inflates booking GMV / commission.
      prisma.subscriptionPayment.aggregate({
        _sum: { amount: true },
        where: { status: "paid" }
      })

    ]);

    const todayGMVTotal =
      Number(todayGMV._sum.amount || 0) + Number(todayWalkInGMV._sum.amount_collected || 0);
    const platformRevenueTotal =
      Number(platformRevenue._sum.platformFee || 0) + Number(walkInCommissionRevenue._sum.commission_amount || 0);

    res.json({
      todayGMV: todayGMVTotal,
      platformRevenue: platformRevenueTotal,
      bookingsToday,
      activeVendors,
      newUsersToday,
      pendingPayouts: pendingPayouts._sum.vendorAmount || 0,
      // Broken out separately too, so a sudden GMV jump can be traced to
      // which channel actually drove it instead of one opaque total.
      walkInGMVToday: Number(todayWalkInGMV._sum.amount_collected || 0),
      // L-08 (additive): all-time paid vendor subscriptions, kept out of the figures above.
      subscriptionRevenue: Number(subscriptionRevenue?._sum?.amount || 0)
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Dashboard metrics failed" });
  }
};

export const getDashboardDetails = async (req, res) => {
  try {

    const { type } = req.query;

    const todayStart = istDayStart();

    let data = [];

    // 💰 GMV Details
    if (type === "gmv") {
      data = await prisma.payment.findMany({
        where: {
          status: "success",
          bookingId: { not: null }, // L-08
          createdAt: { gte: todayStart }
        },
        select: {
          id: true,
          amount: true,
          createdAt: true,
          booking: {
            select: {
              id: true
            }
          }
        }
      });
    }

    // 📦 Bookings Today
    else if (type === "bookings") {
      data = await prisma.booking.findMany({
        where: {
          status: NOT_CANCELLED, // L-10
          createdAt: { gte: todayStart }
        },
        select: {
          id: true,
          status: true,
          booking_date: true,
          booking_time: true
        }
      });
    }

    // 👤 New Users
    else if (type === "users") {
      data = await prisma.user.findMany({
        where: {
          createdAt: { gte: todayStart }
        },
        select: {
          id: true,
          email: true,
          createdAt: true
        }
      });
    }

    // 🧑‍💼 Active Vendors
    else if (type === "vendors") {
      data = await prisma.user.findMany({
        where: {
          role: "vendor",
          is_active: true
        },
        select: {
          id: true,
          vendorProfile: {
            select: {
              business_name: true,
              city: true
            }
          }
        }
      });
    }

    // 💸 Platform Revenue
    else if (type === "revenue") {
      data = await prisma.payment.findMany({
        where: {
          status: "success",
          bookingId: { not: null }, // L-08
        },
        select: {
          id: true,
          platformFee: true,
          createdAt: true
        }
      });
    }

    // ⏳ Pending Payouts
    else if (type === "payouts") {
      data = await prisma.payment.findMany({
        where: {
          vendorPayoutStatus: { in: ["pending", "processing"] }, // L-01
          status: "success",
          booking: { status: { notIn: PAYOUT_DEAD_BOOKING_STATUSES } },
        },
        select: {
          id: true,
          vendorAmount: true,
          createdAt: true,
          booking: {
            select: {
              id: true,
              service: {
                select: {
                  name: true,
                  vendor: {
                    select: {
                      vendorProfile: {
                        select: { business_name: true, city: true }
                      }
                    }
                  }
                }
              },
              vendor_status: true
            }
          }
        },
        orderBy: {
          createdAt: 'asc'
        }
      });
    }

    res.json(data);

  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Dashboard details failed" });
  }
};