import type { Agreed, Card, CardChange, Change, Connection, ListedTask, NewCard, Project } from './schemas.js'

/** Lo que el puente necesita de un tablero. Hoy lo cumple OpenBoard. */
export interface TaskBoard {
  projects(): Promise<Project[]>
  createProject(name: string): Promise<Project>
  /** Con las hechas; `archived` pide solo las archivadas. */
  tasks(projectKey: string, options?: { archived?: boolean }): Promise<ListedTask[]>
  /** En el orden pedido. Si falta una, falla el lote entero. */
  getTasks(ids: string[]): Promise<Card[]>
  /** `replaces`: la tarjeta cuyo enlace quedó colgando; se suelta en el mismo lote. */
  createLinked(card: NewCard, replaces?: string): Promise<Card>
  /** Varios cambios a una tarjeta y lo acordado, todo en un lote. */
  write(id: string, change: CardChange, agreed: Agreed): Promise<void>
  /**
   * Liga una tarjeta existente. Ojo: si ya estaba ligada a otro identificador de Kairo, el enlace se
   * mueve sin avisar; mira antes `connections()`.
   */
  link(id: string, outsideId: string, agreed: Agreed): Promise<Connection>
  setAgreed(id: string, agreed: Agreed): Promise<Connection>
  connections(): Promise<Connection[]>
  /** Sin `since` parte de la posición guardada. Lo escrito por Kairo no aparece. */
  changes(since?: number): Promise<Change[]>
  /** El historial completo, también lo escrito por Kairo. */
  history(): Promise<Change[]>
  savePosition(seq: number): Promise<void>
}
