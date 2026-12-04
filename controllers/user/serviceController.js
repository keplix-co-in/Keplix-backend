import { clampLimit } from "../../util/parsePagination.js"; // Security A-026: list limits capped at 100
import prisma from "../../util/prisma.js";
import { Prisma } from "@prisma/client";
import { stripVendorSecrets, PUBLIC_VENDOR_INCLUDE } from "../../util/publicVendor.js";
import { visibleVendorWhere, visibleVendorSql } from "../../util/subscription.js"; // garages past subscription grace are hidden from customers (2026-11-22)
import { serializeServicePricing, withServicePricing } from "../../util/pricingV2.js";

/**
 * Get All Services (Public)
 * Retrieves a list of services with optional search, location-based filtering, and pagination.
 * If latitude and longitude are provided, filtering and sorting are done at the database level.
 *
 * @param {Object} req - Express request object
 * @param {Object} req.query - Query parameters
 * @param {number} [req.query.page=1] - Page number for pagination
 * @param {number} [req.query.limit=10] - Number of items per page
 * @param {string} [req.query.search] - Search keyword for name, category, or description
 * @param {number} [req.query.latitude] - User latitude for distance calculation
 * @param {number} [req.query.longitude] - User longitude for distance calculation
 * @param {number} [req.query.radius=50] - Search radius in kilometers
 * @param {string} [req.query.online_only] - Filter by online vendors only ('true'/'false')
 * @param {Object} res - Express response object
 */
// Audit 2026-11-07: vendors self-register through Supabase sign-up and stay
// VendorProfile.status 'pending' until an admin approves them. They may edit
// their profile and listings meanwhile (onboarding), but customers must not
// see or book them -- requireApprovedVendor would refuse every booking they
// tried to accept anyway. Only search filtered on this before; every
// customer-facing listing below now does.
export const APPROVED_VENDOR_STATUS = 'approved';

