'use server'

import {
  decideLearningSuggestion,
  requestLearningRun,
  rollbackLearningSuggestion,
} from '@/server/admin/learning'
import { runAdminAction } from '@/server/admin/run'
import { getDb } from '@/server/db'

export async function requestLearningRunAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'learning-run-now', async ({ log }) =>
    requestLearningRun(getDb(), log),
  )
}

export async function approveSuggestionAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'learning-approve', async ({ adminId, log }) =>
    decideLearningSuggestion(
      getDb(),
      { id: formData.get('id'), decision: 'approve', by: adminId },
      log,
    ),
  )
}

export async function rejectSuggestionAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'learning-reject', async ({ adminId, log }) =>
    decideLearningSuggestion(getDb(), { id: formData.get('id'), decision: 'reject', by: adminId }, log),
  )
}

export async function rollbackSuggestionAction(formData: FormData): Promise<void> {
  await runAdminAction(formData, 'learning-rollback', async ({ adminId, log }) =>
    rollbackLearningSuggestion(getDb(), { id: formData.get('id'), by: adminId }, log),
  )
}
