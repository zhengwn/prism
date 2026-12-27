// Connections may share both a display name and an initial document.
export function agentLabel(name: string, id: string) {
  return name + ' · ' + id.slice(0, 8);
}
