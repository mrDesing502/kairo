import { useCallback, useEffect, useState } from 'react'
import { FlatList, Keyboard, KeyboardAvoidingView, StyleSheet, Text, View, type ListRenderItem } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { detailLabel, dueLabel, greeting, todayLabel } from '../format'
import type { Services } from '../services'
import { font, useTheme } from '../theme'
import type { TaskView } from '../views'
import { Background } from './Background'
import { Composer } from './Composer'
import { Flow } from './Flow'
import { HELP, Status } from './Status'
import { TaskRow } from './TaskRow'
import { useTasks } from './use-tasks'

const keyOf = (task: TaskView) => task.id

function useKeyboardOpen() {
  const [open, setOpen] = useState(() => Keyboard.isVisible())
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => setOpen(true))
    const hidden = Keyboard.addListener('keyboardDidHide', () => setOpen(false))
    return () => {
      shown.remove()
      hidden.remove()
    }
  }, [])
  return open
}

export function Home({ services, onLeave }: { services: Services; onLeave: (canReturn: boolean) => void }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const keyboard = useKeyboardOpen()
  const { tasks, counts, loaded, readError, state, now, saved } = useTasks(services)
  const help = state ? HELP[state] : undefined
  const offline = state !== null && state !== 'al_dia' && state !== 'sincronizando'

  const renderItem = useCallback<ListRenderItem<TaskView>>(
    ({ item, index }) => (
      <TaskRow
        theme={theme}
        title={item.title}
        due={detailLabel(dueLabel(item.dueOn, item.dueTime, now, null, item.repeat), item.estimateMinutes)}
        place={item.place}
        rejected={item.rejected}
        first={index === 0}
        last={index === tasks.length - 1}
      />
    ),
    [theme, now, tasks.length],
  )

  return (
    <View style={styles.screen}>
      <Background theme={theme} />
      <KeyboardAvoidingView behavior="padding" style={styles.screen}>
        {/* El margen va dentro: `KeyboardAvoidingView` sustituye su propio `paddingBottom`. */}
        <View
          style={[
            styles.screen,
            styles.content,
            { paddingTop: insets.top + 12, paddingBottom: keyboard ? 12 : insets.bottom + 16 },
          ]}
        >
          <View style={styles.header}>
            <View style={styles.hello}>
              <Text accessibilityRole="header" style={[styles.greeting, { color: theme.ink }]}>
                {greeting(now)}
              </Text>
              <Text style={[styles.date, { color: theme.muted }]}>{todayLabel(now)}</Text>
            </View>
            <Status theme={theme} state={state} signOut={services.signOut} onLeave={onLeave} />
          </View>
          <FlatList
            style={styles.screen}
            data={tasks}
            keyExtractor={keyOf}
            renderItem={renderItem}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            ListHeaderComponent={
              <View style={styles.intro}>
                {/* Con el teclado abierto se deja sitio a la lista. */}
                {!keyboard && <Flow theme={theme} counts={counts} offline={offline} />}
                {help !== undefined && (
                  <Text accessibilityLiveRegion="polite" style={[styles.help, { color: theme.muted }]}>
                    {help}
                  </Text>
                )}
                <Text accessibilityRole="header" style={[styles.section, { color: theme.ink }]}>
                  Últimas tareas
                </Text>
                {readError && (
                  <Text accessibilityLiveRegion="polite" style={[styles.empty, { color: theme.wait }]}>
                    No pude leer las tareas de este teléfono. Cierra la app y vuelve a abrirla.
                  </Text>
                )}
                {loaded && !readError && tasks.length === 0 && (
                  <Text
                    style={[styles.empty, { color: theme.muted, backgroundColor: theme.card, borderColor: theme.line }]}
                  >
                    No tienes tareas abiertas. Escribe la primera abajo.
                  </Text>
                )}
              </View>
            }
          />
          <Composer theme={theme} add={services.add} onSaved={saved} />
        </View>
      </KeyboardAvoidingView>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 14 },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  hello: { flexShrink: 1, gap: 2 },
  greeting: { fontFamily: font.title, fontSize: 22, letterSpacing: -0.5 },
  date: { fontFamily: font.text, fontSize: 14 },
  intro: { gap: 14, paddingTop: 8, paddingBottom: 10 },
  help: { fontFamily: font.text, fontSize: 15, lineHeight: 22, textAlign: 'center' },
  section: { fontFamily: font.title, fontSize: 17 },
  empty: {
    fontFamily: font.text,
    fontSize: 15,
    lineHeight: 22,
    padding: 16,
    borderRadius: 20,
    borderWidth: 1,
  },
})
