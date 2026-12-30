import { LinearGradient } from 'expo-linear-gradient'
import { memo } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { font, glow, gradient, linkGradient, onGradient, type Theme } from '../theme'
import type { Place, Views } from '../views'
import { Icon } from './Icon'

const NODES: { place: Place; label: string }[] = [
  { place: 'telefono', label: 'Teléfono' },
  { place: 'nube', label: 'Nube' },
  { place: 'mac', label: 'Mac' },
]

type Props = { theme: Theme; counts: Views['counts']; offline: boolean }

/** El recorrido Teléfono → Nube → Mac. Sin conexión se apagan la nube y la Mac. */
export const Flow = memo(function Flow({ theme, counts, offline }: Props) {
  return (
    <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.line }]}>
      {NODES.map(({ place, label }, index) => {
        const on = !offline || place === 'telefono'
        return (
          <View key={place} style={[styles.group, index > 0 && styles.linked]}>
            {index > 0 &&
              (offline ? (
                <View style={[styles.link, { backgroundColor: theme.line }]} />
              ) : (
                <LinearGradient colors={linkGradient} start={gradient.start} end={{ x: 1, y: 0 }} style={styles.link} />
              ))}
            <View
              accessible
              accessibilityLabel={`${label}: ${counts[place]} ${counts[place] === 1 ? 'tarea' : 'tareas'}`}
              style={styles.node}
            >
              <View
                style={[
                  styles.tile,
                  on ? styles.on : { backgroundColor: theme.tile, borderWidth: 1, borderColor: theme.line },
                ]}
              >
                {on && <LinearGradient {...gradient} style={[StyleSheet.absoluteFill, styles.fill]} />}
                <Icon name={place} size={26} color={on ? onGradient : theme.muted} />
              </View>
              <View style={styles.caption}>
                <Text style={[styles.count, { color: theme.ink }]}>{counts[place]}</Text>
                <Text style={[styles.label, { color: theme.muted }]}>{label}</Text>
              </View>
            </View>
          </View>
        )
      })}
    </View>
  )
})

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingTop: 18,
    paddingBottom: 16,
    borderRadius: 24,
    borderWidth: 1,
  },
  group: { flexShrink: 1, flexDirection: 'row' },
  linked: { flexGrow: 1 },
  link: { flex: 1, height: 2, marginTop: 27, borderRadius: 1 },
  node: { minWidth: 84, flexShrink: 1, alignItems: 'center', gap: 8 },
  tile: { width: 56, height: 56, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  on: { boxShadow: glow },
  fill: { borderRadius: 18 },
  caption: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'center', columnGap: 5 },
  count: { fontFamily: font.title, fontSize: 20 },
  label: { fontFamily: font.text, fontSize: 14 },
})
