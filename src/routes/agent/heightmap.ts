import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

const MAP_SIZE = 4096   // espaço de coordenadas do mundo (usado por isBlocked/A*)
const ATTR_SIZE = 1024  // resolução real do AttributeMap.dat — 4 tiles do mundo por byte
let data: Buffer | null = null

// AttributeMap.dat (bitflags de colisão/atributo por tile) — não confundir com
// HeightMap.dat (elevação contínua, usado só pra renderização/decoração em
// desktop/scripts/gen_map.py). HeightMap.dat NÃO indica obstáculo: valores
// não-zero ali são relevo/decoração andável, não bloqueio. O bit real de
// obstáculo/atributo vem do AttributeMap.dat.
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const defaultPath = path.resolve(__dirname, "../../../data/AttributeMap.dat")

// Único valor não-zero confirmado como NÃO bloqueante: 0x40 (bit 6) — marca
// relevo/estrutura andável (amarelo em desktop/scripts/gen_map.py::render_obstacles).
// Qualquer outro valor não-zero (0x02 vermelho, 0x04 laranja, 0x44 magenta,
// 0x64 azul, ou combinações não catalogadas) é tratado como obstáculo real —
// postura conservadora: só abrimos exceção pro caso confirmado.
const NON_BLOCKING_ATTR = 0x40

export function loadHeightMap(filePath?: string): boolean {
  const p = filePath ?? defaultPath
  if (!fs.existsSync(p)) {
    console.warn("[heightmap] arquivo nao encontrado:", p)
    return false
  }
  data = fs.readFileSync(p)
  if (data.length !== ATTR_SIZE * ATTR_SIZE) {
    console.warn("[heightmap] tamanho inesperado:", data.length)
    data = null
    return false
  }
  console.log("[heightmap] carregado:", p)
  return true
}

export function isLoaded(): boolean {
  return data !== null
}

export function isBlocked(x: number, y: number): boolean {
  if (!data) return false
  if (x < 0 || x >= MAP_SIZE || y < 0 || y >= MAP_SIZE) return true
  const attr = data[Math.floor(y / 4) * ATTR_SIZE + Math.floor(x / 4)]
  return attr !== 0 && attr !== NON_BLOCKING_ATTR
}

export function isNearBlocked(x: number, y: number, margin: number = 1): boolean {
  if (!data) return false
  for (let dy = -margin; dy <= margin; dy++) {
    for (let dx = -margin; dx <= margin; dx++) {
      if (isBlocked(x + dx, y + dy)) return true
    }
  }
  return false
}

export function isPathClear(x1: number, y1: number, x2: number, y2: number): boolean {
  if (!data) return true
  const dx = x2 - x1
  const dy = y2 - y1
  const steps = Math.max(Math.abs(dx), Math.abs(dy))
  if (steps === 0) return !isBlocked(x1, y1)
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const x = Math.floor(x1 + dx * t)
    const y = Math.floor(y1 + dy * t)
    if (isBlocked(x, y)) return false
  }
  return true
}

function wallPenalty(x: number, y: number, radius: number = 3): number {
  if (!data) return 0
  let count = 0
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx === 0 && dy === 0) continue
      if (isBlocked(x + dx, y + dy)) count++
    }
  }
  const maxCells = (radius * 2 + 1) ** 2 - 1
  return (count / maxCells) * 3.0
}

interface Point { x: number; y: number }

function simplifyPath(path: Point[]): Point[] {
  if (path.length <= 2) return path
  const result = [path[0]]
  for (let i = 1; i < path.length - 1; i++) {
    const prev = result[result.length - 1]
    const curr = path[i]
    const nxt = path[i + 1]
    const dx1 = curr.x - prev.x, dy1 = curr.y - prev.y
    const dx2 = nxt.x - curr.x, dy2 = nxt.y - curr.y
    if (dx1 * dy2 !== dx2 * dy1) result.push(curr)
  }
  result.push(path[path.length - 1])
  return result
}

