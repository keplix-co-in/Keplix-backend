import { clampLimit } from "../../util/parsePagination.js"; // Security A-026: list limits capped at 100
import { SAFE_CUSTOMER_SELECT } from "../../util/publicVendor.js";
import { CHAT_CLOSED_BOOKING_STATUSES, CHAT_MESSAGE_MAX } from "../../util/bookingStatus.js";
import prisma from "../../util/prisma.js";
import { getIO } from '../../socket.js';
import { createNotification } from "../../util/notificationHelper.js";
import { renderNotification, NOTIFICATION_TYPES } from "../../util/notificationTemplates.js";
import { PUBLIC_VENDOR_INCLUDE, stripVendorSecrets } from "../../util/publicVendor.js";



// @desc    Create a conversation for a booking (Vendor Side)
// @route   POST /interactions/api/vendor/chat/create
export const createVendorConversation = async (req, res) => {
    try {
        const { bookingId } = req.body;
        const vendorId = req.user.id;

        if (!bookingId) {
            return res.status(400).json({ message: "Booking ID is required" });
        }

        // 1. Fetch booking and verify it belongs to vendor's service
        const booking = await prisma.booking.findUnique({
            where: { id: Number(bookingId) },
            include: { service: true }
        });

        if (!booking) {
            return res.status(404).json({ message: "Booking not found" });
        }

        // 2. Security: booking must be for vendor's service
        if (booking.service.vendorId !== vendorId) {
            return res.status(403).json({ message: "Not authorized for this booking" });
        }

        // 3. Check if conversation already exists (idempotent)
        let conversation = await prisma.conversation.findFirst({
            where: { bookingId: booking.id }
        });

        if (conversation) {
            return res.status(200).json(conversation);
        }

        // 4. Create new conversation
        conversation = await prisma.conversation.create({
            data: {
                bookingId: booking.id,
                updatedAt: new Date()
            }
        });

        return res.status(201).json(conversation);
    } catch (error) {
        console.error("Create Vendor Conversation Error:", error);
        return res.status(500).json({
            message: "Failed to create conversation"
        });
    }
};

