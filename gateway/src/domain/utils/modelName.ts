// Ollama treats an untagged model name as its "latest" tag.
export function normalizeModelName(model: string): string {
  const name = model.trim().toLowerCase();
  return name.includes(":") ? name : `${name}:latest`;
}
