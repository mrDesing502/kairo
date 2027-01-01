# Kairo para Android

Anota tareas y muestra dónde está cada una: en el teléfono, en la nube o en la Mac. Guarda primero en el teléfono, así que funciona sin internet. Todavía no completa ni edita, y no tiene avisos. Si escribes cuánto dura («informe 2 horas») lo guarda y lo muestra, pero no lo pregunta ni mide el tiempo: eso es de la computadora.

## Configurar

Hace falta el proyecto de Supabase con las migraciones aplicadas y su usuario.

Crea `apps/android/.env` (no se sube al repositorio):

```
EXPO_PUBLIC_SUPABASE_URL=
EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
```

Va la clave publicable, nunca la de servicio. Ambos valores quedan dentro de la app compilada.

## Probar en un teléfono

1. `npm install` en la raíz del repositorio.
2. Instala Expo Go (compatible con SDK 58) en el teléfono, en la misma red que la computadora.
3. `npm run start -w @kairo/android` y escanea el código QR.

`start` compila antes `packages/core`; si cambias algo allí, vuelve a ejecutarlo.

Expo Go necesita la computadora para cargar la app. La prueba en modo avión se hace con el APK.

## Generar el APK

Se compila en la nube de Expo (EAS), sin SDK de Android en esta computadora. Necesita una cuenta de Expo.

Desde `apps/android`:

```sh
npx eas-cli@latest login
npx eas-cli@latest env:set --environment preview --visibility plaintext --name EXPO_PUBLIC_SUPABASE_URL --value <url>
npx eas-cli@latest env:set --environment preview --visibility plaintext --name EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY --value <clave publicable>
npx eas-cli@latest build --platform android --profile apk
```

La primera vez, EAS pide crear el proyecto (añade su id a `app.json`) y la llave de firma. Al terminar da un enlace para descargar el APK e instalarlo.

## Configuración nativa

Todo está en `app.json`; no hay carpetas `android/` que editar.

- Id del paquete: `com.kairo.asistente`. No se puede cambiar después de publicar.
- `allowBackup: false`: ni la base ni la sesión salen en la copia de seguridad en la nube. Algunos fabricantes sí permiten pasar los datos de un teléfono a otro. Al reinstalar se vuelve a entrar; lo que no se hubiera enviado se pierde.
- La sesión va en `expo-secure-store`, en trozos; las tareas, en `expo-sqlite`.
- La base queda ligada a la primera cuenta. Para usar otra, borra los datos de la app.

## Comprobar

Desde la raíz: `npm run lint`, `npm run typecheck`, `npm test`. Desde `apps/android`: `npx expo-doctor` y `npm run export`.
