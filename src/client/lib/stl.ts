/**
 * STL models without a 3D library: read the triangles and draw them with
 * WebGL, turned by dragging and zoomed with the wheel or two fingers.
 * Loaded only when a model is opened.
 */

/**
 * Reads the triangles of an STL file, binary or text.
 * @param buffer - The whole file.
 * @returns Nine numbers per triangle, or null when it is not an STL.
 */
const parseStl = (buffer: ArrayBuffer): Float32Array | null => {
	if (buffer.byteLength > 84) {
		const view = new DataView(buffer);
		const count = view.getUint32(80, true);
		// The size has to match the count: a text file can start like anything.
		if (count > 0 && 84 + count * 50 == buffer.byteLength) {
			const out = new Float32Array(count * 9);
			for (let i = 0; i < count; i++) for (let j = 0; j < 9; j++) out[i * 9 + j] = view.getFloat32(84 + i * 50 + 12 + j * 4, true);
			return out.every(Number.isFinite) ? out : null;
		}
	}
	const content = new TextDecoder().decode(buffer);
	if (!/^\s*solid\b/i.test(content)) return null;
	const numbers: number[] = [];
	for (const match of content.matchAll(/\bvertex\s+(\S+)\s+(\S+)\s+(\S+)/gi)) numbers.push(Number(match[1]), Number(match[2]), Number(match[3]));
	if (numbers.length == 0 || numbers.length % 9 != 0 || !numbers.every(Number.isFinite)) return null;
	return new Float32Array(numbers);
};

// Centred, scaled to a ball of radius 1, each vertex followed by the normal of its triangle.
const prepare = (points: Float32Array): Float32Array => {
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (let i = 0; i < points.length; i++) {
		low[i % 3] = Math.min(low[i % 3], points[i]);
		high[i % 3] = Math.max(high[i % 3], points[i]);
	}
	const center = low.map((value, axis) => (value + high[axis]) / 2);
	const radius = Math.hypot(...low.map((value, axis) => (high[axis] - value) / 2)) || 1;
	const out = new Float32Array(points.length * 2);
	const at = (index: number): number => (points[index] - center[index % 3]) / radius;
	for (let i = 0; i < points.length; i += 9) {
		const v = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(j => at(i + j));
		const a = [v[3] - v[0], v[4] - v[1], v[5] - v[2]];
		const b = [v[6] - v[0], v[7] - v[1], v[8] - v[2]];
		const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
		const length = Math.hypot(n[0], n[1], n[2]) || 1;
		for (let j = 0; j < 3; j++) {
			const to = i * 2 + j * 6;
			for (let axis = 0; axis < 3; axis++) {
				out[to + axis] = v[j * 3 + axis];
				out[to + 3 + axis] = n[axis] / length;
			}
		}
	}
	return out;
};

const VERTEX = 'attribute vec3 p; attribute vec3 n; uniform mat3 turn; uniform vec2 zoom; varying vec3 normal; void main() { vec3 q = turn * p; normal = turn * n; gl_Position = vec4(q.xy * zoom, -q.z * 0.5, 1.0); }';
// Lit from both sides: many models have triangles facing the wrong way.
const FRAGMENT = 'precision mediump float; varying vec3 normal; void main() { vec3 n = normalize(normal); float light = 0.28 + 0.62 * abs(dot(n, normalize(vec3(0.35, 0.55, 0.75)))) + 0.1 * abs(n.x); gl_FragColor = vec4(vec3(0.66, 0.65, 0.72) * light, 1.0); }';

/**
 * Draws a model on a canvas and lets it be turned.
 * @param canvas - Already in the page.
 * @param points - From parseStl.
 * @returns What frees it.
 */
const showModel = (canvas: HTMLCanvasElement, points: Float32Array): (() => void) => {
	const gl = canvas.getContext('webgl', { antialias: true });
	if (!gl) throw new Error('This browser cannot draw 3D models.');
	const program = gl.createProgram() as WebGLProgram;
	for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as [number, string][]) {
		const shader = gl.createShader(type) as WebGLShader;
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		gl.attachShader(program, shader);
	}
	gl.linkProgram(program);
	gl.useProgram(program);
	gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
	gl.bufferData(gl.ARRAY_BUFFER, prepare(points), gl.STATIC_DRAW);
	for (const [name, offset] of [['p', 0], ['n', 12]] as [string, number][]) {
		const place = gl.getAttribLocation(program, name);
		gl.enableVertexAttribArray(place);
		gl.vertexAttribPointer(place, 3, gl.FLOAT, false, 24, offset);
	}
	gl.enable(gl.DEPTH_TEST);
	const turn = gl.getUniformLocation(program, 'turn');
	const zoom = gl.getUniformLocation(program, 'zoom');

	let yaw = -0.6;
	let pitch = -1.05;
	let scale = 0.92;
	let frame = 0;
	const draw = (): void => {
		frame = 0;
		const ratio = Math.min(devicePixelRatio || 1, 2);
		canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
		canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
		const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
		// Around the vertical axis of the model (z), then tilted towards the eye. By columns.
		gl.uniformMatrix3fv(turn, false, [cy, cp * sy, sp * sy, -sy, cp * cy, sp * cy, 0, -sp, cp]);
		const side = Math.min(canvas.width, canvas.height) * scale;
		gl.uniform2f(zoom, side / canvas.width, side / canvas.height);
		gl.drawArrays(gl.TRIANGLES, 0, points.length / 3);
	};
	const redraw = (): void => { if (frame == 0) frame = requestAnimationFrame(draw); };
	const zoomBy = (factor: number): void => { scale = Math.min(12, Math.max(0.3, scale * factor)); redraw(); };

	const fingers = new Map<number, { x: number; y: number }>();
	const spread = (): number => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };
	canvas.addEventListener('pointerdown', event => { canvas.setPointerCapture(event.pointerId); fingers.set(event.pointerId, { x: event.clientX, y: event.clientY }); });
	canvas.addEventListener('pointermove', event => {
		const last = fingers.get(event.pointerId);
		if (!last) return;
		const before = fingers.size == 2 ? spread() : 0;
		fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		if (fingers.size == 2) zoomBy(spread() / before);
		else if (fingers.size == 1) {
			yaw += (event.clientX - last.x) * 0.01;
			pitch = Math.min(0, Math.max(-Math.PI, pitch + (event.clientY - last.y) * 0.01));
			redraw();
		}
	});
	for (const name of ['pointerup', 'pointercancel'] as const) canvas.addEventListener(name, event => { fingers.delete(event.pointerId); });
	canvas.addEventListener('wheel', event => { event.preventDefault(); zoomBy(Math.exp(-event.deltaY * 0.0015)); }, { passive: false });

	const watch = new ResizeObserver(redraw);
	watch.observe(canvas);
	return () => {
		watch.disconnect();
		cancelAnimationFrame(frame);
		gl.getExtension('WEBGL_lose_context')?.loseContext();
	};
};

export { parseStl, showModel };
