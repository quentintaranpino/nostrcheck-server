import { describe, expect, it } from "vitest";
import { docKindOf } from "../src/client/lib/file-preview.js";
import { parseStl } from "../src/client/lib/stl.js";

const binaryStl = (count: number): ArrayBuffer => {
	const buffer = new ArrayBuffer(84 + count * 50);
	const view = new DataView(buffer);
	view.setUint32(80, count, true);
	for (let i = 0; i < count; i++) for (let j = 0; j < 9; j++) view.setFloat32(84 + i * 50 + 12 + j * 4, i * 9 + j, true);
	return buffer;
};
const bytesOf = (content: string): ArrayBuffer => new TextEncoder().encode(content).buffer as ArrayBuffer;

describe("previews of files", () => {
	it("picks the preview from the type, or from the extension when the type says nothing", () => {
		expect(docKindOf("application/pdf", "pdf")).toBe("pdf");
		expect(docKindOf("model/stl", "stl")).toBe("model");
		expect(docKindOf("application/octet-stream", "stl")).toBe("model");
		expect(docKindOf("font/woff2", "")).toBe("font");
		expect(docKindOf("application/font-ttf", "")).toBe("font");
		expect(docKindOf("text/yaml", "yaml")).toBe("text");
		expect(docKindOf("application/ld+json; charset=utf-8", "")).toBe("text");
	});

	it("leaves out media and what can't be shown", () => {
		expect(docKindOf("image/svg+xml", "xml")).toBeNull();
		expect(docKindOf("application/zip", "zip")).toBeNull();
		expect(docKindOf("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx")).toBeNull();
	});

	it("reads binary and text STL", () => {
		expect([...parseStl(binaryStl(2)) || []]).toEqual([...Array(18).keys()]);
		expect([...parseStl(bytesOf("solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1e0 0\nendloop\nendfacet\nendsolid a")) || []]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
	});

	it("refuses what only says it is an STL", () => {
		expect(parseStl(bytesOf("<html><body>solid</body></html>"))).toBeNull();
		expect(parseStl(bytesOf("solid but nothing else"))).toBeNull();
		expect(parseStl(binaryStl(2).slice(0, 150))).toBeNull();
	});
});
