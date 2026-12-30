# n8n de Kairo

n8n es el programa que conecta Kairo con Google (correo, calendario y documentos). Corre en tu computadora (PC o Mac), dentro de Docker, y solo responde desde ella.

Cada computadora tiene su propio n8n, con su clave, su usuario y su conexión con Google. Si ya hiciste el paso 3 en una, en la otra no lo repitas: usa el mismo ID de cliente y el mismo secreto. Si no guardaste el secreto, crea otro dentro de ese mismo cliente.

Los comandos valen igual en PowerShell (PC) y en Terminal (Mac), salvo donde se muestran los dos.

## 1. Preparar

Con Docker Desktop abierto, en la carpeta de Kairo:

```powershell
npm run n8n:setup
```

Crea los secretos, levanta n8n y carga los flujos. Puedes repetirlo cuando quieras: no cambia los secretos ni borra tu conexión con Google. Sí vuelve a cargar los flujos del repositorio, así que se pierde lo que hayas editado en ellos desde n8n.

Quedan dos archivos en esta carpeta:

- PC: `%LOCALAPPDATA%\Kairo\n8n\`
- Mac: `~/Library/Application Support/Kairo/n8n/` (para abrirla: `open ~/Library/"Application Support"/Kairo/n8n`)

**No los compartas ni los subas a ningún sitio público.**

| Archivo | Para qué sirve |
|---|---|
| `encryption.key` | Cifra lo que guarda n8n, incluida tu conexión con Google |
| `token` | La contraseña con la que Kairo llama a n8n |

**Haz ya una copia de `encryption.key`** (en tu gestor de contraseñas, por ejemplo). Si la pierdes, hay que empezar de cero.

## 2. Crear tu usuario de n8n

**Hazlo justo después del paso 1, antes de visitar otras páginas:** hasta que exista, cualquiera que llegue primero a n8n puede quedarse con él. Abre <http://localhost:5678> y completa el formulario con tu correo y una contraseña que inventes tú. Ese usuario es solo de esa computadora. No necesitas activar ninguna licencia ni responder encuestas.

**Si es tu primera vez y en lugar de crear la cuenta te pide iniciar sesión, no sigas ni conectes Google:** alguien la creó antes. Empieza de cero con estos tres comandos y vuelve a este paso:

```powershell
docker rm -f kairo-n8n
docker volume rm kairo-n8n-datos
npm run n8n:setup
```

## 3. Crear el proyecto en Google Cloud

Entra en <https://console.cloud.google.com> con la cuenta de Google que quieres usar. No hace falta poner tarjeta para esto. Google cambia a veces los nombres de los menús.

1. **Proyecto:** arriba, en el selector de proyectos, elige «Proyecto nuevo» y llámalo `Kairo`. Comprueba que quede seleccionado.
2. **APIs:** en «APIs y servicios → Biblioteca», busca y activa una por una: **Gmail API**, **Google Calendar API**, **Google Docs API**, **Google Sheets API**, **Google Slides API** y **Google Drive API**.
3. **Pantalla de consentimiento** (se llama «Google Auth Platform»): pulsa «Comenzar», pon nombre `Kairo` y tu correo, elige público **Externo**, repite tu correo como contacto y acepta.
4. **Publicar:** en «Google Auth Platform → Público» (*Audience*), pulsa **Publicar la app** hasta que el estado diga **En producción**. No te saltes este paso: en «Prueba», Google vence el acceso cada 7 días. No tienes que enviar la app a verificar.
5. **Cliente:** en «Google Auth Platform → Clientes», crea un cliente de tipo **Aplicación web**. En «URI de redireccionamiento autorizados» añade exactamente:

   ```
   http://localhost:5678/rest/oauth2-credential/callback
   ```

6. Deja a la vista el **ID de cliente** y el **secreto del cliente** (Google muestra el secreto completo solo al crearlo).

## 4. Conectar Google

1. En <http://localhost:5678>, entra en **Credentials** y abre **Google de Kairo**.
2. Comprueba que «OAuth Redirect URL» sea la misma dirección del paso 3.5. Si no lo es, copia en Google la que muestra n8n.
3. Pega el **Client ID** y el **Client Secret**. No cambies el campo **Scope**.
4. Pulsa **Sign in with Google** (o «Connect my account»), elige tu cuenta.
5. Aparecerá **«Google no ha verificado esta aplicación»**. Es normal: la app es tuya y no la has enviado a revisión. Pulsa «Configuración avanzada» y «Ir a Kairo (no seguro)».
6. Marca **todos** los permisos y acepta. n8n mostrará «Account connected». Guarda.

Es la única credencial que tienes que tocar. «Token de Kairo» ya viene lista.

Lo que Kairo puede hacer con esos permisos: leer correos, crear borradores y enviarlos, ver y editar eventos, y crear documentos propios (no ve el resto de tu Drive). Enviar correos e invitar a eventos exigen tu aprobación en Kairo.

## 5. Comprobar

Para que Kairo encuentre n8n, en la misma terminal donde lo uses.

PC:

```powershell
$env:N8N_BASE_URL = 'http://127.0.0.1:5678'
$env:N8N_TOKEN = Get-Content "$env:LOCALAPPDATA\Kairo\n8n\token"
```

Mac:

```zsh
export N8N_BASE_URL='http://127.0.0.1:5678'
export N8N_TOKEN="$(cat "$HOME/Library/Application Support/Kairo/n8n/token")"
```

Para comprobar ahora que Google quedó conectado, sin enviar nada (pide los eventos de mañana).

PC:

```powershell
$token = Get-Content "$env:LOCALAPPDATA\Kairo\n8n\token"
$dia = (Get-Date).AddDays(1).ToString('yyyy-MM-dd')
$rango = @{ from = "${dia}T00:00:00-06:00"; to = "${dia}T23:59:00-06:00" } | ConvertTo-Json
Invoke-RestMethod -Method Post http://127.0.0.1:5678/webhook/calendario-leer -Headers @{ 'X-Kairo-Token' = $token } -ContentType 'application/json' -Body $rango | ConvertTo-Json -Depth 5
```

Mac, en la misma terminal del paso anterior:

```zsh
dia="$(date -v+1d +%Y-%m-%d)"
printf 'X-Kairo-Token: %s' "$N8N_TOKEN" | curl -sS http://127.0.0.1:5678/webhook/calendario-leer -H @- -H 'Content-Type: application/json' -d "{\"from\":\"${dia}T00:00:00-06:00\",\"to\":\"${dia}T23:59:00-06:00\"}"
```

Debe salir `"ok": true`. Si sale `google_vencido`, repite el paso 4.

**Que nadie más entre:** busca la dirección IP de tu computadora. En la PC, ejecuta `ipconfig` y copia la «Dirección IPv4». En la Mac, ejecuta `ipconfig getifaddr en0`; si no muestra nada, prueba con `en1`. Desde el teléfono u otro equipo conectado al mismo wifi, abre `http://<esa-ip>:5678`. **No debe cargar.** Si carga, apaga n8n (`docker stop kairo-n8n`) y pide ayuda.

