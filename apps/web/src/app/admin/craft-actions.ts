'use server'

import { idSchema } from '@/lib/admin/retry'
import {
  activateProfile,
  renderWithVersion,
  rollbackProfile,
  setModelEnabled,
} from '@/server/admin/craft'
import { renderQueueFromEnv } from '@/server/admin/render-queue'
import { runAdminAction } from '@/server/admin/run'
import { getDb } from '@/server/db'

export async function activateProfileAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'activate-craft-profile', async ({ log }) =>
    activateProfile(
      getDb(),
      { name: formData.get('name'), version: Number(formData.get('version')) },
      log,
    ),
  )
}

export async function rollbackProfileAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'rollback-craft-profile', async ({ log }) =>
    rollbackProfile(getDb(), { name: formData.get('name') }, log),
  )
}

export async function setModelEnabledAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'set-craft-model-enabled', async ({ log }) =>
    setModelEnabled(
      getDb(),
      { id: formData.get('id'), enabled: formData.get('enabled') === 'true' },
      log,
    ),
  )
}

export async function renderWithVersionAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'render-with-version', async ({ log }) => {
    const parsed = idSchema.safeParse({ id: formData.get('itemId') })
    if (!parsed.success) return { ok: false, message: 'Invalid item id' }
    return renderWithVersion(
      getDb(),
      renderQueueFromEnv(),
      { itemId: parsed.data.id, pipeline: formData.get('pipeline') },
      log,
    )
  })
}
