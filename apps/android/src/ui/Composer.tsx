import { useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { AddResult } from '../add-task'
import { detailLabel, dueLabel } from '../format'
import { interpret } from '../interpret'
import { font, onGradient, type Theme } from '../theme'
import { GradientButton } from './GradientButton'
import { Icon } from './Icon'

type Props = {
  theme: Theme
  add: (text: string, literal: boolean) => Promise<AddResult>
  onSaved: () => Promise<void>
}

/** El campo fijo de abajo. El texto solo se borra cuando ya quedó guardado. */
export function Composer({ theme, add, onSaved }: Props) {
  const [text, setText] = useState('')
  const [literal, setLiteral] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Lo último escrito, sin esperar a que se vuelva a pintar: un segundo toque no repite la tarea.
  const latest = useRef('')

  const now = new Date()
  const reading = literal ? null : interpret(text, now)
  const draft = reading?.ok ? reading.draft : null
  const due = draft?.dueOn ? dueLabel(draft.dueOn, draft.dueTime ?? null, now, draft.remindBefore, draft.repeat) : null
  const detail = detailLabel(due, draft?.estimateMinutes)
  // Quitar lo reconocido devuelve el texto entero como título: se pierden la fecha y la duración.
  const removes = !draft?.estimateMinutes ? 'Quitar fecha' : due === null ? 'Quitar duración' : 'Quitar fecha y duración'

  function change(next: string) {
    latest.current = next
    setText(next)
    setError(null)
    if (next.trim() === '') setLiteral(false)
  }

  async function submit() {
    const sent = latest.current
    const result = await add(sent, literal)
    if (result.status === 'error') return setError(result.message)
    if (result.status !== 'guardada') return
    // Lo que se haya seguido escribiendo mientras se guardaba se queda.
    if (latest.current === sent) change('')
    await onSaved()
  }

  return (
    <View style={styles.composer}>
      {error !== null && (
        <Text
          accessibilityLiveRegion="assertive"
          style={[styles.error, { color: theme.wait, backgroundColor: theme.bar, borderColor: theme.line }]}
        >
          {error}
        </Text>
      )}
      {detail !== '' && (
        <View style={[styles.chip, { backgroundColor: theme.bar, borderColor: theme.line }]}>
          <Icon name="fecha" color={theme.accent} />
          <Text accessibilityLiveRegion="polite" style={[styles.chipText, { color: theme.ink }]}>
            {detail}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={removes}
            onPress={() => setLiteral(true)}
            style={({ pressed }) => [styles.remove, pressed && styles.pressed]}
          >
            <Icon name="cerrar" size={18} color={theme.muted} />
          </Pressable>
        </View>
      )}
      <View style={[styles.bar, { backgroundColor: theme.bar, borderColor: theme.line }]}>
        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.accent }]}>Nueva tarea</Text>
          <TextInput
            accessibilityLabel="Nueva tarea"
            placeholder="¿Qué hay que hacer?"
            placeholderTextColor={theme.muted}
            style={[styles.input, { color: theme.ink }]}
            value={text}
            onChangeText={change}
            returnKeyType="done"
            submitBehavior="submit"
            onSubmitEditing={() => void submit()}
          />
        </View>
        <GradientButton label="Anotar" onPress={() => void submit()} style={styles.send}>
          <Icon name="subir" size={24} color={onGradient} />
        </GradientButton>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  composer: { gap: 10 },
  error: {
    fontFamily: font.medium,
    fontSize: 15,
    lineHeight: 22,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 16,
    borderWidth: 1,
  },
  chip: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 14,
    borderRadius: 24,
    borderWidth: 1,
  },
  chipText: { flexShrink: 1, fontFamily: font.medium, fontSize: 15 },
  remove: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.5 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 8,
    paddingLeft: 20,
    borderRadius: 34,
    borderWidth: 1,
    boxShadow: '0px 10px 30px rgba(20, 10, 70, 0.30)',
  },
  field: { flex: 1 },
  label: { fontFamily: font.medium, fontSize: 13 },
  input: { minHeight: 30, padding: 0, fontFamily: font.text, fontSize: 17 },
  send: { width: 52, height: 52, borderRadius: 26 },
})
