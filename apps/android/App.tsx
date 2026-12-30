import { DMSans_400Regular } from '@expo-google-fonts/dm-sans/400Regular'
import { DMSans_500Medium } from '@expo-google-fonts/dm-sans/500Medium'
import { DMSans_700Bold } from '@expo-google-fonts/dm-sans/700Bold'
import { SpaceGrotesk_700Bold } from '@expo-google-fonts/space-grotesk/700Bold'
import { useFonts } from 'expo-font'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { useCallback, useEffect, useState } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { readConfig } from './src/config'
import { startServices, type Services } from './src/services'
import { Home } from './src/ui/Home'
import { Login } from './src/ui/Login'
import { Notice } from './src/ui/Notice'

void SplashScreen.preventAutoHideAsync()

// Cada variable se nombra entera: Expo las sustituye al compilar.
const config = readConfig({
  url: process.env.EXPO_PUBLIC_SUPABASE_URL,
  key: process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
})

// Una sola vez por proceso: si Android recrea la pantalla, dos almacenes se cruzarían sobre la misma base.
let starting: ReturnType<typeof startServices> | undefined

type Phase =
  | { name: 'cargando' }
  | { name: 'fallo'; message: string }
  | { name: 'entrar'; services: Services; message: string | null; canReturn: boolean }
  | { name: 'inicio'; services: Services }

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    DMSans_400Regular,
    DMSans_500Medium,
    DMSans_700Bold,
    SpaceGrotesk_700Bold,
  })
  const [phase, setPhase] = useState<Phase>(
    config.ok ? { name: 'cargando' } : { name: 'fallo', message: config.message },
  )

  useEffect(() => {
    if (!config.ok) return
    starting ??= startServices(config)
    starting.then(
      ({ services, signedIn, message }) =>
        setPhase(
          signedIn ? { name: 'inicio', services } : { name: 'entrar', services, message, canReturn: false },
        ),
      (error: unknown) =>
        setPhase({
          name: 'fallo',
          message: error instanceof Error ? error.message : 'No pude abrir los datos del teléfono.',
        }),
    )
  }, [])

  // Si una fuente falla se sigue con la del sistema.
  const ready = (fontsLoaded || fontError !== null) && phase.name !== 'cargando'
  useEffect(() => {
    if (ready) SplashScreen.hide()
  }, [ready])

  const services = phase.name === 'entrar' || phase.name === 'inicio' ? phase.services : null
  const enter = useCallback(() => services && setPhase({ name: 'inicio', services }), [services])
  const leave = useCallback(
    (canReturn: boolean) => services && setPhase({ name: 'entrar', services, message: null, canReturn }),
    [services],
  )

  if (!ready) return null
  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      {phase.name === 'fallo' && <Notice message={phase.message} />}
      {phase.name === 'entrar' && (
        <Login
          signIn={phase.services.signIn}
          initialMessage={phase.message}
          onEntered={enter}
          onCancel={phase.canReturn ? enter : null}
        />
      )}
      {phase.name === 'inicio' && <Home services={phase.services} onLeave={leave} />}
    </SafeAreaProvider>
  )
}
