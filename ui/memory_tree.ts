import { ICONS } from './icons.js';
import { infoTipHtml } from './tooltip.js';

export interface MemoryTreeCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openFile: (relPath: string, line?: number) => void;
  openInbox: () => void;
  onMutationBadge?: (summary: { added: number; modified: number; deleted: number; proposals: number }) => void;
  toast: (msg: string) => void;
}

interface CommitHistoryItem {
  hash: string;
  timestamp: string;
  op: 'added' | 'modified' | 'deleted';
  insertions: number;
  deletions: number;
  label: string;
}

interface GraphNode {
  id: string;
  kind: 'root' | 'folder' | 'file' | 'keyword';
  label: string;
  relPath: string;
  zone: string;
  isL0?: boolean;
  mutation: 'added' | 'modified' | 'deleted' | 'stable';
  live?: boolean;
  existsOnDisk?: boolean;
  insertions?: number;
  deletions?: number;
  lineCount?: number;
  size?: number;
  proposals?: number;
  count?: number;
  depth: number;
  parentId?: string;
  hasAdded?: boolean;
  hasModified?: boolean;
  hasDeleted?: boolean;
  childCount?: number;
  history?: CommitHistoryItem[];

  // Simulation / layout coordinates
  x: number;
  y: number;
  tx: number;
  ty: number;
  vx: number;
  vy: number;
  radius: number;
  pulseBirth?: number;
}

interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: 'tree' | 'keyword' | 'wikilink';
}

interface SnapshotEvent {
  op: 'added' | 'modified' | 'deleted';
  relPath: string;
  insertions: number;
  deletions: number;
}

interface GraphSnapshot {
  id: string;
  hash: string;
  timestamp: string;
  label: string;
  counts: { added: number; modified: number; deleted: number };
  events: SnapshotEvent[];
}

interface GraphStats {
  totalFiles: number;
  added: number;
  modified: number;
  deleted: number;
  proposals: number;
  keywords: number;
  commits: number;
}

interface DiffLine {
  type: 'hunk' | 'add' | 'del' | 'ctx';
  text: string;
}

interface NodeDiffData {
  relPath: string;
  commitHash: string;
  status: string;
  existsOnDisk: boolean;
  lines: DiffLine[];
  insertions: number;
  deletions: number;
  truncated: boolean;
}

