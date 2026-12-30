import js from '@eslint/js'
import { defineConfig, globalIgnores } from 'eslint/config'
import { builtinModules } from 'node:module'
import tseslint from 'typescript-eslint'

// packages/core lo usan los tres equipos: nada de Node, Electron ni React Native.
const forbidden = `^(node:.*|(${builtinModules.join('|')}|electron|react-native|@react-native)(/.*)?)$`
const message = 'packages/core no puede depender de Node, Electron ni React Native.'
// En los selectores de ESLint la barra cierra la expresión regular.
const inSelector = forbidden.replaceAll('/', '\\u002F')

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/', '**/.expo/', 'graphify-out/', '.superpowers/']),
  js.configs.recommended,
  tseslint.configs.strict,
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { globals: { URL: 'readonly' } },
  },
  {
    files: ['packages/core/**/*.{ts,tsx,js,mjs}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ regex: forbidden, message }] }],
      'no-restricted-syntax': [
        'error',
        { selector: `ImportExpression[source.value=/${inSelector}/]`, message },
        { selector: 'ImportExpression[source.type!="Literal"]', message },
        { selector: `TSImportType[source.value=/${inSelector}/]`, message },
      ],
    },
  },
)
