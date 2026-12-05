import { readFileSync } from 'node:fs'
import type { FactLedger, StudioScript, TeachingPlan } from '../pipeline/shared'
import type { HookChoice } from '../pipeline/hook'

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))

export const fixturePlan = (): TeachingPlan => read('plan')
export const fixtureLedger = (): FactLedger => read('facts')
export const fixtureScript = (): StudioScript => read('script')
export const fixtureHook = (): HookChoice => read('hook')
