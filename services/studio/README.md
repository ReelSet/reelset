# @reelset/studio

Standalone package for the `studio-craft` reel pipeline. It is not a root workspace: it has its own
lockfile and is installed alone on the `reelset-studio` box.

## Layout

- `contract/`: zod schemas for the job payload, craft profile and model card
- `pipeline/`: script pipeline (research, plan, facts, hook, script, critic)
- `craft/kit`, `craft/engine`, `craft/render`: Remotion kit, engine stages, sandboxed render server
- `api/`: box HTTP service
- `test/leak.test.ts`: fails on prompt text anywhere in this tree

## Rules

- No prompt text in this package. Prompts arrive in the job payload, resolved by name, version and
  sha256, and live in the database. Never log or return them.
- Secrets come from the box env file only.

## Commands

    npm install
    npm test
    npm run typecheck
    npm run start:api
    npm run start:render