## Si vence el acceso

Kairo dirá que el acceso de Google venció. Abre **Credentials → Google de Kairo** y vuelve a pulsar **Sign in with Google**. Puede pasar si cambias tu contraseña de Google, quitas el permiso desde tu cuenta, no usas Kairo en seis meses o la app sigue en «Prueba» (vuelve al paso 3.4).

## Si un envío queda en duda

Un envío que tarda en salir de la cola de n8n más de unos segundos no se manda: Kairo dice que llegó tarde y hay que aprobarlo de nuevo. Si pasa siempre, reinicia Docker Desktop (su reloj puede desfasarse tras suspender la computadora).

Si la computadora se apaga o se corta la conexión mientras se envía, n8n no lo reenvía y Kairo responde `envio_incierto`. Mira en «Enviados» de Gmail o en tu calendario antes de pedirlo otra vez.

## Copia de respaldo y restauración

- Guarda `encryption.key` fuera de la computadora.
- Para restaurar, copia el archivo a la carpeta del paso 1 y ejecuta `npm run n8n:setup`. Los datos de n8n están en el volumen de Docker `kairo-n8n-datos`.
- Si perdiste la clave, el script no inventa otra. Para empezar de cero (se pierden tu usuario de n8n, la conexión con Google y el registro de envíos): `docker rm -f kairo-n8n`, luego `docker volume rm kairo-n8n-datos`, y prepara de nuevo.

## Privacidad

n8n tiene apagada la telemetría y no conserva las ejecuciones: las borra de su base aproximadamente un minuto después. Si la computadora se apaga o n8n se cierra a mitad de una, esa ejecución, con el correo que llevara, puede quedar guardada hasta que se purgue por antigüedad: una o dos horas con n8n encendido. El registro de envíos solo guarda el id de la aprobación, una huella del contenido, el estado y los ids de Google; nunca el correo. La clave de cifrado también queda dentro del volumen de Docker, así que quien tenga acceso a tu usuario de Windows o de macOS puede leerlo todo.

## Comandos útiles

| Para | Comando |
|---|---|
| Apagar | `docker stop kairo-n8n` |
| Encender | `docker start kairo-n8n` |
| Ver errores | `docker logs kairo-n8n` |

n8n se enciende solo al abrir Docker Desktop, salvo que lo hayas apagado tú.
