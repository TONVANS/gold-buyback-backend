import { Injectable, NotFoundException } from '@nestjs/common';
import type { NotificationKind, Prisma, UserRole, WhatsAppStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsGateway } from './notifications.gateway';
import { WhatsAppService } from './whatsapp.service';

export interface CreateNotificationInput {
  kind: NotificationKind;
  title: string;
  body?: string;
  refType?: string;
  refId?: string;
  /** Target one person, a whole role, or both. */
  recipientUserId?: string;
  recipientRole?: UserRole;
}

export interface NotificationItemDto {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string | null;
  refType: string | null;
  refId: string | null;
  createdAt: Date;
  readAt: Date | null;
  resolvedAt: Date | null;
  isRead: boolean;
}

export interface NotificationListResponse {
  items: NotificationItemDto[];
  unreadCount: number;
  nextCursor: string | null;
}

export interface ListNotificationsOptions {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string;
}

/**
 * Notification kinds representing pending actions/approvals that should
 * auto-resolve once the underlying item is approved, rejected, cancelled,
 * or completed.
 */
export const PENDING_ACTION_NOTIFICATION_KINDS: NotificationKind[] = [
  'BUYBACK_CREATED',
  'EXCHANGE_CREATED',
  'CREDIT_CREATED',
  'CASH_REQUEST',
  'SHIFT_CLOSE',
  'GOLD_HANDOVER',
  'STOCK_OUT_APPROVAL',
  'FACTORY_ASSESSMENT',
];

