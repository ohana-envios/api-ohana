import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AuthTokenService } from '../dist/auth/auth-token.service.js';
import { PrismaService } from '../dist/prisma/prisma.service.js';
import { ZitadelProvisioningService } from '../dist/users/zitadel-provisioning.service.js';

test('admin invites a customer, recovers an interrupted delivery and enables only that identity', async () => {
  assert.equal(process.env.DATABASE_URL, 'postgresql://ohana_test@127.0.0.1:56543/ohana_isolated_test');
  const { AppModule } = await import('../dist/app.module.js');
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const admin = randomUUID();
  const email = admin + '@example.invalid';
  const issuer = 'https://identity.example.invalid';
  const service = new ZitadelProvisioningService(new ConfigService({
    ZITADEL_ISSUER_URL: issuer, ZITADEL_ORG_ID: 'org', ZITADEL_USER_SERVICE_TOKEN: 'fixture',
    ZITADEL_USER_INVITER_SUBJECTS: admin,
  }));
  const injected = app.get(ZitadelProvisioningService);
  injected.canInvite = service.canInvite.bind(service);
  injected.sendCustomerInvitation = service.sendCustomerInvitation.bind(service);
  app.get(AuthTokenService).verify = async token => ({ sub: token });
  let subject;
  let sends = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    if (target.origin !== issuer) return original(url, init);
    if (target.pathname === '/v2/users/new') {
      const input = JSON.parse(init.body);
      assert.equal(input.human.email.email, email);
      assert.deepEqual(input.human.email.returnCode, {});
      if (subject) return new Response(null, { status: 409 });
      subject = input.userId;
      return Response.json({ id: subject });
    }
    if (target.pathname === '/v2/users/' + subject) {
      return Response.json({ user: { userId: subject, details: { resourceOwner: 'org' }, human: { email: { email } } } });
    }
    assert.equal(target.pathname, '/v2/users/' + subject + '/invite_code');
    assert.equal(JSON.parse(init.body).sendCode.applicationName, 'Ohana Envíos');
    return new Response('{}', { status: ++sends === 1 ? 503 : 200 });
  };
  try {
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const origin = await app.getUrl();
    const db = app.get(PrismaService);
    await db.user.create({ data: { role: 'ADMIN', externalAuthId: admin, email: 'admin-' + email, displayName: 'Admin' } });
    const post = (actor = admin, recipient = email) => fetch(origin + '/api/customer-registrations/admin/invite', { method: 'POST',
      headers: { Authorization: 'Bearer ' + actor, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'PERSON', phone: '', email: recipient, displayName: 'Cliente Prueba' }) });
    const otherAdmin = randomUUID();
    await db.user.create({ data: { role: 'ADMIN', externalAuthId: otherAdmin, email: otherAdmin + '@example.invalid', displayName: 'Otro admin' } });
    assert.equal((await post(otherAdmin)).status, 403);
    assert.equal((await post(admin, '')).status, 400);
    assert.equal(await db.customer.count({ where: { email } }), 0);
    assert.equal((await post()).status, 502);
    assert.equal((await db.user.findUniqueOrThrow({ where: { email } })).enabled, false);
    const responses = await Promise.all([post(), post()]);
    assert.deepEqual(responses.map(r => r.status), [201, 201]);
    const [first, second] = await Promise.all(responses.map(r => r.json()));
    assert.deepEqual(first, second);
    assert.equal(first.invitation, 'sent');
    assert.equal(sends, 2);
    const registration = await db.customerRegistration.findUniqueOrThrow({ where: { customerId: first.id }, include: { user: true } });
    assert.equal(registration.user.externalAuthId, subject);
    assert.equal(registration.user.role, 'CUSTOMER');
    assert.equal(registration.pending, false);
    assert.equal(await db.userAccessAudit.count({ where: { targetUserId: registration.userId } }), 1);
    assert.equal((await fetch(origin + '/api/users/me', { headers: { Authorization: 'Bearer ' + subject } })).status, 200);
  } finally {
    globalThis.fetch = original;
    await app.close();
  }
});
