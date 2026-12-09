import { Router } from "express";
import { inArray } from "drizzle-orm";
import { db } from "../db";
import { storage } from "../storage";
import { z } from "zod";
import { cleanPhoneNumberForStorage, conversationParticipants, formatPhoneNumberForDisplay, people, socialAccounts } from "@shared/schema";
import { AiConfigError, resolveModel } from "../ai/provider";
import { guessNameFromMessages } from "../find-name-ai";
import { optionalHttpUrlSchema } from "../url-validation";
import { resolveMessageLink } from "../message-chunks";

export function registerRoutes(app: any) {
  const router = Router();

  // Authentication middleware gate for this router
  router.use((req, res, next) => {
    if (!req.isAuthenticated() || !req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    next();
  });

  // Where a single message links to: the chat page plus that message (same shape as /api/message-chunks/:id).
  router.get("/messages/:id/link", async (req, res) => {
    try {
      const link = await resolveMessageLink(req.params.id);
      if (!link) return res.status(404).json({ error: "Message not found" });
      res.json(link);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // GET /api/conversations/paginated
  router.get("/conversations/paginated", async (req, res) => {
    try {
      const offset = parseInt(req.query.offset as string) || 0;
      const limit = parseInt(req.query.limit as string) || 20;
      const channelType = req.query.channelType as string | undefined;
      const personId = req.query.personId as string | undefined;
      const socialAccountId = req.query.socialAccountId as string | undefined;
      const search = req.query.search as string | undefined;

      const result = await storage.getConversationsPaginated(offset, limit, {
        channelType: channelType || undefined,
        personId: personId || undefined,
        socialAccountId: socialAccountId || undefined,
        search: search || undefined,
      });

      res.json(result);
    } catch (error) {
      console.error("Error fetching paginated conversations:", error);
      res.status(500).json({ error: "Failed to fetch conversations" });
    }
  });

  // GET /api/conversations/:id
  router.get("/conversations/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const conversation = await storage.getConversation(id);
      if (!conversation) {
        return res.status(404).json({ error: "Conversation not found" });
      }

      // Fetch participants details
      const parts = await storage.getConversationParticipants(id);
      const personIds = Array.from(new Set(parts.map((p) => p.personId).filter((pid): pid is string => Boolean(pid))));
      const socialAccountIds = Array.from(new Set(parts.map((p) => p.socialAccountId).filter((sid): sid is string => Boolean(sid))));

      const [personRows, socialAccountRows] = await Promise.all([
        personIds.length > 0 ? db.select().from(people).where(inArray(people.id, personIds)) : Promise.resolve([]),
        socialAccountIds.length > 0 ? db.select().from(socialAccounts).where(inArray(socialAccounts.id, socialAccountIds)) : Promise.resolve([]),
      ]);

      const personById = new Map(personRows.map((p) => [p.id, p]));
      const socialAccountById = new Map(socialAccountRows.map((sa) => [sa.id, sa]));

      const participantsWithDetails = parts.map((p) => ({
        ...p,
        person: p.personId ? personById.get(p.personId) : undefined,
        socialAccount: p.socialAccountId ? socialAccountById.get(p.socialAccountId) : undefined,
      }));

      res.json({
        ...conversation,
        participants: participantsWithDetails,
      });
    } catch (error) {
      console.error("Error fetching conversation details:", error);
      res.status(500).json({ error: "Failed to fetch conversation details" });
    }
  });

  // POST /api/conversations
  router.post("/conversations", async (req, res) => {
    try {
      const createSchema = z.object({
        title: z.string().nullable().optional(),
        channelType: z.string(),
        socialAccountId: z.string().nullable().optional(),
        externalUrl: optionalHttpUrlSchema,
        metadata: z.any().optional(),
        participantPersonIds: z.array(z.string()),
        participantSocialAccountIds: z.array(z.string()).optional(),
        importDate: z.string().optional().transform(val => val ? new Date(val) : null),
        importUuid: z.string().nullable().optional(),
      });

      const parsed = createSchema.parse(req.body);

      // 1. Create conversation
      const conversation = await storage.createConversation({
        title: parsed.title || null,
        channelType: parsed.channelType,
        socialAccountId: parsed.socialAccountId || null,
        externalUrl: parsed.externalUrl || null,
        metadata: parsed.metadata || null,
        lastMessageAt: null,
        importDate: parsed.importDate || null,
        importUuid: parsed.importUuid || null,
      });

      // 2. Add participants
      const participantRows = [
        ...parsed.participantPersonIds.map((pId) => ({
          conversationId: conversation.id,
          personId: pId,
          socialAccountId: null,
          role: "participant",
          importDate: parsed.importDate || null,
          importUuid: parsed.importUuid || null,
        })),
        ...(parsed.participantSocialAccountIds ?? []).map((saId) => ({
          conversationId: conversation.id,
          personId: null,
          socialAccountId: saId,
          role: "participant",
          importDate: parsed.importDate || null,
          importUuid: parsed.importUuid || null,
        })),
      ];
      if (participantRows.length > 0) {
        await db.insert(conversationParticipants).values(participantRows);
      }

      res.status(201).json(conversation);
    } catch (error) {
      console.error("Error creating conversation:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create conversation" });
    }
  });

  // PATCH /api/conversations/:id
  router.patch("/conversations/:id", async (req, res) => {
    try {
      const updateSchema = z.object({
        title: z.string().nullable().optional(),
        channelType: z.string().optional(),
        externalUrl: optionalHttpUrlSchema,
        metadata: z.any().optional(),
      });

      const parsed = updateSchema.parse(req.body);
      const conversation = await storage.updateConversation(req.params.id, parsed);
      res.json(conversation);
    } catch (error) {
      console.error("Error updating conversation:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to update conversation" });
    }
  });

  // DELETE /api/conversations/delete-all?channelType=instagram
  // Deletes all conversations (and their messages) — optionally scoped to one
  // channel type. Registered before "/conversations/:id" so the literal path wins.
  router.delete("/conversations/delete-all", async (req, res) => {
    try {
      const channelType = (req.query.channelType as string | undefined)?.trim() || undefined;
      const deleteMedia = req.query.deleteMedia === "true";
      const result = await storage.deleteAllConversations(channelType, { deleteMedia });
      res.json(result);
    } catch (error) {
      console.error("Error deleting conversations:", error);
      res.status(500).json({ error: "Failed to delete messages" });
    }
  });

  // DELETE /api/conversations/:id
  router.delete("/conversations/:id", async (req, res) => {
    try {
      await storage.deleteConversation(req.params.id);
      res.status(204).end();
    } catch (error) {
      console.error("Error deleting conversation:", error);
      res.status(500).json({ error: "Failed to delete conversation" });
    }
  });

  // GET /api/conversations/:id/messages
  router.get("/conversations/:id/messages", async (req, res) => {
    try {
      const offset = parseInt(req.query.offset as string) || 0;
      const limit = parseInt(req.query.limit as string) || 50;
      const order = req.query.order === "asc" ? "asc" : "desc";
      const result = await storage.getMessagesByConversation(req.params.id, offset, limit, order);
      res.json(result);
    } catch (error) {
      console.error("Error fetching messages:", error);
      res.status(500).json({ error: "Failed to fetch messages" });
    }
  });

  // POST /api/conversations/:id/messages
  router.post("/conversations/:id/messages", async (req, res) => {
    try {
      const postMessageSchema = z.object({
        senderPersonId: z.string().nullable().optional(),
        senderSocialAccountId: z.string().nullable().optional(),
        content: z.string().nullable().optional(),
        contentType: z.string().optional(),
        imageUuids: z.array(z.string()).optional(),
        attachments: z.any().optional(),
        externalId: z.string().optional(),
        sentAt: z.string().optional().transform(val => val ? new Date(val) : new Date()),
        importDate: z.string().optional().transform(val => val ? new Date(val) : null),
        importUuid: z.string().nullable().optional(),
        recipients: z.array(
          z.object({
            personId: z.string().nullable().optional(),
            socialAccountId: z.string().nullable().optional(),
            recipientType: z.string().optional(),
          })
        ).optional(),
      });

      const parsed = postMessageSchema.parse(req.body);

      const message = await storage.createMessage(
        {
          conversationId: req.params.id,
          senderPersonId: parsed.senderPersonId || null,
          senderSocialAccountId: parsed.senderSocialAccountId || null,
          content: parsed.content || null,
          contentType: parsed.contentType || "text",
          imageUuids: parsed.imageUuids || null,
          attachments: parsed.attachments || null,
          externalId: parsed.externalId || null,
          sentAt: parsed.sentAt,
          metadata: null,
          importDate: parsed.importDate || null,
          importUuid: parsed.importUuid || null,
        },
        parsed.recipients || []
      );

      res.status(201).json(message);
    } catch (error) {
      console.error("Error creating message:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create message" });
    }
  });

  // Both phone-number routes take an address from the thread's own metadata.
  const phoneAddressSchema = z.object({ address: z.string().min(1) });
  async function getPhoneThread(id: string, address: string) {
    const conversation = await storage.getConversation(id);
    const addresses: string[] = (conversation?.metadata as any)?.addresses ?? [];
    return conversation && addresses.includes(address) ? conversation : undefined;
  }

  // POST /api/conversations/:id/find-name — AI guess at who an unlinked number is
  router.post("/conversations/:id/find-name", async (req, res) => {
    try {
      const { address } = phoneAddressSchema.parse(req.body);
      const conversation = await getPhoneThread(req.params.id, address);
      if (!conversation) return res.status(404).json({ error: "Number not found in this conversation" });

      const resolved = await resolveModel("text");

      const { addresses, contactName } = conversation.metadata as { addresses: string[]; contactName: string | null };
      const { messages } = await storage.getMessagesByConversation(conversation.id, 0, 30, "asc");
      const displayed = formatPhoneNumberForDisplay(address);
      const lines = messages
        .filter((m) => m.content)
        .map((m) => {
          const senderName = (m.metadata as any)?.senderName as string | undefined;
          const label = m.senderPerson
            ? `${m.senderPerson.firstName} ${m.senderPerson.lastName}`
            : !senderName ? "me"
            : addresses.length === 1 || senderName === displayed ? "them"
            : senderName;
          return `[${label}]: ${m.content}`;
        });

      const guess = await guessNameFromMessages({ resolved, lines, contactName: contactName ?? null });
      res.json(guess);
    } catch (error: any) {
      console.error("Error guessing name:", error);
      if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors });
      if (error instanceof AiConfigError) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: error?.message || "Failed to guess name" });
    }
  });

  // POST /api/conversations/:id/link-phone — attach a number to a person everywhere it appears
  router.post("/conversations/:id/link-phone", async (req, res) => {
    try {
      const { address, personId } = phoneAddressSchema.extend({ personId: z.string().min(1) }).parse(req.body);
      if (!(await getPhoneThread(req.params.id, address))) {
        return res.status(404).json({ error: "Number not found in this conversation" });
      }
      const person = await storage.getPersonById(personId);
      if (!person) return res.status(404).json({ error: "Person not found" });

      const phones = [person.phone, ...(person.additionalPhones ?? [])].map(cleanPhoneNumberForStorage);
      if (!phones.includes(address)) {
        await storage.updatePerson(
          personId,
          person.phone ? { additionalPhones: [...(person.additionalPhones ?? []), address] } : { phone: address }
        );
      }
      const conversationsUpdated = await storage.linkPhoneToPerson(address, personId);
      res.json({ conversationsUpdated });
    } catch (error) {
      console.error("Error linking phone:", error);
      if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors });
      res.status(500).json({ error: "Failed to link phone number" });
    }
  });

  // DELETE /api/messages/:id
  router.delete("/messages/:id", async (req, res) => {
    try {
      await storage.deleteMessage(req.params.id);
      res.status(204).end();
    } catch (error) {
      console.error("Error deleting message:", error);
      res.status(500).json({ error: "Failed to delete message" });
    }
  });

  // POST /api/conversations/:id/participants
  router.post("/conversations/:id/participants", async (req, res) => {
    try {
      const participantSchema = z.object({
        personId: z.string().nullable().optional(),
        socialAccountId: z.string().nullable().optional(),
        role: z.string().optional().default("participant"),
        importDate: z.string().optional().transform(val => val ? new Date(val) : null),
        importUuid: z.string().nullable().optional(),
      });

      const parsed = participantSchema.parse(req.body);
      const participant = await storage.addConversationParticipant({
        conversationId: req.params.id,
        personId: parsed.personId || null,
        socialAccountId: parsed.socialAccountId || null,
        role: parsed.role,
        importDate: parsed.importDate || null,
        importUuid: parsed.importUuid || null,
      });

      res.status(201).json(participant);
    } catch (error) {
      console.error("Error adding participant:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to add participant" });
    }
  });

  // DELETE /api/conversations/:id/participants/:personId
  router.delete("/conversations/:id/participants/:personId", async (req, res) => {
    try {
      await storage.removeConversationParticipant(req.params.id, req.params.personId);
      res.status(204).end();
    } catch (error) {
      console.error("Error removing participant:", error);
      res.status(500).json({ error: "Failed to remove participant" });
    }
  });

  // GET /api/people/:id/conversations
  router.get("/people/:id/conversations", async (req, res) => {
    try {
      const offset = parseInt(req.query.offset as string) || 0;
      const limit = parseInt(req.query.limit as string) || 20;
      const result = await storage.getConversationsByPerson(req.params.id, offset, limit);
      res.json(result);
    } catch (error) {
      console.error("Error fetching person conversations:", error);
      res.status(500).json({ error: "Failed to fetch conversations" });
    }
  });

  // GET /api/social-accounts/:id/conversations
  router.get("/social-accounts/:id/conversations", async (req, res) => {
    try {
      const offset = parseInt(req.query.offset as string) || 0;
      const limit = parseInt(req.query.limit as string) || 20;
      const result = await storage.getConversationsBySocialAccount(req.params.id, offset, limit);
      res.json(result);
    } catch (error) {
      console.error("Error fetching social account conversations:", error);
      res.status(500).json({ error: "Failed to fetch conversations" });
    }
  });

  app.use("/api", router);
}
