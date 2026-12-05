import { randomUUID } from 'node:crypto';
import type { ZitadelProvisioningService } from '../users/zitadel-provisioning.service.js';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { customerEmailExists, lockCustomerEmails } from '../customers/customer-email.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AdminRegistrationDraft, RegistrationDraft } from './registration-input.js';

@Injectable()
export class RegistrationService {
  constructor(private readonly prisma: PrismaService) {}

  async register(identity: { subject: string; email: string }, input: RegistrationDraft) {
    return this.prisma.$transaction(async (tx) => {
      await lockCustomerEmails(tx);
      const [existingUser, existingRegistration, existingCustomer] = await Promise.all([
        tx.user.findFirst({ where: { OR: [{ externalAuthId: identity.subject }, { email: { equals: identity.email, mode: 'insensitive' } }] }, select: { id: true } }),
        tx.customerRegistration.findUnique({ where: { emailKey: identity.email }, select: { id: true } }),
        customerEmailExists(tx, identity.email),
      ]);
      if (existingUser || existingRegistration || existingCustomer) throw new ConflictException('No se pudo completar la solicitud. Contactá a Ohana.');
      const customer = await tx.customer.create({ data: { ...input, email: identity.email, enabled: false } });
      const user = await tx.user.create({ data: { displayName: input.displayName, email: identity.email, externalAuthId: identity.subject, role: 'CUSTOMER', enabled: false } });
      await tx.customerRegistration.create({ data: { customerId: customer.id, userId: user.id, emailKey: identity.email } });
      await tx.customerCreationAudit.create({ data: { customerId: customer.id, actorUserId: user.id, source: 'SELF' } });
      return { status: 'pending' as const };
    });
  }

  async registerByAdmin(actorId: string, input: AdminRegistrationDraft, invite = false) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(20261118, 20)`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${actorId} FOR UPDATE`;
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, enabled: true } });
      if (!actor?.enabled || actor.role !== 'ADMIN') throw new ForbiddenException('Operation not permitted');
      await lockCustomerEmails(tx);
      if (input.email) {
        const [customer, registration] = await Promise.all([
          customerEmailExists(tx, input.email),
          tx.customerRegistration.findUnique({ where: { emailKey: input.email }, include: { customer: true } }),
        ]);
        if (invite && registration?.inviteSubject && registration.customer.email === input.email &&
            registration.customer.displayName === input.displayName && registration.customer.type === input.type &&
            registration.customer.phone === input.phone) return { id: registration.customerId };
        if (invite && await tx.user.findFirst({ where: { email: { equals: input.email, mode: 'insensitive' } } }))
          throw new ConflictException('Ya existe un usuario con ese correo.');
        if (customer || registration) throw new ConflictException('No se pudo completar el registro. Revisá el correo.');
      }
      const customer = await tx.customer.create({ data: { ...input, enabled: true }, select: { id: true } });
      await tx.customerCreationAudit.create({ data: { customerId: customer.id, actorUserId: actorId, source: 'ADMIN' } });
      if (invite && input.email) {
        const user = await tx.user.create({ data: { displayName: input.displayName, email: input.email, role: 'CUSTOMER', enabled: false } });
        await tx.userCreationAudit.create({ data: { actorUserId: actorId, targetUserId: user.id, role: 'CUSTOMER' } });
        await tx.customerRegistration.create({ data: { customerId: customer.id, userId: user.id, emailKey: input.email,
          pending: false, approvedAt: new Date(), approvedById: actorId, inviteSubject: randomUUID() } });
      }
      return { id: customer.id };
    });
  }

  async deliverInvitation(actorId: string, customerId: string, provider: ZitadelProvisioningService) {
    await this.prisma.$transaction(async tx => {
      // Only serialize deliveries for this customer while waiting for the identity provider.
      await tx.$queryRaw`SELECT "id" FROM "CustomerRegistration" WHERE "customerId" = ${customerId} FOR UPDATE`;
      const registration = await tx.customerRegistration.findUniqueOrThrow({
        where: { customerId }, include: { customer: true, user: true },
      });
      const actor = await tx.user.findUnique({ where: { id: actorId } });
      if (!actor?.enabled || actor.role !== 'ADMIN') throw new ForbiddenException('Operation not permitted');
      const { user, customer, inviteSubject, emailKey } = registration;
      if (!inviteSubject || !customer.enabled || user.role !== 'CUSTOMER' || customer.email !== emailKey ||
          user.email !== emailKey || registration.pending) throw new ConflictException('Revisá el acceso del cliente.');
      if (user.externalAuthId === inviteSubject && user.enabled) return;
      if (user.externalAuthId || user.enabled) throw new ConflictException('Revisá el acceso del cliente.');
      await provider.sendCustomerInvitation(inviteSubject, emailKey, customer.displayName);
      const updated = await tx.user.updateMany({ where: { id: user.id, externalAuthId: null, enabled: false, role: 'CUSTOMER' },
        data: { externalAuthId: inviteSubject, enabled: true } });
      if (!updated.count) throw new ConflictException('El acceso cambió durante el envío.');
      await tx.userAccessAudit.create({ data: { actorUserId: actorId, targetUserId: user.id,
        previousRole: 'CUSTOMER', previousEnabled: false, nextRole: 'CUSTOMER', nextEnabled: true } });
    }, { timeout: 25000 });
  }

  async listPending(page: number) {
    const where = { pending: true };
    const pageSize = 25;
    const [items, total] = await Promise.all([
      this.prisma.customerRegistration.findMany({
        where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize,
        select: { id: true, createdAt: true, customer: { select: { displayName: true, type: true, email: true, phone: true } } },
      }),
      this.prisma.customerRegistration.count({ where }),
    ]);
    return { items, page, totalPages: Math.ceil(total / pageSize), total };
  }

  async approve(actorId: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(20261118, 20)`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${actorId} FOR UPDATE`;
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, enabled: true } });
      if (!actor?.enabled || actor.role !== 'ADMIN') throw new ForbiddenException('Operation not permitted');
      const registration = await tx.customerRegistration.findUnique({ where: { id }, include: { user: true, customer: true } });
      if (!registration) throw new NotFoundException('Solicitud no encontrada');
      if (!registration.pending || registration.user.role !== 'CUSTOMER' || registration.user.enabled || registration.customer.enabled)
        throw new ConflictException('La solicitud ya no está pendiente o requiere revisión.');
      await tx.customer.update({ where: { id: registration.customerId }, data: { enabled: true } });
      await tx.user.update({ where: { id: registration.userId }, data: { enabled: true } });
      const audit = await tx.userAccessAudit.create({ data: { actorUserId: actorId, targetUserId: registration.userId,
        previousRole: 'CUSTOMER', previousEnabled: false, nextRole: 'CUSTOMER', nextEnabled: true } });
      await tx.customerRegistration.update({ where: { id }, data: { pending: false, approvedAt: audit.occurredAt, approvedById: actorId } });
      return { status: 'approved' as const };
    });
  }
}
