import { clampLimit } from "../../util/parsePagination.js";
import { CHAT_CLOSED_BOOKING_STATUSES, CHAT_MESSAGE_MAX } from "../../util/bookingStatus.js";
import prisma from "../../util/prisma.js";
import { getIO } from "../../socket.js";
import { createNotification } from "../../util/notificationHelper.js";
import { renderNotification, NOTIFICATION_TYPES } from "../../util/notificationTemplates.js";
import { PUBLIC_VENDOR_INCLUDE, stripVendorSecrets } from "../../util/publicVendor.js";



// @desc    Get conversation by booking ID
// @route   GET /interactions/api/user/bookings/:bookingId/conversation
export const getConversationByBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user.id;

    if (!bookingId) {
      return res.status(400).json({ message: "Booking ID is required" });
    }

    const booking = await prisma.booking.findUnique({
      where: { id: Number(bookingId) },
      include: { conversation: true },
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (booking.userId !== userId) {
      return res.status(403).json({ message: "Not authorized" });
    }

    if (booking.conversation) {
      return res.status(200).json(booking.conversation);
    }

    return res.status(404).json({ message: "No conversation found" });
  } catch (error) {
    console.error("Get Conversation Error:", error);
    res.status(500).json({ message: "Failed to fetch conversation" });
  }
};

