-- Name, language and parameters of a sent template, so a failed message can be resent.
ALTER TABLE "Message" ADD COLUMN "templatePayload" JSONB;
