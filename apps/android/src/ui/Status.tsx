import type { SyncState } from '@kairo/core'
import { useRef, useState } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { font, onGradient, type Theme } from '../theme'
import { GradientButton } from './GradientButton'

type Current = SyncState | null

const LABEL: Record<SyncState, string> = {
  al_dia: 'Conectado',
  sincronizando: 'Conectando',
  sin_conexion: 'Sin internet',
  sin_sesion: 'Sesión vencida',
  pausado: 'Proyecto pausado',
  reloj: 'Hora adelantada',
  lleno: 'Nube llena',
  error: 'Error al enviar',
}

/** Lo que se explica junto al recorrido cuando algo no va. */
export const HELP: Partial<Record<SyncState, string>> = {
  sin_conexion: 'Sigue anotando. Se enviará al volver la conexión.',
  sin_sesion: 'Tu sesión venció. Sigue anotando y toca el estado para entrar de nuevo.',
  pausado: 'El proyecto de Supabase está pausado. Sigue anotando; se enviará al reactivarlo.',
  reloj: 'La hora de este equipo está adelantada: corrígela para sincronizar.',
  lleno: 'La nube está llena: lo nuevo se queda en este teléfono. Se sigue descargando.',
  error: 'No pude sincronizar. Sigue anotando; lo intento otra vez en un momento.',
}

type Props = {
  theme: Theme
  state: Current
  signOut: () => Promise<void>
  onLeave: (canReturn: boolean) => void
}

/** La pastilla de estado. Al tocarla se puede cerrar sesión o volver a entrar. */
export function Status({ theme, state, signOut, onLeave }: Props) {
  const insets = useSafeAreaInsets()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [closing, setClosing] = useState(false)
  const busy = useRef(false)
  const label = LABEL[state ?? 'sincronizando']
  const color = state === 'al_dia' || state === null ? theme.accent : theme.wait
  const expired = state === 'sin_sesion'

  async function leave() {
    if (busy.current) return
    busy.current = true
    // Sin red, cerrar la sesión puede tardar unos segundos.
    setClosing(true)
    setError(null)
    try {
      await signOut()
    } catch {
      busy.current = false
      setClosing(false)
      return setError('No pude cerrar la sesión. Inténtalo de nuevo.')
    }
    setOpen(false)
    onLeave(false)
  }

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Estado: ${label}. Opciones de la sesión`}
        accessibilityLiveRegion="polite"
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.target, pressed && styles.pressed]}
      >
        <View style={[styles.pill, { backgroundColor: theme.card, borderColor: theme.line }]}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <Text style={[styles.pillText, { color }]}>{label}</Text>
        </View>
      </Pressable>
      <Modal
        visible={open}
        transparent
        animationType="fade"
        statusBarTranslucent
        navigationBarTranslucent
        onRequestClose={() => setOpen(false)}
      >
        <View style={styles.backdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cerrar opciones"
            style={StyleSheet.absoluteFill}
            onPress={() => setOpen(false)}
          />
          <ScrollView
            style={[styles.sheet, { backgroundColor: theme.bar, borderColor: theme.line }]}
            contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 20 }]}
          >
            <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>
              {label}
            </Text>
            <Text style={[styles.note, { color: theme.muted }]}>
              Al cerrar sesión, tus tareas sin enviar se quedan en este teléfono y se envían al volver a entrar.
            </Text>
            {error !== null && <Text style={[styles.note, { color: theme.wait }]}>{error}</Text>}
            {expired && !closing && (
              <GradientButton
                label="Entrar de nuevo"
                onPress={() => {
                  setOpen(false)
                  onLeave(true)
                }}
                style={styles.primary}
              >
                <Text style={[styles.action, { color: onGradient }]}>Entrar de nuevo</Text>
              </GradientButton>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: closing }}
              disabled={closing}
              onPress={() => void leave()}
              style={({ pressed }) => [styles.secondary, { borderColor: theme.line }, pressed && styles.pressed]}
            >
              <Text style={[styles.action, { color: theme.ink }]}>{closing ? 'Cerrando…' : 'Cerrar sesión'}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setOpen(false)}
              style={({ pressed }) => [styles.secondary, styles.plain, pressed && styles.pressed]}
            >
              <Text style={[styles.action, { color: theme.accent }]}>Cancelar</Text>
            </Pressable>
          </ScrollView>
        </View>
      </Modal>
    </>
  )
}

const styles = StyleSheet.create({
  target: { minHeight: 48, justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontFamily: font.medium, fontSize: 13 },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(4, 4, 16, 0.6)' },
  sheet: { flexGrow: 0, maxHeight: '80%', borderTopLeftRadius: 28, borderTopRightRadius: 28, borderWidth: 1 },
  content: { gap: 14, padding: 20 },
  title: { fontFamily: font.title, fontSize: 20 },
  note: { fontFamily: font.text, fontSize: 15, lineHeight: 22 },
  primary: { minHeight: 56, borderRadius: 28, paddingVertical: 12 },
  secondary: { minHeight: 56, borderRadius: 28, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  plain: { borderWidth: 0 },
  action: { fontFamily: font.bold, fontSize: 17 },
})
