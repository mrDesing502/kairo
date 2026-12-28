import { posix, win32 } from 'node:path'

/** Carpeta de datos y configuración local. */
export function dataDir(platform: NodeJS.Platform, env: Record<string, string | undefined>, home: string): string {
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Kairo')
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Kairo')
  return posix.join(env.XDG_DATA_HOME || posix.join(home, '.local', 'share'), 'Kairo')
}
