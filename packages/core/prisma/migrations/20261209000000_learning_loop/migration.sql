-- Learning loop: a fixed-age view snapshot per post, weekly reports and prompt suggestions.
-- RLS is on for both new tables with no anon/authenticated policy: only the service role reads them.
ALTER TABLE "instagram_post" ADD COLUMN "views_3d" INTEGER,
ADD COLUMN "views_3d_at" TIMESTAMPTZ(6);

CREATE TABLE "learning_report" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "window_start" TIMESTAMPTZ(6) NOT NULL,
    "window_end" TIMESTAMPTZ(6) NOT NULL,
    "method" VARCHAR(16) NOT NULL,
    "reel_count" INTEGER NOT NULL,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(20) NOT NULL,
    "patterns" JSONB NOT NULL DEFAULT '[]',
    "reels" JSONB NOT NULL DEFAULT '[]',
    "before_after" JSONB,
    "dropped" JSONB NOT NULL DEFAULT '[]',
    "cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "error" TEXT,
    CONSTRAINT "learning_report_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "learning_report_status_check" CHECK ("status" IN ('ok', 'not_enough_data', 'failed'))
);

CREATE INDEX "learning_report_created_idx" ON "learning_report"("created_at" DESC);

CREATE TABLE "prompt_suggestion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "report_id" UUID NOT NULL,
    "prompt_name" VARCHAR(80) NOT NULL,
    "base_version" INTEGER NOT NULL,
    "base_sha256" CHAR(64) NOT NULL,
    "content" TEXT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "why" TEXT NOT NULL,
    "pattern_refs" JSONB NOT NULL DEFAULT '[]',
    "status" VARCHAR(12) NOT NULL DEFAULT 'pending',
    "decided_at" TIMESTAMPTZ(6),
    "decided_by" VARCHAR(255),
    "applied_version" INTEGER,
    "rolled_back_version" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "prompt_suggestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "prompt_suggestion_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected', 'stale')),
    CONSTRAINT "prompt_suggestion_report_id_fkey" FOREIGN KEY ("report_id") REFERENCES "learning_report"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "prompt_suggestion_status_created_idx" ON "prompt_suggestion"("status", "created_at");

ALTER TABLE "learning_report" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "prompt_suggestion" ENABLE ROW LEVEL SECURITY;