// @desc Create conversation
export const createConversationId = async (req, res) => {
  try {
    const { bookingId } = req.body;
    const userId = req.user.id;

    if (!bookingId) {
      return res.status(400).json({ message: "Booking ID required" });
    }

    const booking = await prisma.booking.findUnique({
      where: { id: Number(bookingId) },
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (booking.userId !== userId) {
      return res.status(403).json({ message: "Not authorized" });
    }

    let conversation = await prisma.conversation.findFirst({
      where: { bookingId: booking.id },
    });

    if (conversation) {
      return res.status(200).json(conversation);
    }

    conversation = await prisma.conversation.create({
      data: {
        bookingId: booking.id,
        updatedAt: new Date(),
      },
    });

    return res.status(201).json(conversation);
  } catch (error) {
    console.error("Create Conversation Error:", error);
    res.status(500).json({ message: "Failed to create conversation" });
  }
};

// FIXED & OPTIMIZED
export const getConversations = async (req, res) => {
  try {
    const userId = req.user.id;
    const { cursor, limit = 20 } = req.query;

    const safeLimit = Math.min(clampLimit(limit, 20), 50); // Security A-026

    const conversations = await prisma.conversation.findMany({
      where: {
        booking: {
          userId: userId, // direct relation filter
        },
      },

      include: {
        booking: {
          include: {
            // Prisma `include` on a relation returns every scalar column of
            // that row, including User.password -- these are the caller's
            // own conversations (filtered by userId above), but the hash
            // still has no business leaving the server in a JSON response.
            user: { include: { userProfile: true } },
            service: {
              include: {
                // Was `vendor: { include: { vendorProfile: true } } }`, which
                // shipped every vendor's bank_account_number, ifsc_code,
                // upi_id and password hash to whichever customer they'd
                // messaged. PUBLIC_VENDOR_INCLUDE is the same allow-list
                // already used on the public service-listing endpoints.
                vendor: PUBLIC_VENDOR_INCLUDE,
              },
            },
          },
        },
        messages: {
          orderBy: { sent_at: "desc" },
          take: 1,
        },
      },

      orderBy: {
        updatedAt: "desc",
      },

      take: safeLimit,

      ...(cursor && {
        skip: 1,
        cursor: { id: Number(cursor) },
      }),
    });

    // Belt-and-braces per util/publicVendor.js's documented convention: the
    // select above should already keep secrets out, but stripping again on
    // the way out means a future `include` regression here can't reopen
    // this leak silently.
    const safeConversations = stripVendorSecrets(conversations);

    res.json({
      success: true,
      count: safeConversations.length,
      data: safeConversations,
      nextCursor:
        conversations.length > 0
          ? conversations[conversations.length - 1].id
          : null,
    });
  } catch (error) {
    console.error("Get Conversations Error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc Get messages
export const getMessages = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;
    const { limit = 50, before } = req.query; // before = message id cursor, for scrolling back

    const safeLimit = clampLimit(limit, 50); // Security A-026

    // Ownership check: the conversation's booking must belong to the caller.
    // conversationId comes straight from the URL, so without this any
    // authenticated user could read any other user's chat by guessing ids.
    const conversation = await prisma.conversation.findUnique({
      where: { id: Number(conversationId) },
      select: { booking: { select: { userId: true } } },
    });

    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    if (conversation.booking?.userId !== userId) {
      return res.status(403).json({ message: "Not authorized" });
    }

    const where = { conversationId: Number(conversationId) };
    if (before) {
      where.id = { lt: Number(before) };
    }

    // Fetch newest-first (bounded by `take`), then reverse for chronological display.
    const messages = await prisma.message.findMany({
      where,
      orderBy: { id: "desc" },
      take: safeLimit,
      include: {
        sender: {
          select: {
            id: true,
            role: true,
          },
        },
      },
    });

    const nextCursor =
      messages.length === safeLimit
        ? messages[messages.length - 1].id
        : null;

    res.json({
      success: true,
      count: messages.length,
      data: messages.reverse(),
      nextCursor: nextCursor,
    });
  } catch (error) {
    console.error("Get Messages Error:", error);
    res.status(500).json({ message: "Failed to fetch messages" });
  }
};

// @desc Send message
export const sendMessage = async (req, res) => {
  try {
    const { conversationId, message_text } = req.body;
    const senderId = req.user.id;

    if (!conversationId || !message_text) {
      return res.status(400).json({ message: "Missing fields" });
    }
    if (typeof message_text !== "string" || message_text.length > CHAT_MESSAGE_MAX) {
      return res.status(400).json({ message: `Message too long (max ${CHAT_MESSAGE_MAX} characters)` });
    }

    // Ownership check: only the user who owns the conversation's booking may
    // post into it. conversationId is attacker-controlled body input.
    const ownerConversation = await prisma.conversation.findUnique({
      where: { id: Number(conversationId) },
      select: { booking: { select: { userId: true, status: true } } },
    });

    if (!ownerConversation) {
      return res.status(404).json({ message: "Conversation not found" });
    }

    if (ownerConversation.booking?.userId !== senderId) {
      return res.status(403).json({ message: "Not authorized" });
    }
    // B-06: no chatting (and no notification spam) on a closed booking.
    if (CHAT_CLOSED_BOOKING_STATUSES.includes(ownerConversation.booking?.status)) {
      return res.status(409).json({ message: "This booking is closed; chat is no longer available.", code: "CHAT_CLOSED" });
    }

    const message = await prisma.message.create({
      data: {
        conversationId: Number(conversationId),
        senderId,
        message_text,
      },
      include: {
        sender: {
          select: { id: true, role: true },
        },
      },
    });

    await prisma.conversation.update({
      where: { id: Number(conversationId) },
      data: { updatedAt: new Date() },
    });

    // Socket + Notification
    try {
      const io = getIO();
      io.to(String(conversationId)).emit("receive_message", message);

      const conversation = await prisma.conversation.findUnique({
        where: { id: Number(conversationId) },
        include: {
          booking: {
            include: {
              service: { select: { vendorId: true } },
            },
          },
        },
      });

      if (conversation?.booking) {
        const receiverId =
          senderId === conversation.booking.userId
            ? conversation.booking.service.vendorId
            : conversation.booking.userId;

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
    } catch (err) {
      console.error("Socket/Notification Error:", err);
    }

    res.status(201).json(message);
  } catch (error) {
    console.error("Send Message Error:", error);
    res.status(500).json({ message: "Failed to send message" });
  }
};