-- Craft reel: model cards, append-only prompt versions and versioned profiles, plus which pipeline made a render.
-- RLS is on for all three tables with no anon/authenticated policy: only the service role reads them.
CREATE TABLE "llm_model" (
    "id" VARCHAR(64) NOT NULL,
    "provider" VARCHAR(32) NOT NULL,
    "api_model" VARCHAR(80) NOT NULL,
    "base_url" TEXT,
    "key_env" VARCHAR(64) NOT NULL,
    "price" JSONB NOT NULL,
    "vision" BOOLEAN NOT NULL DEFAULT false,
    "max_output" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "llm_model_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "llm_model_provider_check" CHECK ("provider" IN ('anthropic')),
    CONSTRAINT "llm_model_key_env_check" CHECK ("key_env" ~ '^[A-Z][A-Z0-9_]*$'),
    CONSTRAINT "llm_model_max_output_check" CHECK ("max_output" > 0)
);

CREATE TABLE "studio_prompt" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(80) NOT NULL,
    "version" INTEGER NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "content" TEXT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "studio_prompt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "studio_prompt_version_check" CHECK ("version" >= 1),
    CONSTRAINT "studio_prompt_kind_check" CHECK ("kind" IN ('system', 'guide', 'example', 'task')),
    CONSTRAINT "studio_prompt_content_check" CHECK (char_length("content") >= 1)
);

CREATE UNIQUE INDEX "studio_prompt_name_version_key" ON "studio_prompt"("name", "version");

CREATE TABLE "craft_profile" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(64) NOT NULL,
    "version" INTEGER NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'draft',
    "config" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activated_at" TIMESTAMPTZ(6),
    CONSTRAINT "craft_profile_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "craft_profile_version_check" CHECK ("version" >= 1),
    CONSTRAINT "craft_profile_status_check" CHECK ("status" IN ('draft', 'active', 'archived'))
);

CREATE UNIQUE INDEX "craft_profile_name_version_key" ON "craft_profile"("name", "version");
CREATE UNIQUE INDEX "craft_profile_one_active_key" ON "craft_profile"("name") WHERE "status" = 'active';

ALTER TABLE "llm_model" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "studio_prompt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "craft_profile" ENABLE ROW LEVEL SECURITY;

-- Null pipeline means classic. pipeline_meta holds profile, prompt-set hash, timings, cost and credits; never prompt text.
ALTER TABLE "render" ADD COLUMN "pipeline" VARCHAR(32);
ALTER TABLE "render" ADD COLUMN "pipeline_meta" JSONB;
