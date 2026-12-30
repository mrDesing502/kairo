import { LinearGradient } from 'expo-linear-gradient'
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, type StyleProp, type ViewStyle } from 'react-native'
import { glow, gradient } from '../theme'

type Props = {
  label: string
  onPress: () => void
  disabled?: boolean
  style: StyleProp<ViewStyle>
  children: ReactNode
}

export function GradientButton({ label, onPress, disabled = false, style, children }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.button, style, (pressed || disabled) && styles.pressed]}
    >
      <LinearGradient {...gradient} style={[StyleSheet.absoluteFill, styles.fill]} />
      {children}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: { alignItems: 'center', justifyContent: 'center', boxShadow: glow },
  // El degradado se redondea como el botón, que no recorta para no perder el brillo.
  fill: { borderRadius: 34 },
  pressed: { opacity: 0.75, transform: [{ scale: 0.97 }] },
})
