import { describe, expect, it, vi } from 'vitest'
import { renderQueueFrom } from './render-queue'

const message = { itemId: 'i1', pipeline: 'studio-craft', priority: true } as const

describe('renderQueueFrom', () => {
  it('is null without the queue binding', () => {
    expect(renderQueueFrom(undefined)).toBeNull()
  })

  it('sends one json message through the binding', async () => {
    const binding = { send: vi.fn(async () => undefined) }
    await renderQueueFrom(binding)!(message)
    expect(binding.send).toHaveBeenCalledTimes(1)
    expect(binding.send).toHaveBeenCalledWith(message, { contentType: 'json' })
  })

  it('lets a refusal from the queue reach the caller', async () => {
    const binding = {
      send: vi.fn(async () => {
        throw new Error('queue down')
      }),
    }
    await expect(renderQueueFrom(binding)!(message)).rejects.toThrow('queue down')
  })
})