function findPathInner(x1: number, y1: number, x2: number, y2: number, margin: number): Point[] | null {
  if (!data) return [{ x: x2, y: y2 }]

  const blocker = margin > 0
    ? (x: number, y: number) => isNearBlocked(x, y, margin)
    : isBlocked

  if (!blocker(x2, y2) && isPathClear(x1, y1, x2, y2)) {
    if (margin === 0) return [{ x: x2, y: y2 }]
    let clearWithMargin = true
    const dx = x2 - x1, dy = y2 - y1
    const steps = Math.max(Math.abs(dx), Math.abs(dy))
    if (steps > 0) {
      for (let i = 0; i <= steps; i++) {
        const t = i / steps
        if (isNearBlocked(Math.floor(x1 + dx * t), Math.floor(y1 + dy * t), margin)) {
          clearWithMargin = false
          break
        }
      }
    }
    if (clearWithMargin) return [{ x: x2, y: y2 }]
  }

  const dist = Math.abs(x2 - x1) + Math.abs(y2 - y1)
  let step: number, maxNodes: number
  if (dist < 30) { step = 2; maxNodes = 4000 }
  else if (dist < 100) { step = 4; maxNodes = 6000 }
  else { step = 6; maxNodes = 10000 }

  const heuristic = (ax: number, ay: number, bx: number, by: number) =>
    Math.abs(ax - bx) + Math.abs(ay - by)

  const startX = Math.floor(x1 / step) * step
  const startY = Math.floor(y1 / step) * step
  const goalX = Math.floor(x2 / step) * step
  const goalY = Math.floor(y2 / step) * step

  const openSet: [number, number, number, number][] = [] // [f, g, x, y]
  openSet.push([heuristic(startX, startY, goalX, goalY), 0, startX, startY])

  const cameFrom = new Map<string, string>()
  const gScore = new Map<string, number>()
  const key = (x: number, y: number) => `${x},${y}`
  gScore.set(key(startX, startY), 0)

  let visited = 0
  const neighbors = [
    [step, 0], [-step, 0], [0, step], [0, -step],
    [step, step], [step, -step], [-step, step], [-step, -step],
  ]

  while (openSet.length > 0 && visited < maxNodes) {
    openSet.sort((a, b) => a[0] - b[0])
    const [, cost, cx, cy] = openSet.shift()!
    visited++

    if (Math.abs(cx - goalX) <= step && Math.abs(cy - goalY) <= step) {
      const path: Point[] = [{ x: x2, y: y2 }]
      let nk = key(cx, cy)
      while (cameFrom.has(nk)) {
        const [px, py] = nk.split(",").map(Number)
        path.push({ x: px, y: py })
        nk = cameFrom.get(nk)!
      }
      path.reverse()
      return simplifyPath(path)
    }

    const ck = key(cx, cy)
    if (cost > (gScore.get(ck) ?? Infinity)) continue

    for (const [dx, dy] of neighbors) {
      const nx = cx + dx, ny = cy + dy
      if (nx < 0 || nx >= MAP_SIZE || ny < 0 || ny >= MAP_SIZE) continue
      if (blocker(nx, ny)) continue
      if (!isPathClear(cx, cy, nx, ny)) continue

      const baseCost = (dx !== 0 && dy !== 0) ? 1.414 : 1.0
      const penalty = wallPenalty(nx, ny)
      const newG = (gScore.get(ck) ?? 0) + baseCost + penalty
      const nk = key(nx, ny)

      if (newG < (gScore.get(nk) ?? Infinity)) {
        gScore.set(nk, newG)
        const f = newG + heuristic(nx, ny, goalX, goalY)
        openSet.push([f, newG, nx, ny])
        cameFrom.set(nk, ck)
      }
    }
  }

  return null
}

export function findPath(x1: number, y1: number, x2: number, y2: number): Point[] {
  let result = findPathInner(x1, y1, x2, y2, 2)
  if (result) return result
  console.log("[heightmap] A* fallback sem margem (corredor estreito)")
  result = findPathInner(x1, y1, x2, y2, 0)
  if (result) return result
  return [{ x: x2, y: y2 }]
}
