import { useColorScheme } from 'react-native'

/** Valores del boceto aprobado. Los halos del fondo: centro y radios en fracción de la pantalla. */
const dark = {
  base: ['#0B0A24', '#080818'],
  halos: [
    { cx: 0.88, cy: 0.02, rx: 0.9, ry: 0.42, color: '#22D3EE', opacity: 0.42, end: 0.7 },
    { cx: 0.04, cy: 0.16, rx: 0.95, ry: 0.46, color: '#7C3AED', opacity: 0.62, end: 0.72 },
    { cx: 0.7, cy: 1.04, rx: 1.1, ry: 0.36, color: '#4F46E5', opacity: 0.6, end: 0.72 },
  ],
  card: 'rgba(17, 17, 46, 0.66)',
  line: 'rgba(190, 185, 255, 0.20)',
  ink: '#F5F4FF',
  muted: '#BDBBDD',
  accent: '#67E8F9',
  wait: '#FFC46B',
  tile: 'rgba(190, 185, 255, 0.12)',
  bar: '#17163A',
}

const light: typeof dark = {
  base: ['#F6F4FF', '#EEF1FF'],
  halos: [
    { cx: 0.88, cy: 0.02, rx: 0.9, ry: 0.42, color: '#22D3EE', opacity: 0.45, end: 0.7 },
    { cx: 0.04, cy: 0.16, rx: 0.95, ry: 0.46, color: '#8B5CF6', opacity: 0.4, end: 0.72 },
    { cx: 0.7, cy: 1.04, rx: 1.1, ry: 0.36, color: '#6366F1', opacity: 0.42, end: 0.72 },
  ],
  card: 'rgba(255, 255, 255, 0.80)',
  line: 'rgba(76, 60, 170, 0.18)',
  ink: '#1B1741',
  muted: '#4B4870',
  accent: '#0B5F78',
  wait: '#8A4B00',
  tile: 'rgba(76, 60, 170, 0.10)',
  bar: '#FFFFFF',
}

export type Theme = typeof dark

export const gradient = {
  colors: ['#7C3AED', '#4F46E5', '#0E7490'],
  start: { x: 0, y: 0 },
  end: { x: 1, y: 0.6 },
} as const

export const linkGradient = ['#8B5CF6', '#22D3EE'] as const
export const glow = '0px 6px 24px rgba(109, 72, 240, 0.50)'
export const onGradient = '#FFFFFF'
export const fieldBorder = '#8582B8'

export const font = {
  text: 'DMSans_400Regular',
  medium: 'DMSans_500Medium',
  bold: 'DMSans_700Bold',
  title: 'SpaceGrotesk_700Bold',
} as const

export const useTheme = (): Theme => (useColorScheme() === 'light' ? light : dark)
