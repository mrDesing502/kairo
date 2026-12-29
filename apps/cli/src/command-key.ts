/** `/clave-comandos`: la clave que permite aprobar desde otro equipo los comandos que ejecuta este. */
import { MIN_COMMAND_KEY, removeCommandKey, saveCommandKey, type LocalState } from '@kairo/agent'
import type { Device } from '@kairo/core'

export type CommandKeyQuestion = { kind: 'clave-nueva' } | { kind: 'clave-repetida'; phrase: string }

/** `hidden`: la siguiente línea no debe verse al escribirla. */
export type CommandKeyReply = { text: string; ask?: CommandKeyQuestion; hidden?: boolean }

const PROMPT = `Clave de comandos (mínimo ${MIN_COMMAND_KEY} caracteres). No uses la contraseña de Supabase; una frase larga es más segura. Deja vacío para no cambiar nada.
Clave nueva:`
const UNCHANGED = 'No cambié la clave de comandos.'
const SHORT = `Es muy corta: mínimo ${MIN_COMMAND_KEY} caracteres. ${UNCHANGED}`

export function createCommandKeyCommands({ local, device }: { local: LocalState; device: Device }) {
  return {
    async run(argument: string): Promise<CommandKeyReply> {
      if (device === 'telefono') return { text: 'La clave de comandos se pone en la PC o en la Mac que los ejecuta.' }
      if (argument.toLowerCase() === 'quitar') {
        await removeCommandKey(local)
        return { text: 'Quitada: los comandos de este equipo solo se aprueban aquí.' }
      }
      if (argument) return { text: 'Usa /clave-comandos o /clave-comandos quitar.' }
      return { text: PROMPT, ask: { kind: 'clave-nueva' }, hidden: true }
    },

    /** `typed`: tal cual, sin recortar. */
    async answer(question: CommandKeyQuestion, typed: string): Promise<CommandKeyReply> {
      if (!typed) return { text: UNCHANGED }
      if (question.kind === 'clave-nueva') {
        if ([...typed.normalize('NFC')].length < MIN_COMMAND_KEY) return { text: SHORT }
        return { text: 'Repítela:', ask: { kind: 'clave-repetida', phrase: typed }, hidden: true }
      }
      if (typed.normalize('NFC') !== question.phrase.normalize('NFC')) return { text: `No coinciden. ${UNCHANGED}` }
      if (!(await saveCommandKey(local, typed))) return { text: SHORT }
      return { text: 'Guardada en este equipo: desde otro podrás aprobar con ella los comandos que este ejecuta.' }
    },
  }
}
