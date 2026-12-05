'use server'

import { activateReelVersion, switchToClassic } from '@/server/admin/reel-version'
import { runAdminAction } from '@/server/admin/run'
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
