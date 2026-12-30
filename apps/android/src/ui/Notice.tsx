import { StyleSheet, Text, View } from 'react-native'
import { font, useTheme } from '../theme'
import { Background } from './Background'

/** Lo que impide usar la app: falta configuración o no se pueden abrir los datos. */
export function Notice({ message }: { message: string }) {
  const theme = useTheme()
  return (
    <View style={styles.screen}>
      <Background theme={theme} />
      <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>
        Kairo
      </Text>
      <Text accessibilityLiveRegion="polite" selectable style={[styles.message, { color: theme.ink }]}>
        {message}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', paddingHorizontal: 24, gap: 16 },
  title: { fontFamily: font.title, fontSize: 40 },
  message: { fontFamily: font.text, fontSize: 17, lineHeight: 26 },
})
