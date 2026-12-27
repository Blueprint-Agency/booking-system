/**
 * A V8 `.cpuprofile` as one self-contained flamegraph SVG.
 *
 * Width is self plus children, in sampled CPU time; the root is at the top.
 * Hover a frame for its name, file, line and share. Time the process spent
 * waiting (on Postgres, on the socket) is `(idle)` in the profile: it is left
 * out of the drawing and reported in the title, since the two call for
 * different fixes.
 */
type ProfileNode = {
  id: number
  callFrame: { functionName: string; url: string; lineNumber: number }
  children?: number[]
}
export type CpuProfile = { nodes: ProfileNode[]; samples: number[]; timeDeltas: number[]; startTime: number; endTime: number }

type Frame = { name: string; where: string; group: string; total: number; self: number; children: Map<string, Frame> }

const COLOURS: Record<string, string> = {
  src: '#e8743b',
  'drizzle-orm': '#5b8ff9',
  postgres: '#61c9a8',
  'better-auth': '#b37feb',
  node: '#c9cdd4',
  other: '#f0c05a',
}

function origin(url: string): { where: string; group: string } {
  const path = url.replace(/^file:\/\/\//, '').replaceAll('\\', '/')
  const pkg = path.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules)(.*)/)
  if (pkg) {
    const name = pkg[1]!
    const group = /better-auth|better-call|@noble/.test(name) ? 'better-auth' : name in COLOURS ? name : 'other'
    return { where: `${name}/${pkg[2]}`, group }
  }
  const src = path.match(/\/(src\/.*)$/)
  if (src) return { where: src[1]!, group: 'src' }
  return { where: path || 'native', group: 'node' }
}

function tree(profile: CpuProfile): { root: Frame; idle: number } {
  const self = new Map<number, number>()
  profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1_000))
  const nodes = new Map(profile.nodes.map(n => [n.id, n]))
  let idle = 0

  const add = (node: ProfileNode, parent: Frame): number => {
    const { functionName, url, lineNumber } = node.callFrame
    // Starting the profiler is a frame of its own, and none of the server's work.
    if (functionName === '(idle)' || functionName === '(program)' || url === 'node:inspector') {
      if (functionName === '(idle)') idle += self.get(node.id) ?? 0
      return 0
    }
    const { where, group } = origin(url)
    const key = `${functionName}|${where}:${lineNumber}`
    const frame = parent.children.get(key) ?? {
      name: functionName || '(anonymous)',
      where: `${where}:${lineNumber + 1}`,
      group,
      total: 0,
      self: 0,
      children: new Map(),
    }
    parent.children.set(key, frame)
    const own = self.get(node.id) ?? 0
    let total = own
    for (const child of node.children ?? []) total += add(nodes.get(child)!, frame)
    frame.self += own
    frame.total += total
    return total
  }

  const root: Frame = { name: 'all', where: '', group: 'node', total: 0, self: 0, children: new Map() }
  for (const child of profile.nodes[0]!.children ?? []) root.total += add(nodes.get(child)!, root)
  return { root, idle }
}

const escape = (s: string) => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)

export function flamegraph(profile: CpuProfile, title: string): string {
  const { root, idle } = tree(profile)
  const WIDTH = 1600
  const ROW = 17
  const TOP = 48
  const boxes: string[] = []
  let deepest = 0

  const draw = (frame: Frame, x: number, depth: number) => {
    const width = (frame.total / root.total) * WIDTH
    if (width < 0.4) return
    deepest = Math.max(deepest, depth)
    const y = TOP + depth * ROW
    const share = ((frame.total / root.total) * 100).toFixed(1)
    const own = ((frame.self / root.total) * 100).toFixed(1)
    const label = width > 30 ? escape(frame.name.slice(0, Math.floor(width / 6.2))) : ''
    boxes.push(
      `<g><title>${escape(`${frame.name}  ${frame.where}`)}\n${share}% (${frame.total.toFixed(1)} ms), self ${own}%</title>` +
        `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(width - 0.3, 0.3).toFixed(1)}" height="${ROW - 1}" fill="${COLOURS[frame.group]}"/>` +
        (label ? `<text x="${(x + 3).toFixed(1)}" y="${y + 12}">${label}</text>` : '') +
        '</g>',
    )
    let at = x
    for (const child of [...frame.children.values()].sort((a, b) => b.total - a.total)) {
      draw(child, at, depth + 1)
      at += (child.total / root.total) * WIDTH
    }
  }
  draw(root, 0, 0)

  const wall = (profile.endTime - profile.startTime) / 1_000
  const legend = Object.entries(COLOURS)
    .map(([name, fill], i) => `<rect x="${8 + i * 120}" y="28" width="12" height="12" fill="${fill}"/><text x="${24 + i * 120}" y="38">${name}</text>`)
    .join('')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${TOP + (deepest + 1) * ROW + 8}" font-family="monospace" font-size="11">` +
    `<rect width="100%" height="100%" fill="#fff"/><text x="8" y="18" font-size="14">${escape(title)}: ` +
    `${root.total.toFixed(0)} ms on CPU, ${idle.toFixed(0)} ms idle (waiting), ${wall.toFixed(0)} ms in all</text>${legend}${boxes.join('')}</svg>`
  )
}

/** The functions with the most self time, for reading a profile without the picture. */
export function hottest(profile: CpuProfile, count = 25): Array<{ name: string; where: string; selfPercent: number }> {
  const { root } = tree(profile)
  const totals = new Map<string, { name: string; where: string; self: number }>()
  const walk = (frame: Frame) => {
    const key = `${frame.name} ${frame.where}`
    const row = totals.get(key) ?? { name: frame.name, where: frame.where, self: 0 }
    row.self += frame.self
    totals.set(key, row)
    frame.children.forEach(walk)
  }
  walk(root)
  return [...totals.values()]
    .sort((a, b) => b.self - a.self)
    .slice(0, count)
    .map(r => ({ name: r.name, where: r.where, selfPercent: Number(((r.self / root.total) * 100).toFixed(1)) }))
}
