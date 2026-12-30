import { useEffect, useRef, useState, type ComponentRef } from 'react'
import { BackHandler, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { fieldBorder, font, onGradient, useTheme } from '../theme'
import { Background } from './Background'
import { GradientButton } from './GradientButton'

type Props = {
  signIn: (email: string, password: string) => Promise<string | null>
  initialMessage: string | null
  onEntered: () => void
  /** Cuando se llega desde el inicio con la sesión vencida, se puede volver a anotar. */
  onCancel: (() => void) | null
}

export function Login({ signIn, initialMessage, onEntered, onCancel }: Props) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState(initialMessage)
  const [busy, setBusy] = useState(false)
  const passwordField = useRef<ComponentRef<typeof TextInput>>(null)
  const sending = useRef(false)

  useEffect(() => {
    if (!onCancel) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onCancel()
      return true
    })
    return () => subscription.remove()
  }, [onCancel])

  async function submit() {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setMessage(null)
    const failure = await signIn(email, password).catch(() => 'No pude entrar. Inténtalo de nuevo.')
    sending.current = false
    setBusy(false)
    if (failure === null) onEntered()
    else setMessage(failure)
  }

  const input = [styles.input, { color: theme.ink, backgroundColor: theme.bar }]

  return (
    <View style={styles.screen}>
      <Background theme={theme} />
      <KeyboardAvoidingView behavior="padding" style={styles.screen}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.content, { paddingTop: insets.top + 88, paddingBottom: insets.bottom + 24 }]}
        >
          <View style={styles.intro}>
            <Text accessibilityRole="header" style={[styles.brand, { color: theme.ink }]}>
              Kairo
            </Text>
            <Text style={[styles.lead, { color: theme.muted }]}>Entra con la misma cuenta de tus computadoras.</Text>
          </View>
          <View style={[styles.form, { backgroundColor: theme.card, borderColor: theme.line }]}>
            <View style={styles.field}>
              <Text style={[styles.label, { color: theme.ink }]}>Correo</Text>
              <TextInput
                accessibilityLabel="Correo"
                style={input}
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoComplete="email"
                autoCorrect={false}
                keyboardType="email-address"
                returnKeyType="next"
                submitBehavior="submit"
                onSubmitEditing={() => passwordField.current?.focus()}
              />
            </View>
            <View style={styles.field}>
              <Text style={[styles.label, { color: theme.ink }]}>Contraseña</Text>
              <TextInput
                ref={passwordField}
                accessibilityLabel="Contraseña"
                style={input}
                value={password}
                onChangeText={setPassword}
                autoCapitalize="none"
                autoComplete="current-password"
                secureTextEntry
                returnKeyType="go"
                onSubmitEditing={() => void submit()}
              />
            </View>
            {message !== null && (
              <Text accessibilityLiveRegion="polite" style={[styles.message, { color: theme.wait }]}>
                {message}
              </Text>
            )}
            <GradientButton label="Entrar" onPress={() => void submit()} disabled={busy} style={styles.button}>
              <Text style={styles.buttonText}>{busy ? 'Entrando…' : 'Entrar'}</Text>
            </GradientButton>
          </View>
          {onCancel && (
            <Pressable
              accessibilityRole="button"
              onPress={onCancel}
              style={({ pressed }) => [styles.back, pressed && styles.pressed]}
            >
              <Text style={[styles.label, { color: theme.accent }]}>Volver a mis tareas</Text>
            </Pressable>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { flexGrow: 1, paddingHorizontal: 20, gap: 32 },
  intro: { gap: 10 },
  brand: { fontFamily: font.title, fontSize: 56, letterSpacing: -2 },
  lead: { fontFamily: font.text, fontSize: 17, lineHeight: 25 },
  form: { gap: 20, paddingHorizontal: 20, paddingVertical: 22, borderRadius: 28, borderWidth: 1 },
  field: { gap: 8 },
  label: { fontFamily: font.medium, fontSize: 15 },
  input: {
    minHeight: 54,
    paddingHorizontal: 16,
    borderWidth: 1,
    borderColor: fieldBorder,
    borderRadius: 16,
    fontFamily: font.text,
    fontSize: 17,
  },
  message: { fontFamily: font.medium, fontSize: 15, lineHeight: 22 },
  button: { minHeight: 56, borderRadius: 28, paddingVertical: 12 },
  buttonText: { color: onGradient, fontFamily: font.bold, fontSize: 17 },
  back: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.6 },
})
