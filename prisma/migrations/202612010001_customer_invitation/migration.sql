ALTER TABLE "CustomerRegistration" ADD COLUMN "inviteSubject" TEXT;
CREATE UNIQUE INDEX "CustomerRegistration_inviteSubject_key" ON "CustomerRegistration"("inviteSubject");
