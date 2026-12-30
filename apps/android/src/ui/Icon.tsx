import Svg, { Path, Rect } from 'react-native-svg'

const paths = {
  telefono: ['M11 18.5h2'],
  nube: ['M7 18.5a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 18 10.6a4 4 0 0 1-.6 7.9z'],
  mac: ['M9 20.5h6M12 16v4.5'],
  subir: ['M12 19V5M5.5 11.5L12 5l6.5 6.5'],
  cerrar: ['M6 6l12 12M18 6L6 18'],
  fecha: ['M3.5 10h17M8 2.8V6.5M16 2.8V6.5'],
}

const frames: Partial<Record<keyof typeof paths, { x: number; y: number; width: number; height: number; rx: number }>> = {
  telefono: { x: 7, y: 2.5, width: 10, height: 19, rx: 2.5 },
  mac: { x: 3, y: 4, width: 18, height: 12, rx: 2 },
  fecha: { x: 3.5, y: 5, width: 17, height: 15.5, rx: 2.5 },
}

export type IconName = keyof typeof paths

export function Icon({ name, color, size = 20 }: { name: IconName; color: string; size?: number }) {
  const frame = frames[name]
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {frame && <Rect {...frame} />}
      {paths[name].map((d) => (
        <Path key={d} d={d} />
      ))}
    </Svg>
  )
}
