import { memo } from 'react'
import { StyleSheet } from 'react-native'
import Svg, { Defs, Ellipse, LinearGradient, RadialGradient, Rect, Stop } from 'react-native-svg'
import type { Theme } from '../theme'

const percent = (value: number) => `${value * 100}%`

export const Background = memo(function Background({ theme }: { theme: Theme }) {
  return (
    <Svg
      style={StyleSheet.absoluteFill}
      width="100%"
      height="100%"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Defs>
        <LinearGradient id="base" x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor={theme.base[0]} />
          <Stop offset="1" stopColor={theme.base[1]} />
        </LinearGradient>
        {theme.halos.map((halo, index) => (
          <RadialGradient key={index} id={`halo${index}`} cx="50%" cy="50%" r="50%">
            <Stop offset="0" stopColor={halo.color} stopOpacity={halo.opacity} />
            <Stop offset={halo.end} stopColor={halo.color} stopOpacity={0} />
          </RadialGradient>
        ))}
      </Defs>
      <Rect width="100%" height="100%" fill="url(#base)" />
      {theme.halos.map((halo, index) => (
        <Ellipse
          key={index}
          cx={percent(halo.cx)}
          cy={percent(halo.cy)}
          rx={percent(halo.rx)}
          ry={percent(halo.ry)}
          fill={`url(#halo${index})`}
        />
      ))}
    </Svg>
  )
})
