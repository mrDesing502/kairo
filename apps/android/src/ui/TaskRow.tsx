import { memo } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { font, type Theme } from '../theme'
import type { Place, TaskView } from '../views'
import { Icon } from './Icon'

const PLACE: Record<Place, string> = { telefono: 'En el teléfono', nube: 'En la nube', mac: 'En la Mac' }

type Props = {
  theme: Theme
  title: string
  due: string
  place: TaskView['place']
  rejected: boolean
  first: boolean
  last: boolean
}

/** Las filas forman juntas una sola tarjeta. */
export const TaskRow = memo(function TaskRow({ theme, title, due, place, rejected, first, last }: Props) {
  const color = { telefono: theme.wait, nube: theme.muted, mac: theme.accent }[place]
  const where = rejected ? `${PLACE[place]} (no se pudo enviar)` : PLACE[place]
  return (
    <View
      accessible
      accessibilityLabel={`${title}. ${where}. ${due}`}
      style={[
        styles.row,
        { backgroundColor: theme.card, borderColor: theme.line },
        first && styles.first,
        last && styles.last,
      ]}
    >
      <View style={[styles.tile, { backgroundColor: theme.tile }]}>
        <Icon name={place} color={color} />
      </View>
      <View style={styles.text}>
        <Text style={[styles.title, { color: theme.ink }]}>{title}</Text>
        <Text style={[styles.detail, { color: theme.muted }]}>{`${where} · ${due}`}</Text>
      </View>
    </View>
  )
})

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderLeftWidth: 1,
    borderRightWidth: 1,
  },
  first: { borderTopWidth: 1, borderTopLeftRadius: 20, borderTopRightRadius: 20 },
  last: { borderBottomLeftRadius: 20, borderBottomRightRadius: 20 },
  tile: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1 },
  title: { fontFamily: font.medium, fontSize: 16, lineHeight: 22 },
  detail: { fontFamily: font.text, fontSize: 14, lineHeight: 20 },
})