export const getAllServices = async (req, res) => {
  try {
    const { search, latitude, longitude, radius = 50, online_only } = req.query;
    // Capped the same way getFeaturedServices caps its own limit — this
    // endpoint took `Number(limit)` straight from the query string into both
    // Prisma's `take` and a raw-SQL `LIMIT`, so `?limit=999999999` asked
    // Postgres to hand back the entire services table in one response.
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
    const skip = (page - 1) * limit;
    const searchRadius = parseFloat(radius);
    const userLat = latitude ? parseFloat(latitude) : null;
    const userLon = longitude ? parseFloat(longitude) : null;

    let services = [];
    let total = 0;

    // Use Raw SQL for location-based filtering to ensure correct pagination and sorting
    if (userLat !== null && userLon !== null) {
      const searchQuery = search ? `%${search}%` : null;
      const isOnlineOnly = online_only === 'true';

      // Haversine formula in SQL: 6371 * acos(cos(rad(lat1)) * cos(rad(lat2)) * cos(rad(lon2) - rad(lon1)) + sin(rad(lat1)) * sin(rad(lat2)))
      // We use LEAST/GREATEST to avoid floating point errors with acos
      const distanceSql = Prisma.sql`
        (6371 * acos(
          LEAST(1, GREATEST(-1, 
            cos(radians(${userLat})) * cos(radians(vp.latitude)) * 
            cos(radians(vp.longitude) - radians(${userLon})) + 
            sin(radians(${userLat})) * sin(radians(vp.latitude))
          ))
        ))
      `;

      const whereConditions = [
        Prisma.sql`s.is_active = true`,
        Prisma.sql`vp.status = ${APPROVED_VENDOR_STATUS}`,
        visibleVendorSql(Prisma, 'vp."userId"'),
        Prisma.sql`vp.latitude IS NOT NULL`,
        Prisma.sql`vp.longitude IS NOT NULL`,
        Prisma.sql`${distanceSql} <= ${searchRadius}`
      ];

      if (searchQuery) {
        whereConditions.push(Prisma.sql`(s.name ILIKE ${searchQuery} OR s.category ILIKE ${searchQuery} OR s.description ILIKE ${searchQuery})`);
      }

      if (isOnlineOnly) {
        whereConditions.push(Prisma.sql`vp.is_online = true`);
      }

      const whereClause = Prisma.join(whereConditions, ' AND ');

      services = await prisma.$queryRaw`
        SELECT 
          s.*, 
          vp.business_name as vendor_name, 
          vp.image as vendor_image, 
          vp.cover_image, 
          vp.address as vendor_address,
          vp.city as vendor_city,
          vp.rating as vendor_rating,
          vp."numReviews" as vendor_reviews,
          ${distanceSql} as distance
        FROM "Service" s
        JOIN "VendorProfile" vp ON s."vendorId" = vp."userId"
        WHERE ${whereClause}
        ORDER BY distance ASC
        LIMIT ${clampLimit(limit)} OFFSET ${Number(skip)}
      `;

      // For total count in location search
      const countResult = await prisma.$queryRaw`
        SELECT COUNT(*)::int as total
        FROM "Service" s
        JOIN "VendorProfile" vp ON s."vendorId" = vp."userId"
        WHERE ${whereClause}
      `;
      total = countResult[0]?.total || 0;
    } else {
      // Standard Prisma query when location is not provided
      let where = { is_active: true, vendor: { vendorProfile: { status: APPROVED_VENDOR_STATUS }, ...visibleVendorWhere() } };

      if (search) {
        where.OR = [
          { name: { contains: search, mode: "insensitive" } },
          { category: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ];
      }

      if (online_only === 'true') {
        where.vendor = { vendorProfile: { status: APPROVED_VENDOR_STATUS, is_online: true }, ...visibleVendorWhere() };
      }

      services = await prisma.service.findMany({
        where,
        skip: Number(skip),
        take: clampLimit(limit),
        include: { vendor: PUBLIC_VENDOR_INCLUDE },
        orderBy: { id: "desc" },
      });

      total = await prisma.service.count({ where });
    }

    // A second, batched query rather than touching the raw-SQL branch above:
    // that branch is hand-written Haversine SQL, and threading a JOIN through
    // it for a handful of segment-price rows per service is a lot of risk for
    // very little — a single IN(...) lookup keyed by the ids already fetched
    // does the same job for both branches identically.
    const serviceIds = services.map((s) => s.id);
    const segmentPriceRows = serviceIds.length
      ? await prisma.serviceSegmentPrice.findMany({ where: { serviceId: { in: serviceIds } } })
      : [];
    const segmentPricesByService = new Map();
    for (const row of segmentPriceRows) {
      const list = segmentPricesByService.get(row.serviceId) ?? [];
      list.push({ segment: row.segment, price: parseFloat(row.price.toString()) });
      segmentPricesByService.set(row.serviceId, list);
    }
    // Pricing v2 lines, batched the same way for the same reason.
    const priceLineRows = serviceIds.length
      ? await prisma.servicePriceLine.findMany({ where: { serviceId: { in: serviceIds } } })
      : [];
    const priceLinesByService = new Map();
    for (const row of priceLineRows) {
      const list = priceLinesByService.get(row.serviceId) ?? [];
      list.push(row);
      priceLinesByService.set(row.serviceId, list);
    }

    // Standardize the response format
    const enrichedServices = services.map((service) => {
      // If it came from raw query, service properties are already at top level
      // If it came from Prisma findMany, we need to extract from includes
      const vendorProfile = service.vendor?.vendorProfile || {};
      const distance = service.distance !== undefined ? parseFloat(service.distance) : null;
      
      let distanceText = null;
      if (distance !== null) {
        distanceText = distance < 1 ? `${Math.round(distance * 1000)}m away` : `${distance.toFixed(1)}km away`;
      }

      const imgUrl = service.image_url;
      const fullImageUrl = imgUrl
        ? imgUrl.startsWith("http") 
          ? imgUrl 
          : `${req.protocol}://${req.get("host")}${imgUrl.startsWith('/') ? '' : '/'}${imgUrl}`
        : null;

      return {
        id: service.id,
        name: service.name,
        description: service.description,
        price: service.price,
        duration: service.duration,
        category: service.category,
        image_url: fullImageUrl,
        image: fullImageUrl,
        is_active: service.is_active,
        is_featured: service.is_featured,
        vendorId: service.vendorId,
        vendor_name: service.vendor_name || vendorProfile.business_name || "Vendor",
        vendor_image: service.vendor_image || vendorProfile.image || null,
        cover_image: service.cover_image || vendorProfile.cover_image || null,
        distance: distance,
        distanceText: distanceText,
        vendor_address: service.vendor_address || vendorProfile.address || null,
        vendor_city: service.vendor_city || vendorProfile.city || null,
        // Dual-sourced like the fields above: the raw-SQL branch (used when the
        // caller sends coordinates) aliases these columns, while the Prisma
        // branch reaches them through the included vendorProfile. Both must be
        // populated or a card would show a rating only for located users.
        // ?? rather than || so a genuine 0 rating isn't swapped for the fallback.
        vendor_rating: service.vendor_rating ?? vendorProfile.rating ?? null,
        vendor_reviews: service.vendor_reviews ?? vendorProfile.numReviews ?? 0,
        // Empty array (not omitted) for a service with no segment pricing, so
        // the app can do `segment_prices.length > 0` without an extra null
        // check — the same convention `is_active`/`is_featured` already use.
        segment_prices: segmentPricesByService.get(service.id) ?? [],
        vehicle_note: service.vehicle_note ?? null,
        // Pricing v2 fields (docs/PRICING_V2_API.md section 1). Both branches
        // select every Service column (s.* / Prisma), so the row has them.
        ...serializeServicePricing(service, {
          priceLines: priceLinesByService.get(service.id) ?? [],
          segmentPrices: segmentPricesByService.get(service.id) ?? [],
        }),
      };
    });

    res.json(enrichedServices);
  } catch (error) {
    console.error("Error in getAllServices:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

/**
 * Get Service By ID (Public)
 * Retrieves full details of a specific service by its ID.
 *
 * @param {Object} req - Express request object
 * @param {Object} req.params - URL parameters
 * @param {number} req.params.id - Service ID
 * @param {Object} res - Express response object
 */
export const getServiceById = async (req, res) => {
  try {
    // findFirst (not findUnique) so the vendor-approval filter can apply; an
    // unapproved vendor's service is a 404 to customers.
    const service = await prisma.service.findFirst({
      where: { id: parseInt(req.params.id), vendor: { vendorProfile: { status: APPROVED_VENDOR_STATUS }, ...visibleVendorWhere() } },
      include: { vendor: PUBLIC_VENDOR_INCLUDE, segmentPrices: true, priceLines: true },
    });

    if (service) {
      const imgUrl = service.image_url;
      const fullImageUrl = imgUrl
        ? imgUrl.startsWith("http")
          ? imgUrl
          : `${req.protocol}://${req.get("host")}${imgUrl.startsWith('/') ? '' : '/'}${imgUrl}`
        : null;

      const enrichedService = {
        ...withServicePricing(service),
        image_url: fullImageUrl,
        image: fullImageUrl,
        vendor_name: service.vendor?.vendorProfile?.business_name || "Vendor",
        vendor_image: service.vendor?.vendorProfile?.image || null,
        // The booking screen resolves price-per-car from this — it needs the
        // FULL list, not just the cheapest, because the price must change as
        // the customer switches between saved vehicles.
        segment_prices: (service.segmentPrices ?? []).map((sp) => ({
          segment: sp.segment,
          price: parseFloat(sp.price.toString()),
        })),
      };
      // Strip vendor bank/contact/password before returning: this endpoint is
      // PUBLIC, and the include above pulls the full vendor + vendorProfile.
      res.json(stripVendorSecrets(enrichedService));
    } else {
      res.status(404).json({ message: "Service not found" });
    }
  } catch (error) {
    console.error("Error in getServiceById:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

/**
 * Get Service Categories (Public)
 * Retrieves a list of unique service categories available in the system.
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
export const getServiceCategories = async (req, res) => {
  try {
    // B-09 (audit 2026-12-03): every other public listing already filters on an
    // approved + visible vendor; categories did not, so they leaked unapproved
    // vendors' category names. Same filter now.
    const categories = await prisma.service.groupBy({
      by: ["category"],
      where: { is_active: true, vendor: { vendorProfile: { status: APPROVED_VENDOR_STATUS }, ...visibleVendorWhere() } },
    });
    const formatted = categories.map((c) => ({ name: c.category }));
    res.json(formatted);
  } catch (error) {
    console.error("Error in getServiceCategories:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

/**
 * Get Featured Services (Public)
 * Retrieves services marked as featured, filtered by online status of vendors.
 *
 * @param {Object} req - Express request object
 * @param {Object} req.query - Query parameters
 * @param {number} [req.query.page=1] - Page number
 * @param {number} [req.query.limit=10] - Items per page
 * @param {Object} res - Express response object
 */
export const getFeaturedServices = async (req, res) => {
  try {
    const { latitude, longitude, online_only } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
    const skip = (page - 1) * limit;

    const where = {
      is_active: true,
      is_featured: true,
      vendor: { vendorProfile: { is_online: true, status: APPROVED_VENDOR_STATUS }, ...visibleVendorWhere() }
    };

    // Filter by online vendors if requested
    if (online_only === 'true') {
      const onlineVendors = await prisma.vendorProfile.findMany({
        where: { is_online: true },
        select: { userId: true }
      });
      const vendorIds = onlineVendors.map(v => v.userId);
      where.vendorId = { in: vendorIds };
    }

    // Get all services with vendor profile info
    const services = await prisma.service.findMany({
      where,
      skip,
      take: limit,
      include: { vendor: PUBLIC_VENDOR_INCLUDE, segmentPrices: true, priceLines: true },
      orderBy: { id: "desc" },
    });

    const total = await prisma.service.count({ where });

    const enrichedServices = services.map(withServicePricing).map((service) => {
      const imgUrl = service.image_url;
      const fullImageUrl = imgUrl
        ? imgUrl.startsWith("http")
          ? imgUrl
          : `${req.protocol}://${req.get("host")}${imgUrl.startsWith('/') ? '' : '/'}${imgUrl}`
        : null;

      // Calculate distance if user location and vendor location are available
      let distance = null;
      let distanceText = null;
      if (latitude && longitude && service.vendor?.vendorProfile?.latitude && service.vendor?.vendorProfile?.longitude) {
        const lat1 = parseFloat(latitude);
        const lon1 = parseFloat(longitude);
        const lat2 = parseFloat(service.vendor.vendorProfile.latitude);
        const lon2 = parseFloat(service.vendor.vendorProfile.longitude);

        const R = 6371; // Earth's radius in kilometers
        const dLat = (lat2 - lat1) * (Math.PI / 180);
        const dLon = (lon2 - lon1) * (Math.PI / 180);
        const a =
          Math.sin(dLat / 2) * Math.sin(dLat / 2) +
          Math.cos(lat1 * (Math.PI / 180)) *
            Math.cos(lat2 * (Math.PI / 180)) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        distance = R * c;

        // Format distance text
        distanceText = distance < 1
          ? `${Math.round(distance * 1000)}m away`
          : `${distance.toFixed(1)}km away`;
      }

      return {
        ...service,
        image_url: fullImageUrl,
        image: fullImageUrl,
        vendor_name: service.vendor?.vendorProfile?.business_name || "Vendor",
        vendor_image: service.vendor?.vendorProfile?.image || null,
        cover_image: service.vendor?.vendorProfile?.cover_image || null,
        distance,
        distanceText,
        vendor_address: service.vendor?.vendorProfile?.address || null,
        vendor_city: service.vendor?.vendorProfile?.city || null,
      };
    });

    res.json({
      // stripVendorSecrets: each enriched item spreads ...service, which carries
      // the full included vendor + vendorProfile (bank details, password).
      data: enrichedServices.map(stripVendorSecrets),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    console.error("Error in getFeaturedServices:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

/**
 * Search Vendors by Location (Public)
 * Finds vendors within a specific radius of a given location using database-level spatial logic.
 *
 * @param {Object} req - Express request object
 * @param {Object} req.query - Query parameters
 * @param {number} req.query.latitude - User latitude
 * @param {number} req.query.longitude - User longitude
 * @param {number} [req.query.radius=10] - Search radius in kilometers
 * @param {Object} res - Express response object
 */
export const searchVendorsByLocation = async (req, res) => {
  const { latitude, longitude, radius = 10 } = req.query;

  if (!latitude || !longitude) {
    return res
      .status(400)
      .json({ error: "Invalid or missing latitude/longitude" });
  }

  try {
    const userLat = parseFloat(latitude);
    const userLon = parseFloat(longitude);
    const searchRadius = parseFloat(radius);

    // Database level distance calculation
    const distanceSql = Prisma.sql`
      (6371 * acos(
        LEAST(1, GREATEST(-1, 
          cos(radians(${userLat})) * cos(radians(latitude)) * 
          cos(radians(longitude) - radians(${userLon})) + 
          sin(radians(${userLat})) * sin(radians(latitude))
        ))
      ))
    `;

    const nearbyVendors = await prisma.$queryRaw`
      SELECT "userId", business_name, address, latitude, longitude,
             ${distanceSql} as distance
      FROM "VendorProfile"
      WHERE status = 'approved' 
        AND ${visibleVendorSql(Prisma, '"userId"')}
        AND is_online = true
        AND latitude IS NOT NULL 
        AND longitude IS NOT NULL
        AND ${distanceSql} <= ${searchRadius}
      ORDER BY distance ASC
    `;

    const vendorIds = nearbyVendors.map((v) => v.userId);
    const services = (
      await prisma.service.findMany({
        where: { vendorId: { in: vendorIds }, is_active: true },
        include: { segmentPrices: true, priceLines: true },
      })
    ).map(withServicePricing);

    const formattedVendors = nearbyVendors.map((v) => ({
      id: v.userId,
      business_name: v.business_name,
      address: v.address,
      latitude: v.latitude,
      longitude: v.longitude,
      distance: parseFloat(v.distance),
      service_area_radius: 10, // Default or from profile
    }));

    res.json({
      vendors: formattedVendors,
      services: services,
    });
  } catch (error) {
    console.error("Error in searchVendorsByLocation:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

/**
 * Get Services by Vendor (Public)
 * Retrieves all active services for a specific vendor.
 *
 * @param {Object} req - Express request object
 * @param {Object} req.params - URL parameters
 * @param {number} req.params.vendorId - Vendor's user ID
 * @param {Object} res - Express response object
 */
export const getServicesByVendor = async (req, res) => {
  try {
    const { vendorId } = req.params;

    // The link is via vendorId (Int) -> Service.vendorId (Int).
    // Note: In schema, Service.vendorId refers to userId of the vendor.
    // Capped like getAllServices/getFeaturedServices — `Number(limit)` used
    // to go straight into Prisma's `take` uncapped.
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const skip = (page - 1) * limit;

    const services = await prisma.service.findMany({
      where: { vendorId: parseInt(vendorId), is_active: true, vendor: { vendorProfile: { status: APPROVED_VENDOR_STATUS }, ...visibleVendorWhere() } },
      include: { vendor: PUBLIC_VENDOR_INCLUDE, segmentPrices: true, priceLines: true },
      orderBy: { id: "desc" },
      skip: Number(skip),
      take: clampLimit(limit),
    });

    const enrichedServices = services.map(withServicePricing).map((service) => {
      const imgUrl = service.image_url;
      const fullImageUrl = imgUrl
        ? imgUrl.startsWith("http")
          ? imgUrl
          : `${req.protocol}://${req.get("host")}${imgUrl.startsWith('/') ? '' : '/'}${imgUrl}`
        : null;

      return {
        ...service,
        image_url: fullImageUrl,
        image: fullImageUrl,
        vendor_name: service.vendor?.vendorProfile?.business_name || "Vendor",
        vendor_image: service.vendor?.vendorProfile?.image || null,
        vendor_cover_image: service.vendor?.vendorProfile?.cover_image || null,
        cover_image: service.vendor?.vendorProfile?.cover_image || null,
        // segmentPrices (Prisma relation, camelCase) was included above but
        // never mapped to segment_prices here, unlike getServiceById and the
        // other list endpoint — so the vendor-profile screen's service cards
        // could never show the segment/car-name info the vendor set, even
        // though it was already being fetched from the DB.
        segment_prices: (service.segmentPrices ?? []).map((sp) => ({
          segment: sp.segment,
          price: parseFloat(sp.price.toString()),
        })),
      };
    });

    // stripVendorSecrets: enrichedServices spreads ...service (full vendor).
    res.json(enrichedServices.map(stripVendorSecrets));
  } catch (error) {
    console.error("Error in getServicesByVendor:", error);
    res.status(500).json({ message: "Server Error" });
  }
};





