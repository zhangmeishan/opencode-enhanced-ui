export class SidebarTabs<T extends { id: string }> {
  private readonly items = new Map<string, T & { scrollTop?: number }>()
  private activeId?: string

  get entries() { return [...this.items.values()] }
  get active() { return this.activeId === undefined ? undefined : this.items.get(this.activeId) }

  open(entry: T) {
    const current = this.items.get(entry.id)
    if (current) Object.assign(current, entry)
    else this.items.set(entry.id, { ...entry })
    this.activeId = entry.id
  }

  replace(entry: T, previousId = this.activeId) {
    if (previousId && this.activeId !== previousId) return false
    const wasActive = this.activeId === previousId
    if (previousId && previousId !== entry.id) this.items.delete(previousId)
    const current = this.items.get(entry.id)
    if (current) Object.assign(current, entry)
    else this.items.set(entry.id, { ...entry })
    if (wasActive || this.activeId === undefined) this.activeId = entry.id
    return true
  }

  select(id: string) {
    if (this.items.has(id)) this.activeId = id
  }

  close(id: string) {
    const ids = [...this.items.keys()]
    const index = ids.indexOf(id)
    if (index < 0) return
    this.items.delete(id)
    if (this.activeId === id) this.activeId = ids[index + 1] ?? ids[index - 1]
  }

  setScroll(id: string, scrollTop: number) {
    const entry = this.items.get(id)
    if (entry && Number.isFinite(scrollTop) && scrollTop >= 0) entry.scrollTop = scrollTop
  }
}
