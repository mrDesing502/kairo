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

Lo compila y firma GitHub Actions ([apk.yml](../../.github/workflows/apk.yml)), sin SDK de Android en esta computadora. Solo corre a pedido, porque gasta minutos:

```sh
git tag apk-1.0.0
git push origin apk-1.0.0
```

El APK queda en **Releases**; para descargarlo hay que entrar en GitHub con acceso al repositorio. Usa una etiqueta nueva cada vez.

Se configura una vez, en Settings → Secrets and variables → Actions:

- Variables: `EXPO_PUBLIC_SUPABASE_URL` y `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`.
- Secretos: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` y `ANDROID_KEY_PASSWORD`.

La llave es la misma que creó EAS. Se descarga desde `apps/android` con `npx eas-cli@latest credentials --platform android` (opción de `credentials.json`). Guarda una copia fuera del repositorio: sin ella no se puede actualizar la app instalada. El flujo se detiene si la firma no es la esperada.

### Respaldo: EAS

Compila en la nube de Expo y necesita una cuenta. Su APK lleva la versión 1: para instalarlo encima de uno de GitHub, pon antes en `app.json` un `android.versionCode` mayor.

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
