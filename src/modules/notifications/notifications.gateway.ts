import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import type { UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export interface NotificationRealtimeEvent {
  type: 'created' | 'resolved';
  id?: string;
  kind?: string;
  title?: string;
  body?: string | null;
  refType?: string | null;
  refId?: string | null;
  createdAt?: Date | string;
}

function parseAllowedOrigins(): string[] {
  return (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * TOR §10 — Real-time notifications along the approval chain:
 *   Valuer -> Payment -> Financial Controller / Warehouse / Admin
 *
 * Each client joins two rooms: one for their user id (direct messages) and
 * one for their role (broadcasts such as "a Valuer created a Buyback"), so a
 * notification can target either without the gateway tracking sockets itself.
 */
@WebSocketGateway({
  namespace: '/ws',
  cors: {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      const allowedOrigins = parseAllowedOrigins();
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`WebSocket CORS blocked: ${origin}`), false);
    },
    credentials: true,
  },
})
export class NotificationsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(NotificationsGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async handleConnection(client: Socket): Promise<void> {
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');

    if (!token) {
      client.disconnect(true);
      return;
    }

    try {
      const payload = await this.jwt.verifyAsync<{ sub: string; role: UserRole }>(token, {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
      });

      // Mirror JwtStrategy: re-read user from DB so deactivated/deleted accounts
      // or role changes take effect immediately rather than waiting for JWT expiry.
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, role: true, isActive: true, deletedAt: true },
      });

      if (!user || !user.isActive || user.deletedAt) {
        client.disconnect(true);
        return;
      }

      await client.join(`user:${user.id}`);
      await client.join(`role:${user.role}`);
      client.data.userId = user.id;
      client.data.role = user.role;
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    this.logger.debug(`socket disconnected: ${client.id}`);
  }

  /** Push to one person. */
  emitToUser(userId: string, event: NotificationRealtimeEvent): void {
    this.emitToTargets({ userIds: [userId] }, event);
  }

  /** Push to everyone holding a role (e.g. all Financial Controllers). */
  emitToRole(role: UserRole, event: NotificationRealtimeEvent): void {
    this.emitToTargets({ roles: [role] }, event);
  }

  /**
   * Push once to the union of user and role rooms. Socket.IO deduplicates
   * sockets belonging to multiple target rooms so a user never receives
   * duplicate events for the same notification.
   */
  emitToTargets(
    targets: { userIds?: Iterable<string>; roles?: Iterable<UserRole> },
    event: NotificationRealtimeEvent,
  ): void {
    if (!this.server) return;

    const rooms = new Set<string>();
    if (targets.userIds) {
      for (const id of targets.userIds) {
        if (id) rooms.add(`user:${id}`);
      }
    }
    if (targets.roles) {
      for (const role of targets.roles) {
        if (role) rooms.add(`role:${role}`);
      }
    }

    if (rooms.size === 0) return;
    this.server.to(Array.from(rooms)).emit('notification', event);
  }
}
