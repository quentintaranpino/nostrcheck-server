/**
 * The network behind the title of the home: the visitor's key and the servers it
 * reaches, this one the nearest. The same for a site on every load, so it is worked
 * out once: placing the points takes the server tens of milliseconds.
 * components/home-mesh.ejs draws it.
 */
interface Point { x: number; y: number }

interface MeshNode extends Point {
	op: number;
	i: number;
	// A server the key reaches: what it speaks, and where its label goes.
	type?: string;
	proto?: string;
	lx?: number;
	ly?: number;
	anchor?: string;
}

interface MeshStrand { d: string; line: string; i: number }

// A dot that crosses a line now and then. own: on the strands of this server.
interface MeshSignal { d: string; line?: string; dur: string; begin: string; own: boolean }

interface MeshService { key: string; proto: string }

interface Mesh { COL: number; M: number; W: number; H: number; key: Point; nodes: MeshNode[]; edges: [MeshNode, MeshNode][]; hubNode: MeshNode; reach: MeshNode[]; strands: MeshStrand[]; signals: MeshSignal[] }

const drawMesh = (name: string, services: MeshService[]): Mesh => {

	// Seeded PRNG (mulberry32) off the host name.
	let seed = 0;
	for (const ch of name) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
	const rand = () => {
		seed = (seed + 0x6D2B79F5) >>> 0;
		let t = seed;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};

	// The drawing is the page column (COL) plus a margin (M) each side: the
	// network bleeds to both edges of the window and fades there; everything
	// named stays in COL. x runs from -M to COL + M.
	const COL = 1088, M = 520, W = COL + 2 * M, H = 480;
	const key = { x: 810, y: 255 };
	// Behind the hero text the network goes on, faint enough to read over:
	// full from x 660, down to FAINT by x 480 and from there to the left edge.
	const FAINT = 0.2;
	const fadeOf = (p: Point): number => FAINT + (1 - FAINT) * Math.max(0, Math.min(1, (p.x - 480) / 180));
	const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

	const nodes: MeshNode[] = [];
	const keep = (x: number, y: number): void => {
		const node: MeshNode = { x: Math.round(x), y: Math.round(y), op: 0, i: 0 };
		node.op = fadeOf(node);
		if (node.op < 0.12 || dist(node, key) < 66) return;
		if (node.x < -M - 30 || node.x > COL + M + 30 || node.y < -30 || node.y > H + 30) return;
		nodes.push(node);
	};
	// Dart throwing: points no closer than min to each other, evenly spread.
	const poisson = (min: number, tries: number): Point[] => {
		const pts: Point[] = [];
		for (let t = 0; t < tries; t++) {
			const p = { x: -M - 20 + rand() * (W + 40), y: -20 + rand() * (H + 40) };
			if (pts.every(q => dist(p, q) >= min)) pts.push(p);
		}
		return pts;
	};
	const pairs: [MeshNode, MeshNode][] = [];   // [a, b] links proposed by the shape
	const nearest = (list: MeshNode[], k: number, max: number): void => {
		for (const a of list) for (const b of list.filter(b => b !== a).sort((p, q) => dist(a, p) - dist(a, q)).slice(0, k)) {
			if (dist(a, b) <= max) pairs.push([a, b]);
		}
	};

	// Even but organic: no trace of a grid.
	for (const p of poisson(42, 16000)) keep(p.x, p.y);
	nearest(nodes, 3, 95);
	nodes.forEach((nd, i) => nd.i = i);

	const edgeSet = new Map<string, [MeshNode, MeshNode]>();
	for (const [a, b] of pairs) {
		const k = Math.min(a.i, b.i) + '-' + Math.max(a.i, b.i);
		if (a !== b && !edgeSet.has(k)) edgeSet.set(k, [a, b]);
	}
	const edges = [...edgeSet.values()];

	// This server is the instance closest to the key (about 150 px), above
	// it, either side, clear of the text and the edges. Never the middle of
	// anything: the key is.
	const hubScore = (nd: MeshNode): number => Math.abs(dist(nd, key) - 150) + 3 * Math.max(0, 130 - dist(nd, key)) + 2 * Math.max(0, nd.y - key.y + 80) + 4 * Math.max(0, 690 - nd.x) + 4 * Math.max(0, nd.x - (COL - 120)) + 4 * Math.max(0, 110 - nd.y);
	const hubNode = nodes.slice().sort((p, q) => hubScore(p) - hubScore(q))[0];

	// Other servers the key reaches, spread evenly around it.
	const angle = (nd: Point): number => Math.atan2(nd.y - key.y, nd.x - key.x);
	const gap = (nd: Point, target: number): number => Math.abs(Math.atan2(Math.sin(angle(nd) - target), Math.cos(angle(nd) - target)));
	// Other servers sit further out than this one: it is the nearest.
	const hubDist = dist(hubNode, key);
	// Nothing in the box this server's name and protocols take up.
	const underLabel = (nd: Point): boolean => Math.abs(nd.x - hubNode.x) < 150 && nd.y > hubNode.y - 110 && nd.y < hubNode.y + 20;
	const others = nodes.filter(nd => nd !== hubNode && !underLabel(nd) && nd.op >= 0.95 && nd.x > 20 && nd.x < COL - 20 && nd.y > 50 && nd.y < H - 60 && dist(nd, key) > hubDist + 40 && dist(nd, key) < hubDist + 320 && dist(nd, hubNode) > 90);
	const reach: MeshNode[] = [];
	const slots = 8;
	for (let s = 1; s <= slots; s++) {
		const target = angle(hubNode) + (s * 2 * Math.PI) / (slots + 1);
		// Apart from each other, so two servers and their labels never touch.
		const pick = others.filter(nd => !reach.includes(nd) && reach.every(o => dist(o, nd) > 92)).sort((p, q) => gap(p, target) - gap(q, target))[0];
		if (pick) { reach.push(pick); continue; }
		// Sparse shapes may have no node there: put a server in the slot and tie
		// it to the network around it.
		const d = hubDist + 60;
		const nx = Math.max(655, Math.min(COL - 40, key.x + Math.cos(target) * d)), ny = Math.max(55, Math.min(H - 65, key.y + Math.sin(target) * d));
		const made: MeshNode = { x: Math.round(nx), y: Math.round(ny), op: 1, i: nodes.length };
		if (fadeOf(made) < 0.9 || underLabel(made) || reach.some(o => dist(o, made) <= 92) || dist(made, hubNode) <= 90) continue;
		nodes.push(made);
		for (const nb of nodes.filter(nb => nb !== made).sort((p, q) => dist(made, p) - dist(made, q)).slice(0, 2)) edges.push([made, nb]);
		reach.push(made);
	}
	// Two far ones, a relay and a Blossom server: the key also reaches servers
	// well away from it, out past the column on a wide screen.
	const named = (): MeshNode[] => [hubNode, ...reach];
	for (const want of [{ y0: 40, y1: H / 2 - 30 }, { y0: H / 2 + 30, y1: H - 70 }]) {
		const far = nodes.filter(nd => nd.op >= 0.95 && nd.x > COL - 60 && nd.x < COL + 170 && nd.y > want.y0 && nd.y < want.y1 && !underLabel(nd) && named().every(o => dist(o, nd) > 110))
			.sort((p, q) => dist(q, key) - dist(p, key))[0];
		if (far) reach.push(far);
	}
	// Each of them is another relay or another Blossom server: a key reads and
	// writes on many of both. Its Nostr address is one, and it lives here.
	const spread = services.filter(sv => sv.key == 'relay' || sv.key == 'media');
	reach.forEach((nd, i) => {
		const svc = spread.length ? spread[i % spread.length] : { key: 'relay', proto: 'Relay' };
		nd.type = svc.key;
		nd.proto = svc.proto;
		// The label sits past the node, on the side away from the key.
		const a = angle(nd);
		nd.lx = nd.x + Math.cos(a) * 26;
		nd.ly = nd.y + Math.sin(a) * 26 + 6;
		nd.anchor = Math.cos(a) > 0.35 ? 'start' : Math.cos(a) < -0.35 ? 'end' : 'middle';
		// Near the right or bottom edge the label goes above the node instead.
		if ((nd.anchor == 'start' && nd.lx > COL - 90) || nd.ly > H - 14) { nd.lx = nd.x; nd.ly = nd.y - 22; nd.anchor = 'middle'; }
		if (nd.ly < 16) { nd.ly = nd.y + 34; }
	});

	// Parallel strands from the key to this server, one per service. They stop
	// at the rims of both discs.
	const strands = ((): MeshStrand[] => {
		const dx = hubNode.x - key.x, dy = hubNode.y - key.y, len = Math.hypot(dx, dy) || 1;
		const ux = dx / len, uy = dy / len, nx = -uy, ny = ux, step = 13;
		const count = Math.max(services.length, 1);
		return Array.from({ length: count }, (_, i) => {
			const o = (i - (count - 1) / 2) * step;
			const x1 = key.x + ux * 49 + nx * o, y1 = key.y + uy * 49 + ny * o;
			const x2 = hubNode.x - ux * 24 + nx * o, y2 = hubNode.y - uy * 24 + ny * o;
			return { d: `M${x1.toFixed(1)} ${y1.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)}`, line: services[i] ? services[i].key : 'relay', i };
		});
	})();

	// Signals: the key keeps talking to every server it reaches. On the
	// links to the other servers a dot crosses now and then, either way.
	// On this server's strands data goes up and comes down all the time:
	// each strand carries an upload (key to server) and a download (server
	// to key), half a cycle apart so they cross. Seeded, so the rhythm is
	// the same on every load.
	const signals: MeshSignal[] = reach.map((nd, i) => {
		const out = rand() < 0.6;
		return { d: out ? `M${key.x} ${key.y} L${nd.x} ${nd.y}` : `M${nd.x} ${nd.y} L${key.x} ${key.y}`, line: nd.type, dur: (3.6 + rand() * 2.4).toFixed(2), begin: (1.6 + i * 0.6 + rand() * 1.2).toFixed(2), own: false };
	});
	strands.forEach((st, i) => {
		const m = st.d.match(/M([\d.]+) ([\d.]+) L([\d.]+) ([\d.]+)/);
		if (!m) return;
		const dur = 2.2 + rand() * 0.6;
		const start = 1.2 + i * 0.35;
		signals.push({ d: `M${m[1]} ${m[2]} L${m[3]} ${m[4]}`, line: st.line, dur: dur.toFixed(2), begin: start.toFixed(2), own: true });
		signals.push({ d: `M${m[3]} ${m[4]} L${m[1]} ${m[2]}`, line: st.line, dur: dur.toFixed(2), begin: (start + dur / 2).toFixed(2), own: true });
	});

	return { COL, M, W, H, key, nodes, edges, hubNode, reach, strands, signals };
};

const drawn = new Map<string, Mesh>();
const DRAWN_MAX = 100;

/**
 * @param name - The site: each one gets its own network.
 * @param services - What it runs, one strand for each.
 */
const homeMesh = (name: string, services: MeshService[]): Mesh => {
	const id = `${name}|${services.map(service => service.key).join()}`;
	let mesh = drawn.get(id);
	if (!mesh) {
		mesh = drawMesh(name, services);
		if (drawn.size >= DRAWN_MAX) drawn.clear();
		drawn.set(id, mesh);
	}
	return mesh;
};

export { homeMesh };
export type { Mesh };
