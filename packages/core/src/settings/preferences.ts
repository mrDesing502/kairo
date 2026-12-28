import { z } from 'zod'
import { patchRecord, type Writer } from '../focus/patch.js'
import type { AnyRec } from '../record/record.js'
import { hasUnstorableText } from '../record/text.js'

export const PREFERENCES_ID = 'settings:preferencias'
export const MAX_SUMMARY = 2000

const summarySchema = z.string().max(MAX_SUMMARY).refine((text) => !hasUnstorableText(text))
const approvedAtSchema = z.iso.datetime({ precision: 3 }).nullable()

/** Lo único del vault que sube a la nube, y solo después de que la persona lo apruebe. */
export type Preferences = { summary: string; approvedAt: string | null }

const storedSchema = z.object({ summary: summarySchema.catch(''), approvedAt: approvedAtSchema.catch(null) })

export function readPreferences(record: AnyRec | undefined): Preferences {
  return storedSchema.parse(record?.fields ?? {})
}

/** El registro a guardar, o `null` si nada cambia. */
export function editPreferences(record: AnyRec | undefined, patch: Partial<Preferences>, writer: Writer): AnyRec | null {
  const valid = z.object({ summary: summarySchema, approvedAt: approvedAtSchema }).partial().parse(patch)
  return patchRecord(record, 'settings', PREFERENCES_ID, readPreferences(record), valid, writer)
}
