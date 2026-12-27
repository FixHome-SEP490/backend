import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { isUUID } from 'class-validator';
import { Server, Socket } from 'socket.io';
import { Repository } from 'typeorm';
import { AccountStatus } from '../../../shared/enums';
import { RbacService } from '../../rbac/rbac.service';
import { User } from '../../users/entities/user.entity';
import { SupportCase } from '../entities/support-case.entity';
import { isSupportChatStaff } from './support-case-chat.policy';

interface SupportChatSocket extends Socket {
  /** Set by MessagingGateway when the socket authenticated with its JWT. */
  data: { user?: { id: string; role: string } };
}

export type SupportChatEvent = 'support-chat:message' | 'support-chat:read' | 'support-chat:draft';

const caseRoom = (caseId: string) => `support-chat:${caseId}`;
/** Same personal room MessagingGateway joins every socket to on connect. */
const userRoom = (userId: string) => `user:${userId}`;

/**
 * B7 live updates on the existing /chat namespace. Identity comes from MessagingGateway's handshake; this gateway
 * adds no connection handling of its own. Customers and technicians get their thread through their personal room.
 * Staff join one room per case they have open, and every join re-checks the account and the permission, so a
 * manager who lost access is refused the next time. Rooms are not restored after a reconnect: clients join again.
 */
@WebSocketGateway({ namespace: '/chat', cors: { origin: true, credentials: true } })
export class SupportChatGateway {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(SupportChatGateway.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(SupportCase) private readonly cases: Repository<SupportCase>,
    private readonly rbac: RbacService,
  ) {}

  @SubscribeMessage('support-chat:join')
  async onJoin(
    @ConnectedSocket() client: SupportChatSocket,
    @MessageBody() body: { caseId?: unknown },
  ): Promise<{ joined: boolean }> {
    const caseId = body?.caseId;
    const actorId = client.data?.user?.id;
    if (!actorId || typeof caseId !== 'string' || !isUUID(caseId)) return { joined: false };
    try {
      // Re-read the account: the role or status may have changed since the socket connected.
      const user = await this.users.findOne({ where: { id: actorId }, select: { id: true, role: true, status: true, isActive: true } });
      if (!user || user.status !== AccountStatus.ACTIVE || !user.isActive || !isSupportChatStaff(user.role)) {
        return { joined: false };
      }
      if (!(await this.rbac.hasPermission(user.role, 'support:read_all', user.id))) return { joined: false };
      if (!(await this.cases.exists({ where: { id: caseId } }))) return { joined: false };
      await client.join(caseRoom(caseId));
      return { joined: true };
    } catch (error) {
      this.logger.warn(`support-chat:join failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return { joined: false };
    }
  }

  @SubscribeMessage('support-chat:leave')
  async onLeave(
    @ConnectedSocket() client: SupportChatSocket,
    @MessageBody() body: { caseId?: unknown },
  ): Promise<{ left: boolean }> {
    const caseId = body?.caseId;
    if (typeof caseId !== 'string' || !isUUID(caseId)) return { left: false };
    await client.leave(caseRoom(caseId));
    return { left: true };
  }

  emitToCase(caseId: string, event: SupportChatEvent, payload: object): void {
    this.server?.to(caseRoom(caseId)).emit(event, payload);
  }

  emitToUser(userId: string, event: SupportChatEvent, payload: object): void {
    this.server?.to(userRoom(userId)).emit(event, payload);
  }
}
