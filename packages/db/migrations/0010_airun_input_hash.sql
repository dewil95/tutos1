-- A stored AI answer is reused when the same input comes back: look-ups are by input hash.

-- CreateIndex
CREATE INDEX "AiRun_inputHash_createdAt_idx" ON "AiRun"("inputHash", "createdAt");
