'use server'

import {
  activateReelVersion,
  createReelVersion,
  resumePipeline,
  switchToClassic,
} from '@/server/admin/reel-version'
import { runAdminAction, runAdminFormAction, type AdminFormState } from '@/server/admin/run'
import { getDb } from '@/server/db'

export async function activateReelVersionAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'activate-reel-version', async ({ log }) =>
    activateReelVersion(
      getDb(),
      { name: formData.get('name'), version: Number(formData.get('version')) },
      log,
    ),
  )
}

export async function switchToClassicAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'switch-to-classic', async ({ log }) =>
    switchToClassic(getDb(), { confirmed: formData.get('confirm') === 'yes' }, log),
  )
}

const BUILDER_FIELDS = [
  'base',
  'script',
  'writer',
  'helpers',
  'voice',
  'perReelUsd',
  'then',
] as const

export async function createReelVersionAction(
  _prev: AdminFormState,
  formData: FormData,
): Promise<AdminFormState> {
  const raw = Object.fromEntries(BUILDER_FIELDS.map((key) => [key, formData.get(key)]))
  return runAdminFormAction(formData, 'create-reel-version', async ({ log }) =>
    createReelVersion(getDb(), raw, log),
  )
}

export async function resumePipelineAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'resume-pipeline', async ({ log }) => resumePipeline(getDb(), log))
}