/**
 * Notifications are persisted first and pushed second (post-commit), so a user
 * who was offline when the event happened still sees it in the bell on next
 * login, and online clients never race ahead of an uncommitted DB transaction.
 *
 * Two delivery channels (TOR §10):
 *
 *  - **Socket.IO** — immediate after DB commit. Losing it costs nothing,
 *    because the bell also re-reads from the API.
 *  - **WhatsApp** — queued here and delivered afterwards by
 *    `NotificationDispatcherService`. It is queued rather than sent inline
 *    precisely because `notify()` usually runs INSIDE a business transaction;
 *    an HTTP call there would hold row locks open and let a gateway timeout
 *    roll back a gold transaction.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: NotificationsGateway,
    private readonly whatsapp: WhatsAppService,
  ) {}

  async notify(input: CreateNotificationInput, tx?: Prisma.TransactionClient) {
    const client = tx ?? this.prisma;

    const { status, to } = await this.resolveWhatsAppTarget(client, input);

    const notification = await client.notification.create({
      data: {
        kind: input.kind,
        title: input.title,
        body: input.body ?? null,
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        recipientUserId: input.recipientUserId ?? null,
        recipientRole: input.recipientRole ?? null,
        whatsappStatus: status,
        whatsappTo: to,
      },
    });

    const userIds = input.recipientUserId ? [input.recipientUserId] : [];
    const roles = input.recipientRole ? [input.recipientRole] : [];

    // Emit ONLY after the enclosing transaction commits (or immediately if no tx),
    // and never leak internal WhatsApp fields over Socket.IO.
    this.prisma.onCommit(tx, () => {
      this.gateway.emitToTargets(
        { userIds, roles },
        {
          type: 'created',
          id: notification.id,
          kind: notification.kind,
          title: notification.title,
          body: notification.body,
          refType: notification.refType,
          refId: notification.refId,
          createdAt: notification.createdAt,
        },
      );
    });

    return notification;
  }

  /**
   * Auto-resolve pending-action notifications for a business record once it has
   * been approved, rejected, cancelled, or completed. Resolved notifications
   * remain in history but immediately clear from unread counts for everyone in
   * the target role.
   */
  async resolveByRef(
    refType: string,
    refId: string,
    tx?: Prisma.TransactionClient,
    kinds: NotificationKind[] = PENDING_ACTION_NOTIFICATION_KINDS,
  ): Promise<{ count: number }> {
    const client = tx ?? this.prisma;
    const where: Prisma.NotificationWhereInput = {
      refType,
      refId,
      resolvedAt: null,
      kind: { in: kinds },
    };

    const targets = await client.notification.findMany({
      where,
      select: { id: true, recipientUserId: true, recipientRole: true },
    });

    if (targets.length === 0) return { count: 0 };

    const result = await client.notification.updateMany({
      where: { id: { in: targets.map((t) => t.id) }, resolvedAt: null },
      data: { resolvedAt: new Date() },
    });

    if (result.count > 0) {
      const userIds = new Set<string>();
      const roles = new Set<UserRole>();
      for (const target of targets) {
        if (target.recipientUserId) userIds.add(target.recipientUserId);
        if (target.recipientRole) roles.add(target.recipientRole);
      }

      this.prisma.onCommit(tx, () => {
        this.gateway.emitToTargets({ userIds, roles }, { type: 'resolved', refType, refId });
      });
    }

    return { count: result.count };
  }

  /**
   * Decide whether this notification gets a WhatsApp copy, and to which
   * number.
   *
   * The number is resolved and SNAPSHOTTED now rather than at send time, so a
   * later profile edit cannot redirect an already-queued message.
   *
   * A role-targeted notification resolves to a single recipient only when
   * exactly one opted-in user holds that role. Fanning one alert out to a
   * whole role over WhatsApp is how a notification system turns into spam —
   * and the in-app bell already reaches everyone in the role.
   */
  private async resolveWhatsAppTarget(
    client: Prisma.TransactionClient | PrismaService,
    input: CreateNotificationInput,
  ): Promise<{ status: WhatsAppStatus; to: string | null }> {
    if (!this.whatsapp.enabled || !this.whatsapp.configured) {
      return { status: 'SKIPPED', to: null };
    }

    const candidates = input.recipientUserId
      ? await client.user.findMany({
          where: { id: input.recipientUserId, isActive: true, deletedAt: null, notifyWhatsApp: true },
          select: { whatsappNumber: true, phone: true },
        })
      : input.recipientRole
        ? await client.user.findMany({
            where: {
              role: input.recipientRole,
              isActive: true,
              deletedAt: null,
              notifyWhatsApp: true,
            },
            select: { whatsappNumber: true, phone: true },
          })
        : [];

    if (candidates.length !== 1) return { status: 'SKIPPED', to: null };

    const candidate = candidates[0]!;
    const chatId = WhatsAppService.toChatId(candidate.whatsappNumber ?? candidate.phone);
    if (!chatId) return { status: 'SKIPPED', to: null };

    return { status: 'PENDING', to: WhatsAppService.toNumber(chatId) };
  }

  private audienceWhere(userId: string, role: UserRole): Prisma.NotificationWhereInput {
    return { OR: [{ recipientUserId: userId }, { recipientRole: role }] };
  }

  private unreadWhere(userId: string, role: UserRole): Prisma.NotificationWhereInput {
    return {
      AND: [
        this.audienceWhere(userId, role),
        { resolvedAt: null },
        { reads: { none: { userId } } },
      ],
    };
  }

  async listForUser(
    userId: string,
    role: UserRole,
    options: ListNotificationsOptions = {},
  ): Promise<NotificationListResponse> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20) || 20, 1), 100);
    const listWhere = options.unreadOnly
      ? this.unreadWhere(userId, role)
      : this.audienceWhere(userId, role);

    const [rows, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: listWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
        select: {
          id: true,
          kind: true,
          title: true,
          body: true,
          refType: true,
          refId: true,
          createdAt: true,
          resolvedAt: true,
          reads: {
            where: { userId },
            select: { readAt: true },
            take: 1,
          },
        },
      }),
      this.prisma.notification.count({
        where: this.unreadWhere(userId, role),
      }),
    ]);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

    const items: NotificationItemDto[] = pageRows.map((row) => {
      const userReadAt = row.reads[0]?.readAt ?? null;
      const effectiveReadAt = userReadAt ?? row.resolvedAt;
      return {
        id: row.id,
        kind: row.kind,
        title: row.title,
        body: row.body,
        refType: row.refType,
        refId: row.refId,
        createdAt: row.createdAt,
        readAt: effectiveReadAt,
        resolvedAt: row.resolvedAt,
        isRead: Boolean(effectiveReadAt),
      };
    });

    return { items, unreadCount, nextCursor };
  }

  async markRead(id: string, userId: string, role: UserRole) {
    const existing = await this.prisma.notification.findFirst({
      where: {
        id,
        AND: [this.audienceWhere(userId, role)],
      },
      select: { id: true, resolvedAt: true },
    });

    if (!existing) {
      throw new NotFoundException('ບໍ່ພົບການແຈ້ງເຕືອນ');
    }

    const receipt = await this.prisma.notificationRead.upsert({
      where: { notificationId_userId: { notificationId: id, userId } },
      create: { notificationId: id, userId, readAt: new Date() },
      update: {},
      select: { readAt: true },
    });

    return {
      id: existing.id,
      readAt: receipt.readAt,
      resolvedAt: existing.resolvedAt,
      isRead: true,
    };
  }

  async markAllRead(userId: string, role: UserRole): Promise<{ count: number }> {
    const unreadRows = await this.prisma.notification.findMany({
      where: this.unreadWhere(userId, role),
      select: { id: true },
    });

    if (unreadRows.length === 0) return { count: 0 };

    const now = new Date();
    const result = await this.prisma.notificationRead.createMany({
      data: unreadRows.map((row) => ({
        notificationId: row.id,
        userId,
        readAt: now,
      })),
      skipDuplicates: true,
    });

    return { count: result.count };
  }

  /** WhatsApp delivery log, for the Admin settings screen. */
  whatsappLog(limit = 100) {
    return this.prisma.notification.findMany({
      where: { whatsappStatus: { not: 'SKIPPED' } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 500),
      select: {
        id: true,
        title: true,
        createdAt: true,
        whatsappStatus: true,
        whatsappTo: true,
        whatsappSentAt: true,
        whatsappAttempts: true,
        whatsappError: true,
      },
    });
  }
}
