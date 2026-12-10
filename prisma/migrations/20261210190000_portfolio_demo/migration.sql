ALTER TABLE "CheckoutOrder" ADD COLUMN "provider" TEXT NOT NULL DEFAULT 'mercadopago';

CREATE TABLE "DemoGeminiUsage" (
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL,
    CONSTRAINT "DemoGeminiUsage_pkey" PRIMARY KEY ("day")
);
