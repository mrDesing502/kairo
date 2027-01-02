/**
 * Notificaciones de Windows con el PowerShell que trae el sistema. El guion es fijo y el texto entra
 * por la entrada estándar: ni se ejecuta ni se ve en la lista de procesos.
 */
import { win32 } from 'node:path'
import { clean, ProcessNotifier, type Notice, type NotifierOptions } from './notifier.js'

/** Windows rechaza los avisos de más de 5 KB, y en pantalla caben unas pocas líneas. */
const MAX_CHARS = 300
/** Windows exige una aplicación registrada: el aviso sale a nombre de «Windows PowerShell». */
const APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'

const SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
  $notice = ConvertFrom-Json $json
  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>')
  $texts = $xml.GetElementsByTagName('text')
  [void]$texts.Item(0).AppendChild($xml.CreateTextNode($notice.title))
  [void]$texts.Item(1).AppendChild($xml.CreateTextNode($notice.body))
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}')
  # Vacio = Windows no lo sabe todavia (primera vez); solo cuenta un apagado expreso.
  if ([string]$notifier.Setting -like 'Disabled*') { exit 3 }
  $notifier.Show((New-Object Windows.UI.Notifications.ToastNotification $xml))
  exit 0
} catch { exit 1 }
`
const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64')

/** Además, sin lo que XML no admite: un emoji partido o U+FFFE harían fallar el aviso. */
function fit(text: string) {
  const chars = [...Buffer.from(clean(text)).toString().replace(/[\uFFFE\uFFFF]/g, ' ')]
  return chars.length > MAX_CHARS ? `${chars.slice(0, MAX_CHARS - 1).join('')}…` : chars.join('')
}

export class WindowsNotifier extends ProcessNotifier {
  constructor(options: NotifierOptions = {}) {
    const root = (options.env ?? process.env).SystemRoot ?? 'C:\\Windows'
    super(
      {
        program: win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        passedEnv: ['SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'],
        failed:
          'Avisos: Windows no pudo mostrar la notificación. Revisa Configuración → Sistema → Notificaciones. Los recordatorios siguen saliendo aquí.',
      },
      options,
    )
  }

  protected command({ title, body }: Notice) {
    return {
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED],
      input: Buffer.from(JSON.stringify({ title: fit(title), body: fit(body) }), 'utf8').toString('base64'),
    }
  }
}