type TopologyMode = 'canopy' | 'radial' | 'force';
type MutationFilter = 'all' | 'added' | 'modified' | 'deleted' | 'proposals';

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isDarkTheme(): boolean {
  const explicit = document.documentElement.getAttribute('data-theme');
  if (explicit === 'dark') return true;
  if (explicit === 'light') return false;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function formatShortTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function createMemoryTreeController(container: HTMLElement, cb: MemoryTreeCallbacks) {
  let isActive = false;
  let loadedOnce = false;
  let loading = false;

  let topology: TopologyMode = 'canopy';
  let filterMode: MutationFilter = 'all';
  let showKeywords = true;
  let prunedOnly = false;
  let searchQuery = '';
  let gitAvailable = true;
  let gitNoticeDismissed = false;
  let pendingFocusPath = '';

  let stats: GraphStats = { totalFiles: 0, added: 0, modified: 0, deleted: 0, proposals: 0, keywords: 0, commits: 0 };
  let rawNodes: GraphNode[] = [];
  let rawEdges: GraphEdge[] = [];
  let snapshots: GraphSnapshot[] = [];
  let nodeMap = new Map<string, GraphNode>();

  // Time-travel scrubber: -1 means live / latest state; 0..snapshots.length-1 means a specific snapshot
  let activeSnapIdx = -1;
  let isPlaying = false;
  let playTimer: number | null = null;
  let snapshotOpByPath = new Map<string, 'added' | 'modified' | 'deleted'>();

  // Selection & hover
  let selectedId: string | null = null;
  let hoveredId: string | null = null;
  let activeDiff: NodeDiffData | null = null;
  let diffLoading = false;
  let diffCommitHash = '';

  // Camera
  let camX = 0;
  let camY = 0;
  let camZoom = 1;
  let targetCamX: number | null = null;
  let targetCamY: number | null = null;
  let targetCamZoom: number | null = null;

  // Canvas & interaction
  let canvas: HTMLCanvasElement | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  let width = 800;
  let height = 560;
  let dpr = 1;
  let rafId: number | null = null;
  let resizeObs: ResizeObserver | null = null;

  let draggingCanvas = false;
  let draggedNode: GraphNode | null = null;
  let dragMoved = false;
  let lastPtrX = 0;
  let lastPtrY = 0;

  // DOM refs
  let hudTopEl: HTMLElement | null = null;
  let dockEl: HTMLElement | null = null;
  let inspectorEl: HTMLElement | null = null;
  let tooltipEl: HTMLElement | null = null;

  function getEffectiveMutation(n: GraphNode): 'added' | 'modified' | 'deleted' | 'stable' {
    if (activeSnapIdx >= 0 && activeSnapIdx < snapshots.length && n.kind === 'file') {
      return snapshotOpByPath.get(n.relPath) || 'stable';
    }
    return n.mutation || 'stable';
  }

  function isNodeVisible(n: GraphNode): boolean {
    if (n.kind === 'root') return true;
    if (n.kind === 'keyword' && !showKeywords) return false;

    const mut = getEffectiveMutation(n);
    const hasMut = mut !== 'stable';
    const hasProp = (n.proposals || 0) > 0;

    if (prunedOnly) {
      if (n.kind === 'file' && !hasMut && !hasProp) return false;
      if (n.kind === 'folder' && !n.hasAdded && !n.hasModified && !n.hasDeleted && !hasProp) return false;
    }

    if (filterMode === 'added') {
      if (n.kind === 'file') return mut === 'added';
      if (n.kind === 'folder') return Boolean(n.hasAdded);
      if (n.kind === 'keyword') return false;
    } else if (filterMode === 'modified') {
      if (n.kind === 'file') return mut === 'modified';
      if (n.kind === 'folder') return Boolean(n.hasModified);
      if (n.kind === 'keyword') return false;
    } else if (filterMode === 'deleted') {
      if (n.kind === 'file') return mut === 'deleted';
      if (n.kind === 'folder') return Boolean(n.hasDeleted);
      if (n.kind === 'keyword') return false;
    } else if (filterMode === 'proposals') {
      if (n.kind === 'file') return hasProp;
      if (n.kind === 'folder') return hasProp;
      if (n.kind === 'keyword') return false;
    }

    return true;
  }

  function getVisibleGraph() {
    const visNodes = rawNodes.filter(isNodeVisible);
    const visIds = new Set(visNodes.map((n) => n.id));
    const visEdges = rawEdges.filter((e) => visIds.has(e.source) && visIds.has(e.target));
    return { visNodes, visEdges, visIds };
  }

  function computeLayoutTargets() {
    const { visNodes, visEdges } = getVisibleGraph();
    if (visNodes.length === 0) return;

    const childrenByParent = new Map<string, GraphNode[]>();
    for (const n of visNodes) {
      if (n.parentId) {
        if (!childrenByParent.has(n.parentId)) childrenByParent.set(n.parentId, []);
        childrenByParent.get(n.parentId)!.push(n);
      }
    }
    for (const arr of childrenByParent.values()) {
      arr.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
        return a.label.localeCompare(b.label);
      });
    }

    const kwNodes = visNodes.filter((n) => n.kind === 'keyword');
    const rootNode = nodeMap.get('root');

    if (topology === 'canopy') {
      // Horizontal Left-to-Right Mind/Memory Tree
      const leafGap = 28;
      const depthStep = 230;
      const subtreeSpan = new Map<string, number>();

      const calcSpan = (id: string): number => {
        const ch = (childrenByParent.get(id) || []).filter((c) => c.kind !== 'keyword');
        if (ch.length === 0) {
          subtreeSpan.set(id, leafGap);
          return leafGap;
        }
        let sum = 0;
        for (const c of ch) sum += calcSpan(c.id);
        const span = Math.max(leafGap, sum + 8);
        subtreeSpan.set(id, span);
        return span;
      };

      if (rootNode) {
        const totalSpan = calcSpan(rootNode.id);
        const place = (node: GraphNode, x: number, yStart: number, span: number) => {
          node.tx = x;
          node.ty = yStart + span / 2;
          const ch = (childrenByParent.get(node.id) || []).filter((c) => c.kind !== 'keyword');
          let curY = yStart;
          for (const c of ch) {
            const cSpan = subtreeSpan.get(c.id) || leafGap;
            place(c, x + depthStep, curY, cSpan);
            curY += cSpan;
          }
        };
        place(rootNode, -340, -totalSpan / 2, totalSpan);
      }

      // Place keyword nodes in a gentle arc on the right
      const maxX = Math.max(260, ...visNodes.filter((n) => n.kind !== 'keyword').map((n) => n.tx)) + 210;
      const kwGap = Math.max(32, Math.min(54, 720 / Math.max(1, kwNodes.length)));
      const kwTotal = kwNodes.length * kwGap;
      kwNodes.forEach((kw, idx) => {
        const y = -kwTotal / 2 + idx * kwGap + kwGap / 2;
        const arcOffset = Math.sin((idx / Math.max(1, kwNodes.length - 1)) * Math.PI) * 70;
        kw.tx = maxX + arcOffset;
        kw.ty = y;
      });
    } else if (topology === 'radial') {
      // Radial Neural Core
      if (rootNode) {
        rootNode.tx = 0;
        rootNode.ty = 0;
      }

      const subtreeLeaves = new Map<string, number>();
      const countLeaves = (id: string): number => {
        const ch = (childrenByParent.get(id) || []).filter((c) => c.kind !== 'keyword');
        if (ch.length === 0) {
          subtreeLeaves.set(id, 1);
          return 1;
        }
        let s = 0;
        for (const c of ch) s += countLeaves(c.id);
        subtreeLeaves.set(id, Math.max(1, s));
        return Math.max(1, s);
      };

      if (rootNode) {
        const totalLeaves = countLeaves(rootNode.id);
        const placeRadial = (node: GraphNode, aStart: number, aSpan: number, ringRadius: number) => {
          if (node.id !== 'root') {
            const angle = aStart + aSpan / 2;
            node.tx = Math.cos(angle) * ringRadius;
            node.ty = Math.sin(angle) * ringRadius;
          }
          const ch = (childrenByParent.get(node.id) || []).filter((c) => c.kind !== 'keyword');
          const parentLeaves = Math.max(1, subtreeLeaves.get(node.id) || 1);
          let curA = aStart;
          for (const c of ch) {
            const cLeaves = subtreeLeaves.get(c.id) || 1;
            const cSpan = (aSpan * cLeaves) / parentLeaves;
            const nextRadius = c.kind === 'folder' ? 145 + (c.depth - 1) * 115 : 330 + (c.depth - 2) * 85;
            placeRadial(c, curA, cSpan, nextRadius);
            curA += cSpan;
          }
        };
        placeRadial(rootNode, -Math.PI, Math.PI * 2, 0);
      }

      const outerR = Math.max(460, ...visNodes.filter((n) => n.kind !== 'keyword').map((n) => Math.hypot(n.tx, n.ty))) + 110;
      kwNodes.forEach((kw, idx) => {
        const angle = (idx / Math.max(1, kwNodes.length)) * Math.PI * 2 - Math.PI / 2;
        kw.tx = Math.cos(angle) * outerR;
        kw.ty = Math.sin(angle) * outerR;
      });
    } else if (topology === 'force') {
      // Seed force positions cleanly around current targets
      for (const n of visNodes) {
        if (n.id === 'root') {
          n.tx = 0;
          n.ty = 0;
        }
        if (Math.hypot(n.x, n.y) < 1 && n.id !== 'root') {
          const a = Math.random() * Math.PI * 2;
          const r = 120 + n.depth * 65;
          n.x = Math.cos(a) * r;
          n.y = Math.sin(a) * r;
        }
      }
      // Run 40 warm-up ticks so it settles gracefully
      for (let i = 0; i < 40; i += 1) {
        stepForcePhysics(visNodes, visEdges);
      }
    }
  }

  function stepForcePhysics(visNodes: GraphNode[], visEdges: GraphEdge[]) {
    const count = visNodes.length;
    if (count === 0) return;
    const repulsion = 2600;
    const damping = 0.84;

    // Pairwise repulsion (O(N^2) is fast for < 250 nodes)
    for (let i = 0; i < count; i += 1) {
      const a = visNodes[i];
      for (let j = i + 1; j < count; j += 1) {
        const b = visNodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist2 = dx * dx + dy * dy;
        if (dist2 < 16) {
          dx = (Math.random() - 0.5) * 4;
          dy = (Math.random() - 0.5) * 4;
          dist2 = 16;
        }
        if (dist2 > 180000) continue;
        const f = repulsion / dist2;
        const dist = Math.sqrt(dist2);
        const fx = (dx / dist) * f;
        const fy = (dy / dist) * f;
        if (a !== draggedNode && a.kind !== 'root') {
          a.vx -= fx;
          a.vy -= fy;
        }
        if (b !== draggedNode && b.kind !== 'root') {
          b.vx += fx;
          b.vy += fy;
        }
      }
    }

    // Spring attraction along edges
    for (const e of visEdges) {
      const s = nodeMap.get(e.source);
      const t = nodeMap.get(e.target);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const ideal = e.kind === 'tree' ? 92 : e.kind === 'wikilink' ? 140 : 165;
      const k = e.kind === 'tree' ? 0.055 : 0.018;
      const force = (dist - ideal) * k;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      if (s !== draggedNode && s.kind !== 'root') {
        s.vx += fx;
        s.vy += fy;
      }
      if (t !== draggedNode && t.kind !== 'root') {
        t.vx -= fx;
        t.vy -= fy;
      }
    }

    // Center gravity & integration
    for (const n of visNodes) {
      if (n === draggedNode) continue;
      if (n.kind === 'root') {
        n.vx = (0 - n.x) * 0.2;
        n.vy = (0 - n.y) * 0.2;
      } else {
        n.vx += -n.x * 0.0028;
        n.vy += -n.y * 0.0028;
      }
      n.vx *= damping;
      n.vy *= damping;
      n.x += n.vx;
      n.y += n.vy;
    }
  }

  function fitToScreen() {
    const { visNodes } = getVisibleGraph();
    if (visNodes.length === 0) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of visNodes) {
      const px = topology === 'force' ? n.x : n.tx;
      const py = topology === 'force' ? n.y : n.ty;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const pad = 120;
    const spanX = Math.max(240, maxX - minX + pad * 2);
    const spanY = Math.max(200, maxY - minY + pad * 2);
    const availW = selectedId ? Math.max(300, width - 340) : width;
    const zoom = Math.max(0.28, Math.min(1.15, Math.min(availW / spanX, (height - 90) / spanY)));
    targetCamX = (minX + maxX) / 2 + (selectedId ? 150 / zoom : 0);
    targetCamY = (minY + maxY) / 2;
    targetCamZoom = zoom;
  }

  function flyToNode(n: GraphNode) {
    targetCamX = n.x + (selectedId ? 120 / Math.max(0.6, camZoom) : 0);
    targetCamY = n.y;
    targetCamZoom = Math.max(camZoom, 0.95);
  }

  function screenToWorld(sx: number, sy: number) {
    return {
      x: (sx - width / 2) / camZoom + camX,
      y: (sy - height / 2) / camZoom + camY,
    };
  }

  function hitTest(sx: number, sy: number): GraphNode | null {
    const { x, y } = screenToWorld(sx, sy);
    const { visNodes } = getVisibleGraph();
    for (let i = visNodes.length - 1; i >= 0; i -= 1) {
      const n = visNodes[i];
      const hitR = (n.radius + 8) / Math.max(0.6, Math.min(1.2, camZoom));
      if (Math.hypot(x - n.x, y - n.y) <= hitR) return n;
    }
    return null;
  }

  function getNeighborSet(centerId: string | null, visEdges: GraphEdge[]): Set<string> {
    const set = new Set<string>();
    if (!centerId) return set;
    set.add(centerId);
    for (const e of visEdges) {
      if (e.source === centerId) set.add(e.target);
      if (e.target === centerId) set.add(e.source);
    }
    // Walk up tree ancestors to root
    let cur = nodeMap.get(centerId);
    while (cur?.parentId) {
      set.add(cur.parentId);
      cur = nodeMap.get(cur.parentId);
    }
    return set;
  }

  function renderFrame(nowMs: number) {
    if (!isActive || document.hidden) {
      rafId = null;
      return;
    }
    rafId = requestAnimationFrame(renderFrame);
    if (!ctx) return;

    const dark = isDarkTheme();
    const reduced = prefersReducedMotion();
    const tSec = nowMs * 0.001;
    const { visNodes, visEdges } = getVisibleGraph();

    // Smooth camera interpolation
    if (targetCamX !== null && targetCamY !== null && targetCamZoom !== null) {
      camX += (targetCamX - camX) * 0.14;
      camY += (targetCamY - camY) * 0.14;
      camZoom += (targetCamZoom - camZoom) * 0.14;
      if (
        Math.abs(targetCamX - camX) < 0.4 &&
        Math.abs(targetCamY - camY) < 0.4 &&
        Math.abs(targetCamZoom - camZoom) < 0.004
      ) {
        camX = targetCamX;
        camY = targetCamY;
        camZoom = targetCamZoom;
        targetCamX = null;
        targetCamY = null;
        targetCamZoom = null;
      }
    }

    // Node position interpolation / physics
    if (topology === 'force') {
      stepForcePhysics(visNodes, visEdges);
    } else {
      for (const n of visNodes) {
        if (n === draggedNode) continue;
        n.x += (n.tx - n.x) * 0.16;
        n.y += (n.ty - n.y) * 0.16;
      }
    }

    // Colors
    const bg = dark ? '#090b10' : '#f7f8fb';
    const dotColor = dark ? 'rgba(148, 163, 184, 0.11)' : 'rgba(15, 23, 42, 0.065)';
    const textPrimary = dark ? '#eef2f8' : '#0f172a';
    const textMuted = dark ? '#94a3b8' : '#475569';
    const labelBg = dark ? 'rgba(9, 11, 16, 0.76)' : 'rgba(255, 255, 255, 0.84)';

    const colRoot = dark ? '#6384ff' : '#3b5bdb';
    const colFolder = dark ? '#64748b' : '#64748b';
    const colStable = dark ? '#7c8ba1' : '#64748b';
    const colAdd = dark ? '#34d399' : '#059669';
    const colMod = dark ? '#fbbf24' : '#d97706';
    const colDel = dark ? '#fb7185' : '#dc2626';
    const colProp = dark ? '#a78bfa' : '#7c3aed';
    const colKw = dark ? '#38bdf8' : '#0284c7';

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // Subtle spatial dot matrix background
    const gridSpacing = 28 * camZoom;
    if (gridSpacing >= 12) {
      const offX = ((width / 2 - camX * camZoom) % gridSpacing + gridSpacing) % gridSpacing;
      const offY = ((height / 2 - camY * camZoom) % gridSpacing + gridSpacing) % gridSpacing;
      ctx.fillStyle = dotColor;
      for (let gx = offX; gx < width; gx += gridSpacing) {
        for (let gy = offY; gy < height; gy += gridSpacing) {
          ctx.fillRect(gx - 0.75, gy - 0.75, 1.5, 1.5);
        }
      }
    }

    // Apply world transform
    ctx.translate(width / 2, height / 2);
    ctx.scale(camZoom, camZoom);
    ctx.translate(-camX, -camY);

    const focusId = hoveredId || selectedId;
    const focusSet = getNeighborSet(focusId, visEdges);
    const searchLower = searchQuery.trim().toLowerCase();
    const viewPad = 140 / camZoom;
    const minWX = camX - width / (2 * camZoom) - viewPad;
    const maxWX = camX + width / (2 * camZoom) + viewPad;
    const minWY = camY - height / (2 * camZoom) - viewPad;
    const maxWY = camY + height / (2 * camZoom) + viewPad;
    const inView = (px: number, py: number) => px >= minWX && px <= maxWX && py >= minWY && py <= maxWY;

    // 1. Draw Edges
    for (const e of visEdges) {
      const s = nodeMap.get(e.source);
      const t = nodeMap.get(e.target);
      if (!s || !t) continue;
      if (!inView(s.x, s.y) && !inView(t.x, t.y)) continue;

      const isFocusEdge = focusId ? focusSet.has(s.id) && focusSet.has(t.id) : false;
      const dim = focusId && !isFocusEdge;
      const mutT = getEffectiveMutation(t);

      ctx.save();
      ctx.beginPath();

      if (e.kind === 'tree' && topology === 'canopy') {
        const dx = (t.x - s.x) * 0.52;
        ctx.moveTo(s.x, s.y);
        ctx.bezierCurveTo(s.x + dx, s.y, t.x - dx, t.y, t.x, t.y);
      } else if (e.kind === 'keyword' || e.kind === 'wikilink') {
        const mx = (s.x + t.x) / 2;
        const my = (s.y + t.y) / 2 - (e.kind === 'wikilink' ? 28 : 18);
        ctx.moveTo(s.x, s.y);
        ctx.quadraticCurveTo(mx, my, t.x, t.y);
      } else {
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(t.x, t.y);
      }

      if (e.kind === 'keyword') {
        ctx.strokeStyle = isFocusEdge
          ? colKw
          : dark
            ? 'rgba(56, 189, 248, 0.14)'
            : 'rgba(2, 132, 199, 0.14)';
        ctx.lineWidth = isFocusEdge ? 1.5 : 0.8;
      } else if (e.kind === 'wikilink') {
        ctx.strokeStyle = isFocusEdge
          ? colRoot
          : dark
            ? 'rgba(99, 132, 255, 0.25)'
            : 'rgba(59, 91, 219, 0.22)';
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = isFocusEdge ? 1.6 : 1;
      } else {
        // Tree branch colored by target mutation
        let stroke = dark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(15, 23, 42, 0.14)';
        if (mutT === 'added') stroke = dark ? 'rgba(52, 211, 153, 0.52)' : 'rgba(5, 150, 105, 0.45)';
        else if (mutT === 'modified') stroke = dark ? 'rgba(251, 191, 36, 0.48)' : 'rgba(217, 119, 6, 0.45)';
        else if (mutT === 'deleted') {
          stroke = dark ? 'rgba(251, 113, 133, 0.42)' : 'rgba(220, 38, 38, 0.38)';
          ctx.setLineDash([4, 4]);
        }
        ctx.strokeStyle = stroke;
        ctx.lineWidth = isFocusEdge ? 2.1 : mutT !== 'stable' ? 1.55 : 1.1;
      }

      if (dim) ctx.globalAlpha = 0.16;
      ctx.stroke();

      // Animated energy pulse gliding along added/modified tree branches
      if (!reduced && !dim && e.kind === 'tree' && (mutT === 'added' || mutT === 'modified')) {
        const phase = (tSec * (mutT === 'added' ? 0.55 : 0.38) + (t.x + t.y) * 0.001) % 1;
        let px = s.x + (t.x - s.x) * phase;
        let py = s.y + (t.y - s.y) * phase;
        if (topology === 'canopy') {
          const dx = (t.x - s.x) * 0.52;
          const u = 1 - phase;
          px =
            u * u * u * s.x +
            3 * u * u * phase * (s.x + dx) +
            3 * u * phase * phase * (t.x - dx) +
            phase * phase * phase * t.x;
          py =
            u * u * u * s.y +
            3 * u * u * phase * s.y +
            3 * u * phase * phase * t.y +
            phase * phase * phase * t.y;
        }
        ctx.beginPath();
        ctx.arc(px, py, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = mutT === 'added' ? colAdd : colMod;
        ctx.fill();
      }

      ctx.restore();
    }

    // 2. Draw Nodes
    for (const n of visNodes) {
      if (!inView(n.x, n.y)) continue;
      const mut = getEffectiveMutation(n);
      const isSelected = n.id === selectedId;
      const isHovered = n.id === hoveredId;
      const isFocus = focusId ? focusSet.has(n.id) : true;
      const isSearchMatch = searchLower ? n.label.toLowerCase().includes(searchLower) || n.relPath.toLowerCase().includes(searchLower) : false;
      const dim = (focusId && !isFocus && !isSearchMatch) || (searchLower && !isSearchMatch && !isSelected);

      let coreColor = colStable;
      if (n.kind === 'root') coreColor = colRoot;
      else if (n.kind === 'keyword') coreColor = colKw;
      else if (n.kind === 'folder') {
        if (n.hasAdded) coreColor = colAdd;
        else if (n.hasModified) coreColor = colMod;
        else if (n.hasDeleted) coreColor = colDel;
        else coreColor = colFolder;
      } else {
        if (mut === 'added') coreColor = colAdd;
        else if (mut === 'modified') coreColor = colMod;
        else if (mut === 'deleted') coreColor = colDel;
      }

      ctx.save();
      if (dim) ctx.globalAlpha = 0.2;

      // Ambient glow / mutation ripple
      if (!reduced && (mut === 'added' || mut === 'modified' || n.kind === 'root' || isSelected || isSearchMatch)) {
        const pulse = (Math.sin(tSec * 3.2 + n.x * 0.02) + 1) * 0.5;
        if (mut === 'added') {
          const ripplePhase = (tSec * 0.7 + n.y * 0.01) % 1;
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius + 3 + ripplePhase * 12, 0, Math.PI * 2);
          ctx.strokeStyle = colAdd;
          ctx.globalAlpha *= (1 - ripplePhase) * 0.55;
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.globalAlpha = dim ? 0.2 : 1;
        } else if (mut === 'modified') {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius + 4 + pulse * 3, 0, Math.PI * 2);
          ctx.strokeStyle = colMod;
          ctx.globalAlpha *= 0.35 + pulse * 0.25;
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.globalAlpha = dim ? 0.2 : 1;
        }
      }

      // L0 Core outer precision ring
      if (n.isL0) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + 4, 0, Math.PI * 2);
        ctx.strokeStyle = colRoot;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      // Pending proposal violet rotating arc
      if ((n.proposals || 0) > 0 && n.kind === 'file') {
        const rot = reduced ? 0 : tSec * 1.4;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + 5.5, rot, rot + Math.PI * 1.2);
        ctx.strokeStyle = colProp;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Selection ring
      if (isSelected || isHovered || isSearchMatch) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + 5, 0, Math.PI * 2);
        ctx.strokeStyle = isSearchMatch && !isSelected ? colKw : textPrimary;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      // Node shape
      if (n.kind === 'keyword') {
        // Diamond shape for keyword concept nodes
        const r = n.radius;
        ctx.beginPath();
        ctx.moveTo(n.x, n.y - r);
        ctx.lineTo(n.x + r, n.y);
        ctx.lineTo(n.x, n.y + r);
        ctx.lineTo(n.x - r, n.y);
        ctx.closePath();
        ctx.fillStyle = dark ? 'rgba(56, 189, 248, 0.22)' : 'rgba(2, 132, 199, 0.14)';
        ctx.fill();
        ctx.strokeStyle = colKw;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (mut === 'deleted') {
        // Ghost dashed node for deleted memories
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.fillStyle = dark ? 'rgba(251, 113, 133, 0.14)' : 'rgba(220, 38, 38, 0.08)';
        ctx.fill();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = colDel;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.fillStyle = coreColor;
        ctx.fill();
        if (n.kind === 'root' || n.kind === 'folder') {
          ctx.strokeStyle = dark ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.85)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }

      // Labels (adaptive density by zoom)
      const showLabel =
        n.kind === 'root' ||
        n.kind === 'folder' ||
        n.kind === 'keyword' ||
        mut !== 'stable' ||
        isSelected ||
        isHovered ||
        isSearchMatch ||
        camZoom >= 0.72;

      if (showLabel) {
        const fontSize = n.kind === 'root' ? 13 : n.kind === 'folder' ? 11.5 : 10.5;
        ctx.font = `${n.kind === 'root' || isSelected ? '600' : '500'} ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
        const prefix =
          n.kind === 'keyword'
            ? '# '
            : mut === 'added'
              ? '+ '
              : mut === 'modified'
                ? '~ '
                : mut === 'deleted'
                  ? '− '
                  : '';
        const text = `${prefix}${n.label}`;
        const lx = n.x + n.radius + 6;
        const ly = n.y + 3.5;

        if (isSelected || isHovered || n.kind === 'root') {
          const tw = ctx.measureText(text).width;
          ctx.fillStyle = labelBg;
          ctx.fillRect(lx - 3, n.y - fontSize * 0.65, tw + 6, fontSize * 1.3);
        }

        ctx.fillStyle = mut === 'deleted' ? colDel : n.kind === 'file' && mut === 'stable' ? textMuted : textPrimary;
        ctx.fillText(text, lx, ly);
      }

      ctx.restore();
    }

    ctx.restore();
  }

  function ensureAnimLoop() {
    if (isActive && !document.hidden && rafId === null) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function applySnapshotIndex(idx: number) {
    activeSnapIdx = idx;
    snapshotOpByPath.clear();
    if (idx >= 0 && idx < snapshots.length) {
      for (const ev of snapshots[idx].events) {
        snapshotOpByPath.set(ev.relPath, ev.op);
      }
    }
    renderDock();
    if (selectedId) {
      const node = nodeMap.get(selectedId);
      if (node && node.kind === 'file') {
        const hash = idx >= 0 && idx < snapshots.length ? snapshots[idx].hash : '';
        void loadNodeDiff(node.relPath, hash);
      }
      renderInspector();
    }
  }

  function togglePlayback() {
    if (isPlaying) {
      isPlaying = false;
      if (playTimer !== null) {
        window.clearInterval(playTimer);
        playTimer = null;
      }
      renderDock();
      return;
    }
    if (snapshots.length === 0) return;
    isPlaying = true;
    if (activeSnapIdx < 0 || activeSnapIdx >= snapshots.length - 1) {
      applySnapshotIndex(0);
    }
    playTimer = window.setInterval(() => {
      if (activeSnapIdx < snapshots.length - 1) {
        applySnapshotIndex(activeSnapIdx + 1);
      } else {
        isPlaying = false;
        if (playTimer !== null) {
          window.clearInterval(playTimer);
          playTimer = null;
        }
        applySnapshotIndex(-1);
      }
    }, 1150);
    renderDock();
  }

  async function loadNodeDiff(relPath: string, commitHash = '') {
    diffLoading = true;
    diffCommitHash = commitHash;
    activeDiff = null;
    renderInspector();
    try {
      const res = await cb.callTool('ui_get_node_diff', { relPath, commitHash });
      activeDiff = res as unknown as NodeDiffData;
    } catch (err) {
      activeDiff = {
        relPath,
        commitHash,
        status: 'error',
        existsOnDisk: false,
        lines: [{ type: 'del', text: `Failed to load diff: ${(err as Error).message}` }],
        insertions: 0,
        deletions: 0,
        truncated: false,
      };
    } finally {
      diffLoading = false;
      renderInspector();
    }
  }

  function selectNode(node: GraphNode | null) {
    selectedId = node ? node.id : null;
    activeDiff = null;
    diffCommitHash = '';
    if (node && node.kind === 'file') {
      const hash = activeSnapIdx >= 0 && activeSnapIdx < snapshots.length ? snapshots[activeSnapIdx].hash : '';
      void loadNodeDiff(node.relPath, hash);
    }
    renderInspector();
  }

  function renderHudTop() {
    if (!hudTopEl) return;
    hudTopEl.innerHTML = `
      <div class="mv-graph-glass mv-graph-hud-group">
        <button class="mv-graph-pill ${topology === 'canopy' ? 'active' : ''}" data-topo="canopy" title="Growth Tree">${ICONS.canopy} Tree</button>
        <button class="mv-graph-pill ${topology === 'radial' ? 'active' : ''}" data-topo="radial" title="Neural Radial">${ICONS.radial} Radial</button>
        <button class="mv-graph-pill ${topology === 'force' ? 'active' : ''}" data-topo="force" title="Obsidian Graph">${ICONS.network} Graph</button>
      </div>

      <div class="mv-graph-glass mv-graph-hud-group">
        <button class="mv-graph-pill ${filterMode === 'all' ? 'active' : ''}" data-filter="all">All <span class="mv-num">${stats.totalFiles}</span></button>
        <button class="mv-graph-pill add ${filterMode === 'added' ? 'active' : ''}" data-filter="added">+ Added <span class="mv-num">${stats.added}</span></button>
        <button class="mv-graph-pill mod ${filterMode === 'modified' ? 'active' : ''}" data-filter="modified">~ Modified <span class="mv-num">${stats.modified}</span></button>
        <button class="mv-graph-pill del ${filterMode === 'deleted' ? 'active' : ''}" data-filter="deleted">− Deleted <span class="mv-num">${stats.deleted}</span></button>
        ${
          stats.proposals > 0
            ? `<button class="mv-graph-pill prop ${filterMode === 'proposals' ? 'active' : ''}" data-filter="proposals">✦ Proposals <span class="mv-num">${stats.proposals}</span></button>`
            : ''
        }
      </div>

      <div class="mv-graph-glass mv-graph-hud-group">
        <button class="mv-graph-pill ${showKeywords ? 'active' : ''}" id="gt-toggle-kw" title="Toggle Keyword Nodes">${ICONS.hash} Keywords</button>
        <button class="mv-graph-pill ${prunedOnly ? 'active' : ''}" id="gt-toggle-pruned" title="Show only changed memories">${ICONS.sparkle} Changed</button>
      </div>

      <div class="mv-graph-glass mv-graph-hud-right">
        <input class="mv-graph-search" id="gt-search" value="${esc(searchQuery)}" placeholder="Locate node or #keyword..." />
        ${infoTipHtml('tip-graph-legend', 'Graph Legend & Controls', '+ Emerald: Added · ~ Amber: Modified · − Rose: Deleted · ✦ Violet: Proposal · Cobalt ring: L0 Core · Diamond: #Keyword. Drag canvas/nodes, scroll to zoom, double-click note to open.')}
        <button class="mv-icon-btn" id="gt-zoom-in" title="Zoom In">${ICONS.zoomIn}</button>
        <button class="mv-icon-btn" id="gt-zoom-out" title="Zoom Out">${ICONS.zoomOut}</button>
        <button class="mv-icon-btn" id="gt-fit" title="Fit to Screen">${ICONS.fit}</button>
        <button class="mv-icon-btn" id="gt-refresh" title="Refresh Graph">${ICONS.refresh}</button>
      </div>
      ${
        !gitAvailable && !gitNoticeDismissed
          ? `<div class="mv-graph-notice" id="gt-git-notice">
              <span>Git not detected — showing structure &amp; keywords only. Run <code>git init</code> in your vault to unlock mutation tracking &amp; timeline replay.</span>
              <button class="mv-icon-btn" id="gt-git-dismiss" aria-label="Dismiss">${ICONS.close}</button>
            </div>`
          : ''
      }
    `;

    hudTopEl.querySelectorAll('[data-topo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        topology = btn.getAttribute('data-topo') as TopologyMode;
        computeLayoutTargets();
        fitToScreen();
        renderHudTop();
      });
    });

    hudTopEl.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        filterMode = btn.getAttribute('data-filter') as MutationFilter;
        computeLayoutTargets();
        renderHudTop();
      });
    });

    hudTopEl.querySelector('#gt-toggle-kw')?.addEventListener('click', () => {
      showKeywords = !showKeywords;
      computeLayoutTargets();
      renderHudTop();
    });
    hudTopEl.querySelector('#gt-toggle-pruned')?.addEventListener('click', () => {
      prunedOnly = !prunedOnly;
      computeLayoutTargets();
      renderHudTop();
    });

    const sInput = hudTopEl.querySelector('#gt-search') as HTMLInputElement | null;
    sInput?.addEventListener('input', () => {
      searchQuery = sInput.value;
    });
    sInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const q = sInput.value.trim().toLowerCase();
        if (!q) return;
        const hit = rawNodes.find(
          (n) => isNodeVisible(n) && (n.label.toLowerCase().includes(q) || n.relPath.toLowerCase().includes(q))
        );
        if (hit) {
          selectNode(hit);
          flyToNode(hit);
        }
      }
    });

    hudTopEl.querySelector('#gt-zoom-in')?.addEventListener('click', () => {
      targetCamX = camX;
      targetCamY = camY;
      targetCamZoom = Math.min(2.6, camZoom * 1.25);
    });
    hudTopEl.querySelector('#gt-zoom-out')?.addEventListener('click', () => {
      targetCamX = camX;
      targetCamY = camY;
      targetCamZoom = Math.max(0.22, camZoom * 0.8);
    });
    hudTopEl.querySelector('#gt-fit')?.addEventListener('click', fitToScreen);
    hudTopEl.querySelector('#gt-refresh')?.addEventListener('click', () => void refresh(false));
    hudTopEl.querySelector('#gt-git-dismiss')?.addEventListener('click', () => {
      gitNoticeDismissed = true;
      renderHudTop();
    });
  }

  function renderDock() {
    if (!dockEl) return;
    if (snapshots.length === 0) {
      dockEl.style.display = 'none';
      return;
    }
    dockEl.style.display = 'flex';

    const curIdx = activeSnapIdx < 0 ? snapshots.length : activeSnapIdx;
    const snap = activeSnapIdx >= 0 && activeSnapIdx < snapshots.length ? snapshots[activeSnapIdx] : null;
    const labelText = snap ? `${formatShortTime(snap.timestamp)} · ${snap.label}` : 'Live Vault State';
    const counts = snap
      ? snap.counts
      : { added: stats.added, modified: stats.modified, deleted: stats.deleted };

    dockEl.innerHTML = `
      <button class="mv-btn sm ${isPlaying ? 'primary' : ''}" id="gt-play-btn" title="Replay Memory Evolution">
        ${isPlaying ? ICONS.pause : ICONS.play} ${isPlaying ? 'Pause' : 'Replay'}
      </button>
      <div class="mv-graph-dock-meta">
        <span class="mv-graph-dock-title" title="${esc(labelText)}">${esc(labelText)}</span>
        <span class="mv-num" style="font-size:11.5px;color:var(--fg-3);">
          <span style="color:var(--mut-add);">+${counts.added}</span>
          <span style="color:var(--mut-mod);margin-left:5px;">~${counts.modified}</span>
          <span style="color:var(--mut-del);margin-left:5px;">−${counts.deleted}</span>
        </span>
      </div>
      <input type="range" class="mv-graph-slider" id="gt-scrubber" min="0" max="${snapshots.length}" value="${curIdx}" />
      <button class="mv-graph-pill ${activeSnapIdx < 0 ? 'active' : ''}" id="gt-live-btn">Live</button>
    `;

    dockEl.querySelector('#gt-play-btn')?.addEventListener('click', togglePlayback);
    dockEl.querySelector('#gt-live-btn')?.addEventListener('click', () => {
      if (isPlaying) togglePlayback();
      applySnapshotIndex(-1);
    });
    const slider = dockEl.querySelector('#gt-scrubber') as HTMLInputElement | null;
    slider?.addEventListener('input', () => {
      if (isPlaying) togglePlayback();
      const v = Number(slider.value);
      applySnapshotIndex(v >= snapshots.length ? -1 : v);
    });
  }

  function renderInspector() {
    if (!inspectorEl) return;
    const node = selectedId ? nodeMap.get(selectedId) || null : null;
    if (!node) {
      inspectorEl.classList.remove('is-open');
      inspectorEl.innerHTML = '';
      return;
    }

    inspectorEl.classList.add('is-open');
    const mut = getEffectiveMutation(node);
    const mutBadge =
      mut === 'added'
        ? '<span class="mv-pill ok">+ Added</span>'
        : mut === 'modified'
          ? '<span class="mv-pill warn">~ Modified</span>'
          : mut === 'deleted'
            ? '<span class="mv-pill draft">− Deleted</span>'
            : '<span class="mv-pill">Stable</span>';

    // Connected nodes (keywords, wikilinks, children)
    const connectedIds = new Set<string>();
    for (const e of rawEdges) {
      if (e.source === node.id) connectedIds.add(e.target);
      else if (e.target === node.id) connectedIds.add(e.source);
    }
    const connected = Array.from(connectedIds)
      .map((id) => nodeMap.get(id))
      .filter((n): n is GraphNode => Boolean(n) && n.id !== 'root')
      .slice(0, 18);

    inspectorEl.innerHTML = `
      <div class="mv-graph-ins-head">
        <div style="min-width:0;flex:1;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <button class="mv-btn sm mv-mobile-only" id="gi-back">← Back</button>
            <strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(node.label)}</strong>
            ${node.kind === 'file' ? mutBadge : ''}
            ${node.isL0 ? '<span class="mv-pill l0">L0</span>' : ''}
            ${(node.proposals || 0) > 0 ? `<span class="mv-pill prop">✦ ${node.proposals}</span>` : ''}
          </div>
          ${node.relPath ? `<div class="mv-graph-ins-path" title="${esc(node.relPath)}">${esc(node.relPath)}</div>` : ''}
        </div>
        <button class="mv-icon-btn" id="gi-close" aria-label="Close inspector">${ICONS.close}</button>
      </div>

      <div class="mv-graph-ins-body">
        ${
          node.kind === 'file'
            ? `
          <div class="mv-graph-ins-actions">
            ${
              node.existsOnDisk !== false
                ? `<button class="mv-btn sm primary" id="gi-open">${ICONS.arrowUpRight} Open in Notes</button>`
                : `<span class="mv-pill draft">${ICONS.ghost} Removed from disk</span>`
            }
            ${(node.proposals || 0) > 0 ? `<button class="mv-btn sm" id="gi-inbox">Review Proposal</button>` : ''}
            <button class="mv-btn sm" id="gi-center">Center</button>
          </div>
          <div class="mv-graph-ins-stats">
            <span>Lines: <strong class="mv-num">${node.lineCount ?? 0}</strong></span>
            <span style="color:var(--mut-add);">+${node.insertions ?? 0}</span>
            <span style="color:var(--mut-del);">−${node.deletions ?? 0}</span>
            <span>Zone: <strong>${esc(node.zone)}</strong></span>
          </div>

          <div class="mv-graph-ins-sec">
            <div class="mv-graph-ins-label">
              <span>${diffCommitHash ? `Commit ${esc(diffCommitHash.slice(0, 7))}` : 'Mutation Diff / Preview'}</span>
              ${diffCommitHash ? `<button class="mv-icon-btn" id="gi-live-diff" style="font-size:11px;">Live</button>` : ''}
            </div>
            <div class="mv-graph-diff-box">
              ${
                diffLoading
                  ? '<div style="padding:10px;color:var(--fg-3);">Loading diff...</div>'
                  : !activeDiff || activeDiff.lines.length === 0
                    ? '<div style="padding:10px;color:var(--fg-3);">No line diff available.</div>'
                    : activeDiff.lines
                        .map(
                          (l) =>
                            `<div class="mv-diff-line ${l.type}">${esc(l.text || ' ')}</div>`
                        )
                        .join('')
              }
            </div>
          </div>
        `
            : `
          <div class="mv-graph-ins-actions">
            <button class="mv-btn sm" id="gi-center">Center</button>
          </div>
        `
        }

        ${
          connected.length > 0
            ? `
          <div class="mv-graph-ins-sec">
            <div class="mv-graph-ins-label"><span>Connected Nodes (${connected.length})</span></div>
            <div class="mv-graph-chips">
              ${connected
                .map(
                  (cn) =>
                    `<button class="mv-graph-chip ${cn.kind}" data-jump="${esc(cn.id)}">${cn.kind === 'keyword' ? '#' : ''}${esc(cn.label)}</button>`
                )
                .join('')}
            </div>
          </div>
        `
            : ''
        }

        ${
          node.history && node.history.length > 0
            ? `
          <div class="mv-graph-ins-sec">
            <div class="mv-graph-ins-label"><span>Evolution History</span></div>
            <div class="mv-graph-hist-list">
              ${node.history
                .map(
                  (h) => `
                <button class="mv-graph-hist-row ${diffCommitHash === h.hash ? 'active' : ''}" data-commit="${esc(h.hash)}">
                  <span class="mv-mut-dot ${h.op}"></span>
                  <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(h.label)}</span>
                  <span class="mv-num" style="color:var(--fg-3);font-size:11px;">${formatShortTime(h.timestamp)}</span>
                </button>
              `
                )
                .join('')}
            </div>
          </div>
        `
            : ''
        }
      </div>
    `;

    inspectorEl.querySelector('#gi-close')?.addEventListener('click', () => selectNode(null));
    inspectorEl.querySelector('#gi-back')?.addEventListener('click', () => selectNode(null));
    inspectorEl.querySelector('#gi-open')?.addEventListener('click', () => cb.openFile(node.relPath));
    inspectorEl.querySelector('#gi-inbox')?.addEventListener('click', () => cb.openInbox());
    inspectorEl.querySelector('#gi-center')?.addEventListener('click', () => flyToNode(node));
    inspectorEl.querySelector('#gi-live-diff')?.addEventListener('click', () => void loadNodeDiff(node.relPath, ''));

    inspectorEl.querySelectorAll('[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = nodeMap.get(btn.getAttribute('data-jump') || '');
        if (target) {
          selectNode(target);
          flyToNode(target);
        }
      });
    });

    inspectorEl.querySelectorAll('[data-commit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hash = btn.getAttribute('data-commit') || '';
        if (hash && node.relPath) void loadNodeDiff(node.relPath, hash);
      });
    });
  }

  function updateTooltip(sx: number, sy: number, node: GraphNode | null) {
    if (!tooltipEl) return;
    if (!node) {
      tooltipEl.style.display = 'none';
      return;
    }
    const mut = getEffectiveMutation(node);
    const mutTag =
      mut === 'added' ? '+ Added' : mut === 'modified' ? '~ Modified' : mut === 'deleted' ? '− Deleted' : '';
    tooltipEl.style.display = 'block';
    tooltipEl.style.left = `${Math.min(width - 220, sx + 14)}px`;
    tooltipEl.style.top = `${Math.max(58, sy - 10)}px`;
    tooltipEl.innerHTML = `
      <div style="font-weight:600;">${node.kind === 'keyword' ? '#' : ''}${esc(node.label)}</div>
      ${node.relPath ? `<div style="font-size:11px;color:var(--fg-3);font-family:var(--mono);">${esc(node.relPath)}</div>` : ''}
      ${mutTag ? `<div style="font-size:11px;margin-top:2px;">${mutTag}</div>` : ''}
    `;
  }

  function mount() {
    container.innerHTML = `
      <div class="mv-graph-stage">
        <canvas class="mv-graph-canvas"></canvas>
        <div class="mv-graph-hud-top"></div>
        <div class="mv-graph-dock"></div>
        <aside class="mv-graph-inspector"></aside>
        <div class="mv-graph-tooltip" style="display:none;"></div>
      </div>
    `;

    canvas = container.querySelector('.mv-graph-canvas') as HTMLCanvasElement;
    ctx = canvas.getContext('2d');
    hudTopEl = container.querySelector('.mv-graph-hud-top') as HTMLElement;
    dockEl = container.querySelector('.mv-graph-dock') as HTMLElement;
    inspectorEl = container.querySelector('.mv-graph-inspector') as HTMLElement;
    tooltipEl = container.querySelector('.mv-graph-tooltip') as HTMLElement;

    const handleResize = () => {
      if (!canvas) return;
      const rect = container.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      width = rect.width;
      height = rect.height;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    };

    resizeObs = new ResizeObserver(handleResize);
    resizeObs.observe(container);
    handleResize();

    canvas.addEventListener('pointerdown', (e) => {
      const rect = canvas!.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      lastPtrX = sx;
      lastPtrY = sy;
      dragMoved = false;
      targetCamX = null;
      targetCamY = null;
      targetCamZoom = null;

      const hit = hitTest(sx, sy);
      if (hit) {
        draggedNode = hit;
      } else {
        draggingCanvas = true;
      }
      canvas!.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas!.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const dx = sx - lastPtrX;
      const dy = sy - lastPtrY;
      lastPtrX = sx;
      lastPtrY = sy;

      if (Math.hypot(dx, dy) > 1.5) dragMoved = true;

      if (draggedNode) {
        draggedNode.x += dx / camZoom;
        draggedNode.y += dy / camZoom;
        draggedNode.tx = draggedNode.x;
        draggedNode.ty = draggedNode.y;
        draggedNode.vx = 0;
        draggedNode.vy = 0;
        updateTooltip(sx, sy, null);
        return;
      }

      if (draggingCanvas) {
        camX -= dx / camZoom;
        camY -= dy / camZoom;
        updateTooltip(sx, sy, null);
        return;
      }

      const hit = hitTest(sx, sy);
      hoveredId = hit ? hit.id : null;
      canvas!.style.cursor = hit ? 'pointer' : 'grab';
      updateTooltip(sx, sy, hit);
    });

    canvas.addEventListener('pointerup', (e) => {
      const rect = canvas!.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (!dragMoved) {
        const hit = hitTest(sx, sy);
        selectNode(hit);
      }
      draggedNode = null;
      draggingCanvas = false;
      try {
        canvas!.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    });

    canvas.addEventListener('dblclick', (e) => {
      const rect = canvas!.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (hit && hit.kind === 'file' && hit.existsOnDisk !== false) {
        cb.openFile(hit.relPath);
      }
    });

    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = canvas!.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const before = screenToWorld(sx, sy);
        const factor = e.deltaY < 0 ? 1.1 : 0.9;
        camZoom = Math.max(0.22, Math.min(2.6, camZoom * factor));
        const after = screenToWorld(sx, sy);
        camX += before.x - after.x;
        camY += before.y - after.y;
        targetCamX = null;
        targetCamY = null;
        targetCamZoom = null;
      },
      { passive: false }
    );

    window.addEventListener('keydown', (e) => {
      if (isActive && e.key === 'Escape' && selectedId) {
        selectNode(null);
      }
    });

    renderHudTop();
    renderDock();
  }

  async function refresh(silent = false) {
    if (loading) return;
    loading = true;
    try {
      const res = await cb.callTool('ui_get_memory_graph', { maxCommits: 16 });
      gitAvailable = res.gitAvailable !== false;
      const prevPos = new Map<string, { x: number; y: number }>();
      for (const n of rawNodes) prevPos.set(n.id, { x: n.x, y: n.y });

      stats = (res.stats as GraphStats) || stats;
      snapshots = (res.snapshots as GraphSnapshot[]) || [];
      rawEdges = (res.edges as GraphEdge[]) || [];
      const incomingNodes = (res.nodes as Omit<GraphNode, 'x' | 'y' | 'tx' | 'ty' | 'vx' | 'vy' | 'radius'>[]) || [];

      rawNodes = incomingNodes.map((n) => {
        const old = prevPos.get(n.id);
        const radius =
          n.kind === 'root'
            ? 14
            : n.kind === 'folder'
              ? 8
              : n.kind === 'keyword'
                ? Math.min(10, 5.5 + (n.count || 1) * 0.4)
                : n.isL0
                  ? 7.5
                  : n.mutation !== 'stable'
                    ? 6.5
                    : 5;
        return {
          ...n,
          x: old?.x ?? 0,
          y: old?.y ?? 0,
          tx: 0,
          ty: 0,
          vx: 0,
          vy: 0,
          radius,
        };
      });

      nodeMap = new Map(rawNodes.map((n) => [n.id, n]));
      computeLayoutTargets();

      if (!loadedOnce) {
        for (const n of rawNodes) {
          n.x = n.tx;
          n.y = n.ty;
        }
        fitToScreen();
      }
      loadedOnce = true;

      cb.onMutationBadge?.({
        added: stats.added,
        modified: stats.modified,
        deleted: stats.deleted,
        proposals: stats.proposals,
      });

      renderHudTop();
      renderDock();
      if (pendingFocusPath) {
        const hit = nodeMap.get(`file:${pendingFocusPath}`);
        pendingFocusPath = '';
        if (hit) {
          selectNode(hit);
          flyToNode(hit);
        }
      } else if (selectedId) {
        renderInspector();
      }
      if (!silent) cb.toast(`Memory Tree synced (${stats.totalFiles} notes)`);
    } catch (err) {
      if (!silent) cb.toast(`Graph error: ${(err as Error).message}`);
    } finally {
      loading = false;
    }
  }

  mount();

  return {
    setActive(active: boolean) {
      isActive = active;
      if (active) {
        if (!loadedOnce) {
          void refresh(true);
        } else {
          computeLayoutTargets();
        }
        ensureAnimLoop();
      } else if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    },
    refresh,
    focusPath(relPath: string) {
      const target = nodeMap.get(`file:${relPath}`);
      if (target) {
        selectNode(target);
        flyToNode(target);
      } else {
        pendingFocusPath = relPath;
      }
    },
    destroy() {
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (playTimer !== null) clearInterval(playTimer);
      resizeObs?.disconnect();
    },
  };
}
