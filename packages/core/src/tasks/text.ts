/** Minúsculas y sin tildes, carácter por carácter: los índices coinciden con los del texto original (NFC). */
export function fold(text: string): string {
  return text
    .split('')
    .map((char) => char.normalize('NFD').charAt(0).toLowerCase().charAt(0))
    .join('')
}

export const NUMBER_WORDS: Readonly<Record<string, number>> = {
  un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, quince: 15, veinte: 20, veinticinco: 25, treinta: 30, cuarenta: 40,
  'cuarenta y cinco': 45, cincuenta: 50, sesenta: 60, noventa: 90,
}

// Las frases largas primero, para que «cuarenta y cinco» no se lea como «cuarenta».
export const NUMBER = `\\d{1,3}|${Object.keys(NUMBER_WORDS).sort((a, b) => b.length - a.length).join('|')}`

export const toNumber = (word: string): number => NUMBER_WORDS[word] ?? Number(word)