// @desc    Get all conversations for Vendor
// @route   GET /interactions/api/vendor/conversations/
export const getVendorConversations = async (req, res) => {
    try {
        const userId = req.user.id; // Vendor User ID
        const { page = 1, limit = 20 } = req.query;
        const skip = (page - 1) * limit;

        // 2. As Vendor: Find bookings for my services
        const vendorServices = await prisma.service.findMany({
            where: { vendorId: userId },
            select: { id: true }
        });
        const vendorServiceIds = vendorServices.map(s => s.id);

        const vendorBookings = await prisma.booking.findMany({
            where: { serviceId: { in: vendorServiceIds } },
            select: { id: true }
        });

        const allBookingIds = vendorBookings.map(b => b.id);
        const where = { bookingId: { in: allBookingIds } };

        const [conversations, total] = await Promise.all([
            prisma.conversation.findMany({
                where,
                include: {
                    booking: {
                        include: {
                            // Prisma `include` returns the customer's full User row,
                            // password hash included -- that's a different account's
                            // credential exposed to whichever vendor they messaged.
                            // Security A-022: customer fields only -- never the password hash, push tokens or ID-proof images.
                            user: { select: SAFE_CUSTOMER_SELECT },
                            // Was `vendor: { include: { vendorProfile: true } } }`.
                            // Scoped to the caller's own services above, so this is
                            // a vendor viewing their own bank details -- lower risk
                            // than the cross-user case, but there's no reason a chat
                            // list needs to carry them, and the allow-list keeps this
                            // endpoint safe if that scoping ever changes.
                            service: { include: { vendor: PUBLIC_VENDOR_INCLUDE } }
                        }
                    },
                    messages: {
                        orderBy: { sent_at: 'desc' },
                        take: 1
                    }
                },
                orderBy: { updatedAt: 'desc' },
                skip: Number(skip),
                take: clampLimit(limit)
            }),
            prisma.conversation.count({ where })
        ]);

        res.json({
            data: stripVendorSecrets(conversations),
            pagination: {
                total,
                page: Number(page),
                limit: clampLimit(limit),
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Get messages for a conversation
// @route   GET /interactions/api/vendor/chat/:conversationId
export const getVendorMessages = async (req, res) => {
    try {
        const conversationId = req.params.conversationId || req.query.conversation_id;
        const vendorId = req.user.id;
        const { limit = 50, before } = req.query; // before = message id cursor, for scrolling back

        if (!conversationId) {
            return res.status(400).json({ message: 'Conversation ID required' });
        }

        // Ownership check: the conversation's booking must be for this vendor's
        // service. conversationId comes from the URL/query, attacker-controlled.
        const conversation = await prisma.conversation.findUnique({
            where: { id: Number(conversationId) },
            select: { booking: { select: { status: true, service: { select: { vendorId: true } } } } },
        });

        if (!conversation) {
            return res.status(404).json({ message: 'Conversation not found' });
        }

        if (conversation.booking?.service?.vendorId !== vendorId) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        const where = { conversationId: Number(conversationId) };
        if (before) {
            where.id = { lt: Number(before) };
        }

        // Fetch newest-first (bounded by `take`), then reverse for chronological display.
        const messages = await prisma.message.findMany({
            where,
            orderBy: { sent_at: 'desc' },
            take: clampLimit(limit),
            include: {
                sender: {
                    select: {
                        id: true,
                        role: true
                    }
                }
            }
        });

        res.json(messages.reverse());
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Send a message (Vendor)
// @route   POST /interactions/api/vendor/chat/send
export const sendVendorMessage = async (req, res) => {
    try {
        const { conversationId, message_text } = req.body;
        const senderId = req.user.id; 

        if (!conversationId || !message_text) {
             return res.status(400).json({ message: "Missing fields" });
        }
        if (typeof message_text !== "string" || message_text.length > CHAT_MESSAGE_MAX) {
            return res.status(400).json({ message: `Message too long (max ${CHAT_MESSAGE_MAX} characters)` });
        }

        // Ownership check: only the vendor whose service the conversation's
        // booking belongs to may post into it.
        const ownerConversation = await prisma.conversation.findUnique({
            where: { id: Number(conversationId) },
            select: { booking: { select: { service: { select: { vendorId: true } } } } },
        });

        if (!ownerConversation) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        if (ownerConversation.booking?.service?.vendorId !== senderId) {
            return res.status(403).json({ message: "Not authorized" });
        }
        // B-06 (audit 2026-12-03): no chatting on a closed booking.
        if (CHAT_CLOSED_BOOKING_STATUSES.includes(ownerConversation.booking?.status)) {
            return res.status(409).json({ message: "This booking is closed; chat is no longer available.", code: "CHAT_CLOSED" });
        }

        const message = await prisma.message.create({
            data: {
                conversationId: Number(conversationId),
                senderId: senderId,
                message_text: message_text,
            },
            include: {
                sender: { 
                     select: {
                        id: true,
                        role: true, 
                     }
                }
            }
        });
        
        // Update conversation updated_at
        await prisma.conversation.update({
            where: { id: Number(conversationId) },
            data: { updatedAt: new Date() }
        });

        // Socket.io Emit + customer notification. The user-side sendMessage
        // (controllers/user/interactionController.js) has always notified the
        // receiver of a new message; this vendor-side counterpart never did,
        // so a customer got no notification -- and no unread badge -- for a
        // vendor's reply unless they happened to have the chat screen open.
        try {
            const io = getIO();
            io.to(String(conversationId)).emit("receive_message", message);

            const conversation = await prisma.conversation.findUnique({
                where: { id: Number(conversationId) },
                select: { booking: { select: { id: true, userId: true } } },
            });

            if (conversation?.booking) {
                const receiverId = conversation.booking.userId;
                const chatNotification = renderNotification(NOTIFICATION_TYPES.NEW_MESSAGE, {
                    messageText: message_text,
                    conversationId: Number(conversationId),
                    bookingId: conversation.booking.id,
                });
                await createNotification(
                    receiverId,
                    chatNotification.title,
                    chatNotification.body,
                    {
                        type: chatNotification.type,
                        data: chatNotification.data,
                        conversationId: Number(conversationId),
                    }
                );
            }
        } catch (socketError) {
             console.error("Socket/Notification Error:", socketError);
        }

        res.status(201).json(message);

    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Failed to send message' });
    }
};




