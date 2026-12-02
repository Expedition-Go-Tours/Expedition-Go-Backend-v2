jest.mock('../../src/core/services/chatService');
jest.mock('../../src/core/services/cloudinaryHelper', () => ({ isValidCloudinaryUrl: jest.fn((url) => typeof url === 'string' && url.startsWith('https://res.cloudinary.com/')) }));
jest.mock('../../src/core/services/prismaClient', () => ({
  user: { findUnique: jest.fn() },
  conversationParticipant: { findFirst: jest.fn(), findMany: jest.fn() },
}));

const chatService = require('../../src/core/services/chatService');
const prisma = require('../../src/core/services/prismaClient');
const controller = require('../../src/core/domain/chatController');

describe('chatController', () => {
  let req, res, next, mockIo;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIo = { to: jest.fn().mockReturnThis(), emit: jest.fn() };
    req = {
      query: {},
      params: {},
      body: {},
      user: { id: 'u-1', roles: ['supplier'], permissionKeys: ['chat.suppliers'] },
      app: { get: jest.fn().mockReturnValue(mockIo) },
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    next = jest.fn();

    chatService.resolveChatUserId.mockResolvedValue('u-1');
  });

  describe('getConversations', () => {
    it('returns filtered conversations', async () => {
      chatService.getConversations.mockResolvedValue([
        { id: 'c-1', type: 'SUPPLIER_ADMIN', title: 'Support' },
      ]);

      await controller.getConversations(req, res, next);

      // Non-admins are isolated by participation, so no brand filter is passed.
      expect(chatService.getConversations).toHaveBeenCalledWith('u-1', null);
      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        data: { conversations: [{ id: 'c-1', type: 'SUPPLIER_ADMIN', title: 'Support' }] },
      });
    });

    it('scopes an admin to the route brand', async () => {
      req.user = { id: 'admin-1', roles: ['admin'], permissionKeys: ['dashboard.*'] };
      req.brandKey = 'ghana';
      chatService.getConversations.mockResolvedValue([]);

      await controller.getConversations(req, res, next);

      expect(chatService.getConversations).toHaveBeenCalledWith('admin-1', 'ghana');
    });

    it('falls back to the admin role brand when no route brand is set', async () => {
      req.user = { id: 'admin-1', roles: ['admin', 'travioafrica'], permissionKeys: ['dashboard.*'] };
      chatService.brandKeyFromRoles.mockReturnValueOnce('africa');
      chatService.getConversations.mockResolvedValue([]);

      await controller.getConversations(req, res, next);

      expect(chatService.getConversations).toHaveBeenCalledWith('admin-1', 'africa');
    });

    it('resolves an admin to the shared admin identity when the admin mount sets chatAsAdmin', async () => {
      req.user = { id: 'admin-1', roles: ['admin', 'customer'], permissionKeys: ['dashboard.*'] };
      req.chatAsAdmin = true;
      req.brandKey = 'ghana';
      chatService.getSharedAdminId.mockResolvedValue('shared-admin');
      chatService.getConversations.mockResolvedValue([]);

      await controller.getConversations(req, res, next);

      expect(chatService.getConversations).toHaveBeenCalledWith('shared-admin', 'ghana');
    });

    it('keeps a dual-role admin on their own identity without the admin mount flag', async () => {
      req.user = { id: 'admin-1', roles: ['admin', 'customer'], permissionKeys: ['dashboard.*'] };
      req.brandKey = 'ghana';
      chatService.getConversations.mockResolvedValue([]);

      await controller.getConversations(req, res, next);

      expect(chatService.getConversations).toHaveBeenCalledWith('admin-1', 'ghana');
    });

    it('filters out conversations user cannot access', async () => {
      req.user = { id: 'admin-1', roles: ['admin'], permissionKeys: ['chat.suppliers'] };
      chatService.getConversations.mockResolvedValue([
        { id: 'c-1', type: 'SUPPLIER_ADMIN', title: 'A' },
        { id: 'c-2', type: 'USER_SUPPORT', title: 'B' },
      ]);

      await controller.getConversations(req, res, next);

      const data = res.json.mock.calls[0][0];
      expect(data.data.conversations).toHaveLength(1);
      expect(data.data.conversations[0].id).toBe('c-1');
    });

    it('allows dashboard.* admins to access all types', async () => {
      req.user.permissionKeys = ['dashboard.*'];
      chatService.getConversations.mockResolvedValue([
        { id: 'c-1', type: 'SUPPLIER_ADMIN' },
        { id: 'c-2', type: 'USER_SUPPORT' },
      ]);

      await controller.getConversations(req, res, next);

      const data = res.json.mock.calls[0][0];
      expect(data.data.conversations).toHaveLength(2);
    });

    it('lets a customer see their operator (SUPPLIER_CUSTOMER), support and expedition threads', async () => {
      req.user = { id: 'cust-1', roles: ['customer'] };
      chatService.getConversations.mockResolvedValue([
        { id: 'c-1', type: 'SUPPLIER_ADMIN', title: 'A' },
        { id: 'c-2', type: 'SUPPLIER_CUSTOMER', title: 'Operator' },
        { id: 'c-3', type: 'EXPEDITION_CUSTOMER', title: 'Support' },
        { id: 'c-4', type: 'USER_SUPPORT', title: 'Help' },
      ]);

      await controller.getConversations(req, res, next);

      const data = res.json.mock.calls[0][0];
      const ids = data.data.conversations.map((c) => c.id);
      expect(ids).toEqual(['c-2', 'c-3', 'c-4']);
    });

    it('lets a supplier+expedition operator see supplier and expedition conversations', async () => {
      req.user = { id: 'op-1', roles: ['supplier', 'expedition'] };
      chatService.getConversations.mockResolvedValue([
        { id: 'c-1', type: 'SUPPLIER_ADMIN', title: 'A' },
        { id: 'c-2', type: 'SUPPLIER_CUSTOMER', title: 'Customer' },
        { id: 'c-3', type: 'EXPEDITION_CUSTOMER', title: 'Support' },
        { id: 'c-4', type: 'USER_SUPPORT', title: 'B' },
      ]);

      await controller.getConversations(req, res, next);

      const data = res.json.mock.calls[0][0];
      const ids = data.data.conversations.map((c) => c.id);
      expect(ids).toEqual(['c-1', 'c-2', 'c-3']);
    });
  });

  describe('getOrCreateConversation', () => {
    it('creates conversation and returns 201', async () => {
      req.body = { recipientId: 'admin-1', type: 'SUPPLIER_ADMIN' };
      prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['admin'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-1', type: 'SUPPLIER_ADMIN' });

      await controller.getOrCreateConversation(req, res, next);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ conversation: expect.any(Object) }) })
      );
    });

    it('throws 400 when recipientId missing', async () => {
      await controller.getOrCreateConversation(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('throws 400 when recipient is self', async () => {
      req.body = { recipientId: 'u-1' };
      await controller.getOrCreateConversation(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('throws 404 when recipient not found', async () => {
      req.body = { recipientId: 'nonexistent' };
      prisma.user.findUnique.mockResolvedValue(null);
      await controller.getOrCreateConversation(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    });

    it('auto-determines type SUPPLIER_CUSTOMER when not provided', async () => {
      req.body = { recipientId: 'customer-1' };
      req.user = { id: 'u-1', roles: ['supplier'] };
      prisma.user.findUnique.mockResolvedValue({ id: 'customer-1', roles: ['customer'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-1' });

      await controller.getOrCreateConversation(req, res, next);

      expect(chatService.findOrCreateConversation).toHaveBeenCalledWith('u-1', 'customer-1', 'SUPPLIER_CUSTOMER');
    });

    it('forwards the Stays booking context to conversation creation', async () => {
      req.body = {
        recipientId: 'guest-1',
        type: 'SUPPLIER_CUSTOMER',
        domain: 'stays',
        stayBookingId: 'sb-1',
        propertyId: 'sp-1',
      };
      prisma.user.findUnique.mockResolvedValue({ id: 'guest-1', roles: ['customer'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-1' });

      await controller.getOrCreateConversation(req, res, next);

      expect(chatService.findOrCreateConversation).toHaveBeenCalledWith(
        'u-1',
        'guest-1',
        'SUPPLIER_CUSTOMER',
        { domain: 'STAYS', stayBookingId: 'sb-1', propertyId: 'sp-1' },
      );
    });

    it('auto-determines type SUPPLIER_ADMIN for supplier messaging admin', async () => {
      req.body = { recipientId: 'admin-1' };
      req.user = { id: 'u-1', roles: ['supplier'] };
      prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['admin'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-1' });

      await controller.getOrCreateConversation(req, res, next);

      expect(chatService.findOrCreateConversation).toHaveBeenCalledWith('u-1', 'admin-1', 'SUPPLIER_ADMIN');
    });

    it('auto-determines USER_SUPPORT and forwards a validated explicit brand', async () => {
      req.body = { recipientId: 'user-1', brand: 'ghana' };
      req.user = { id: 'u-1', roles: ['customer'] };
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', roles: ['customer'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-1' });

      await controller.getOrCreateConversation(req, res, next);

      expect(chatService.findOrCreateConversation).toHaveBeenCalledWith(
        'u-1', 'user-1', 'USER_SUPPORT', { explicitBrand: 'ghana' },
      );
    });

    it('rejects a brand-less USER_SUPPORT on the shared mount (fail closed)', async () => {
      req.body = { recipientId: 'user-1' };
      req.user = { id: 'u-1', roles: ['customer'] };
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', roles: ['customer'] });

      await controller.getOrCreateConversation(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
      expect(chatService.findOrCreateConversation).not.toHaveBeenCalled();
    });

    it('accepts USER_SUPPORT on a brand-scoped mount', async () => {
      req.body = { recipientId: 'user-1' };
      req.user = { id: 'u-1', roles: ['customer'] };
      req.brandKey = 'africa';
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', roles: ['customer'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-1' });

      await controller.getOrCreateConversation(req, res, next);

      expect(chatService.findOrCreateConversation).toHaveBeenCalledWith(
        'u-1', 'user-1', 'USER_SUPPORT', { routeBrand: 'africa' },
      );
    });

    it('rejects an unknown explicit brand with 400', async () => {
      req.body = { recipientId: 'user-1', brand: 'nope' };
      req.user = { id: 'u-1', roles: ['customer'] };
      prisma.user.findUnique.mockResolvedValue({ id: 'user-1', roles: ['customer'] });

      await controller.getOrCreateConversation(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('checks admin permissions for SUPPLIER_ADMIN type', async () => {
      req.body = { recipientId: 'supplier-1', type: 'SUPPLIER_ADMIN' };
      req.user = { id: 'admin-1', roles: ['admin'], permissionKeys: [] };
      prisma.user.findUnique.mockResolvedValue({ id: 'supplier-1', roles: ['supplier'] });

      await controller.getOrCreateConversation(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });
  });

  describe('getMessages', () => {
    it('returns messages with default limit', async () => {
      req.params = { id: 'c-1' };
      chatService.getMessages.mockResolvedValue({ messages: [], hasMore: false, nextCursor: null });

      await controller.getMessages(req, res, next);

      expect(chatService.getMessages).toHaveBeenCalledWith('c-1', 'u-1', undefined, 50, 'u-1');
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: expect.any(Object) });
    });

    it('uses cursor and limit from query', async () => {
      req.params = { id: 'c-1' };
      req.query = { cursor: '2026-06-01T00:00:00.000Z', limit: '20' };
      chatService.getMessages.mockResolvedValue({ messages: [], hasMore: false, nextCursor: null });

      await controller.getMessages(req, res, next);

      expect(chatService.getMessages).toHaveBeenCalledWith('c-1', 'u-1', '2026-06-01T00:00:00.000Z', 20, 'u-1');
    });

    it('caps limit at 100', async () => {
      req.params = { id: 'c-1' };
      req.query = { limit: '200' };
      chatService.getMessages.mockResolvedValue({ messages: [], hasMore: false, nextCursor: null });

      await controller.getMessages(req, res, next);

      expect(chatService.getMessages).toHaveBeenCalledWith('c-1', 'u-1', undefined, 100, 'u-1');
    });
  });

  describe('sendMessage', () => {
    it('sends message and returns it', async () => {
      req.params = { id: 'c-1' };
      req.body = { content: 'Hello' };
      chatService.sendMessage.mockResolvedValue({ id: 'm-1', content: 'Hello' });

      await controller.sendMessage(req, res, next);

      expect(chatService.sendMessage).toHaveBeenCalledWith('c-1', 'u-1', 'u-1', 'Hello', { url: undefined, type: undefined });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: { message: { id: 'm-1', content: 'Hello' } } });
    });

    it('throws 400 when content and attachment both missing', async () => {
      req.params = { id: 'c-1' };
      req.body = {};
      await controller.sendMessage(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('sends message with attachment', async () => {
      req.params = { id: 'c-1' };
      req.body = { content: '', attachmentUrl: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/chat-attachments/img.jpg', attachmentType: 'image' };
      chatService.sendMessage.mockResolvedValue({ id: 'm-1' });
      prisma.conversationParticipant.findFirst.mockResolvedValue({ userId: 'admin-1' });

      await controller.sendMessage(req, res, next);

      expect(chatService.sendMessage).toHaveBeenCalledWith('c-1', 'u-1', 'u-1', '', { url: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/chat-attachments/img.jpg', type: 'image' });
    });

    it('handles no io gracefully', async () => {
      req.params = { id: 'c-1' };
      req.app.get.mockReturnValue(null);
      req.body = { content: 'Hello' };
      chatService.sendMessage.mockResolvedValue({ id: 'm-1' });

      await controller.sendMessage(req, res, next);

      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe('markAsRead', () => {
    it('marks as read and emits socket event', async () => {
      req.params = { id: 'c-1' };
      chatService.markAsRead.mockResolvedValue({ lastReadAt: new Date() });
      prisma.conversationParticipant.findFirst.mockResolvedValue({ userId: 'admin-1' });

      await controller.markAsRead(req, res, next);

      expect(chatService.markAsRead).toHaveBeenCalledWith('c-1', 'u-1');
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: expect.any(Object) });
    });

    it('handles no io gracefully', async () => {
      req.params = { id: 'c-1' };
      req.app.get.mockReturnValue(null);
      chatService.markAsRead.mockResolvedValue({ lastReadAt: new Date() });

      await controller.markAsRead(req, res, next);
      expect(res.json).toHaveBeenCalled();
    });
  });

  // A team member is a separate account from the business they work for, so
  // every chat call carries BOTH ids: the supplier account (access) and the
  // member (authorship). Owners/customers simply pass the same id twice.
  describe('team member identity (req.supplierId from the chat route guard)', () => {
    beforeEach(() => {
      req.user = { id: 'member-1', roles: ['supplier'], permissionKeys: ['chat.suppliers'] };
      req.supplierId = 'owner-1';
    });

    it('lists the supplier account conversations', async () => {
      chatService.getConversations.mockResolvedValue([]);

      await controller.getConversations(req, res, next);

      expect(chatService.getConversations).toHaveBeenCalledWith('owner-1', null);
    });

    it('counts the supplier account unread messages', async () => {
      chatService.getUnreadCount.mockResolvedValue({ unreadCount: 2 });

      await controller.getUnreadCount(req, res, next);

      expect(chatService.getUnreadCount).toHaveBeenCalledWith('owner-1', null, null);
    });

    it('reads and hides per the member while accessing the supplier account', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      chatService.getMessages.mockResolvedValue({ messages: [], hasMore: false, nextCursor: null });
      chatService.hideMessageForMe.mockResolvedValue('member-1');

      await controller.getMessages(req, res, next);
      expect(chatService.getMessages).toHaveBeenCalledWith('c-1', 'owner-1', undefined, 50, 'member-1');

      await controller.hideMessageForMe(req, res, next);
      expect(chatService.hideMessageForMe).toHaveBeenCalledWith('c-1', 'm-1', 'owner-1', 'member-1');
      expect(mockIo.to).toHaveBeenCalledWith('user:member-1');
    });

    it('sends through the supplier account but records the member as author', async () => {
      req.params = { id: 'c-1' };
      req.body = { content: 'Hello' };
      chatService.sendMessage.mockResolvedValue({ id: 'm-2' });

      await controller.sendMessage(req, res, next);

      expect(chatService.sendMessage).toHaveBeenCalledWith('c-1', 'owner-1', 'member-1', 'Hello', {
        url: undefined,
        type: undefined,
      });
    });

    it('marks the supplier account conversation read', async () => {
      req.params = { id: 'c-1' };
      chatService.markAsRead.mockResolvedValue({ lastReadAt: new Date() });

      await controller.markAsRead(req, res, next);

      expect(chatService.markAsRead).toHaveBeenCalledWith('c-1', 'owner-1');
    });

    it('refuses to open a conversation with their own supplier account', async () => {
      req.body = { recipientId: 'owner-1' };
      prisma.user.findUnique.mockResolvedValue({ id: 'owner-1', roles: ['customer'] });

      await controller.getOrCreateConversation(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
      expect(chatService.findOrCreateConversation).not.toHaveBeenCalled();
    });

    it('opens the conversation on the supplier account', async () => {
      req.body = { recipientId: 'admin-1' };
      prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['admin'] });
      chatService.findOrCreateConversation.mockResolvedValue({ id: 'c-2' });

      await controller.getOrCreateConversation(req, res, next);

      expect(chatService.findOrCreateConversation).toHaveBeenCalledWith('owner-1', 'admin-1', 'SUPPLIER_ADMIN');
    });

    it('notifies the owner room too when a member deletes a conversation', async () => {
      req.params = { id: 'c-1' };
      prisma.conversationParticipant.findMany.mockResolvedValue([{ userId: 'admin-1' }]);
      chatService.deleteConversation.mockResolvedValue(undefined);

      await controller.deleteConversation(req, res, next);

      expect(chatService.deleteConversation).toHaveBeenCalledWith('c-1', 'owner-1');
      const rooms = mockIo.to.mock.calls.map(([room]) => room);
      expect(rooms).toContain('user:owner-1');
    });
  });

  describe('getUnreadCount', () => {
    it('returns unread count', async () => {
      chatService.getUnreadCount.mockResolvedValue({ unreadCount: 3 });

      await controller.getUnreadCount(req, res, next);

      expect(chatService.getUnreadCount).toHaveBeenCalledWith('u-1', null, null);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: { unreadCount: 3 } });
    });

    it('passes the type filter through to the service', async () => {
      req.query = { type: 'SUPPLIER_ADMIN' };
      chatService.getUnreadCount.mockResolvedValue({ unreadCount: 0 });

      await controller.getUnreadCount(req, res, next);

      expect(chatService.getUnreadCount).toHaveBeenCalledWith('u-1', ['SUPPLIER_ADMIN'], null);
    });

    it('parses comma-separated type filters', async () => {
      req.query = { type: 'SUPPLIER_ADMIN,USER_SUPPORT' };
      chatService.getUnreadCount.mockResolvedValue({ unreadCount: 0 });

      await controller.getUnreadCount(req, res, next);

      expect(chatService.getUnreadCount).toHaveBeenCalledWith('u-1', ['SUPPLIER_ADMIN', 'USER_SUPPORT'], null);
    });

    it('brand-scopes the count for admins', async () => {
      req.user = { id: 'admin-1', roles: ['admin'], permissionKeys: ['dashboard.*'] };
      req.brandKey = 'ghana';
      chatService.getUnreadCount.mockResolvedValue({ unreadCount: 0 });

      await controller.getUnreadCount(req, res, next);

      expect(chatService.getUnreadCount).toHaveBeenCalledWith('admin-1', null, 'ghana');
    });
  });

  describe('updateMessage', () => {
    it('updates message and emits socket event', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      req.body = { content: 'Updated' };
      chatService.updateMessage.mockResolvedValue({ id: 'm-1', content: 'Updated', editedAt: new Date() });

      await controller.updateMessage(req, res, next);

      expect(chatService.updateMessage).toHaveBeenCalledWith('c-1', 'm-1', 'u-1', 'u-1', 'Updated');
      expect(mockIo.to).toHaveBeenCalledWith('conversation:c-1');
    });

    it('throws 400 when content missing', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      req.body = {};
      await controller.updateMessage(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('handles no io gracefully', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      req.app.get.mockReturnValue(null);
      req.body = { content: 'Updated' };
      chatService.updateMessage.mockResolvedValue({ id: 'm-1' });

      await controller.updateMessage(req, res, next);
      expect(res.json).toHaveBeenCalled();
    });
  });

  describe('deleteMessage', () => {
    it('deletes message and emits socket event', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };

      await controller.deleteMessage(req, res, next);

      expect(chatService.deleteMessage).toHaveBeenCalledWith('c-1', 'm-1', 'u-1', 'u-1');
      expect(mockIo.to).toHaveBeenCalledWith('conversation:c-1');
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: null });
    });

    it('handles no io gracefully', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      req.app.get.mockReturnValue(null);

      await controller.deleteMessage(req, res, next);
      expect(res.json).toHaveBeenCalled();
    });
  });

  describe('hideMessageForMe', () => {
    it('hides own message and emits to the USER room only (not conversation)', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      chatService.hideMessageForMe.mockResolvedValue('u-1');

      await controller.hideMessageForMe(req, res, next);

      expect(chatService.hideMessageForMe).toHaveBeenCalledWith('c-1', 'm-1', 'u-1', 'u-1');
      expect(mockIo.to).toHaveBeenCalledWith('user:u-1');
      expect(mockIo.to).not.toHaveBeenCalledWith('conversation:c-1');
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: null });
    });

    it('handles no io gracefully', async () => {
      req.params = { id: 'c-1', messageId: 'm-1' };
      req.app.get.mockReturnValue(null);
      chatService.hideMessageForMe.mockResolvedValue('u-1');

      await controller.hideMessageForMe(req, res, next);
      expect(res.json).toHaveBeenCalled();
    });
  });

  describe('deleteConversation', () => {
    it('deletes conversation and notifies participants', async () => {
      req.params = { id: 'c-1' };
      prisma.conversationParticipant.findMany.mockResolvedValue([
        { userId: 'u-1' },
        { userId: 'u-2' },
      ]);

      await controller.deleteConversation(req, res, next);

      expect(prisma.conversationParticipant.findMany).toHaveBeenCalledWith({
        where: { conversationId: 'c-1' },
        select: { userId: true },
      });
      expect(chatService.deleteConversation).toHaveBeenCalledWith('c-1', 'u-1');
      expect(mockIo.to).toHaveBeenCalledWith('user:u-1');
      expect(mockIo.to).toHaveBeenCalledWith('user:u-2');
      expect(mockIo.emit).toHaveBeenCalledWith('chat:conversation-deleted', { conversationId: 'c-1' });
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: null });
    });

    it('handles no io gracefully', async () => {
      req.params = { id: 'c-1' };
      req.app.get.mockReturnValue(null);
      prisma.conversationParticipant.findMany.mockResolvedValue([]);

      await controller.deleteConversation(req, res, next);
      expect(res.json).toHaveBeenCalled();
    });
  });

  describe('uploadImage', () => {
    it('returns file URL when file provided', async () => {
      req.file = { path: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/chat-attachments/img.jpg' };

      await controller.uploadImage(req, res, next);

      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        data: { url: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/chat-attachments/img.jpg', type: 'image' },
      });
    });

    it('throws 400 when no file provided', async () => {
      await controller.uploadImage(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });
  });
});
